/**
 * Recuperar el stock de ventas de Mercado Libre Full que se descontaron antes de que el sistema las excluyera.
 *
 *  1. Se busca en Mercado Libre qué ventas descontadas eran Full (queda guardado en ml_full_scan).
 *  2. El usuario ve la lista por producto y elige.
 *  3. Recién ahí vuelven las unidades, con un movimiento por venta que no se puede repetir.
 */
import { execute, query } from '../database/db';
import { fetchMercadoLibreOrder, lookupMlStockOwner, normalizeMercadoLibreOrder } from './channelOrders';
import { applyEntriesInTx, q1, withTransaction } from './ledger';

export type RecoveryMovement = { variantId: string; type: string; change: number; at: Date; orderId: string | null; reference: string };
export type Shortfall = { variantId: string; at: Date; units: number; orderId: string | null };
export type RecoveryGroup = {
  variantId: string;
  /** El stock se cargó a mano o por planilla después de estas ventas: puede que ya esté corregido. */
  recounted: boolean;
  /** Unidades a devolver. */
  units: number;
  /** Unidades que no vuelven porque después se vendieron sin stock. */
  oversold: number;
  entries: Array<{ orderId: string; units: number }>;
};

const SALE_TYPES = ['VENTA_MERCADO_LIBRE', 'CANCEL_VENTA_MERCADO_LIBRE', 'RECUPERO_VENTA_FULL'];
/** Cambios que fijan el stock en un número, en vez de sumar o restar. */
const RESET_TYPES = ['AJUSTE_MANUAL', 'IMPORTACION_EXCEL', 'IMPORTACION_ML', 'IMPORTACION_TN', 'IMPORTACION_DESPACHO_GRID'];

/** Orden de ML de un movimiento. Las importadas como "(histórico)" no movieron stock y no cuentan. */
export function mlOrderIdOf(r: { source: unknown; source_id: unknown; reference: unknown }): string | null {
  if (r.source === 'mercadolibre' && r.source_id) return String(r.source_id);
  return /Orden ML: (\d+)/.exec(String(r.reference ?? ''))?.[1] ?? null;
}

const isReset = (m: RecoveryMovement) => RESET_TYPES.includes(m.type) && m.reference !== 'Ingreso por despacho';

/** Cuánto falta devolver por producto. No cambia nada. */
export function pendingFullRecovery(movements: RecoveryMovement[], fullOrders: Set<string>, shortfalls: Shortfall[]): RecoveryGroup[] {
  const sales = new Map<string, { variantId: string; orderId: string; units: number; at: Date | null }>();
  const lastReset = new Map<string, number>();
  for (const m of movements) {
    if (isReset(m)) lastReset.set(m.variantId, Math.max(lastReset.get(m.variantId) ?? 0, m.at.getTime()));
    if (!SALE_TYPES.includes(m.type) || !m.orderId || !fullOrders.has(m.orderId)) continue;
    const key = `${m.orderId}|${m.variantId}`;
    const sale = sales.get(key) ?? { variantId: m.variantId, orderId: m.orderId, units: 0, at: null };
    sale.units -= m.change;
    if (m.change < 0 && (!sale.at || m.at < sale.at)) sale.at = m.at;
    sales.set(key, sale);
  }

  const groups = new Map<string, RecoveryGroup & { since: number }>();
  for (const sale of sales.values()) {
    if (sale.units <= 0 || !sale.at) continue;
    const at = sale.at.getTime();
    const recounted = (lastReset.get(sale.variantId) ?? -1) >= at;
    const key = `${sale.variantId}|${recounted}`;
    const g = groups.get(key) ?? { variantId: sale.variantId, recounted, units: 0, oversold: 0, entries: [], since: at };
    g.units += sale.units;
    g.since = Math.min(g.since, at);
    g.entries.push({ orderId: sale.orderId, units: sale.units });
    groups.set(key, g);
  }

  const out: RecoveryGroup[] = [];
  for (const { since, ...g } of groups.values()) {
    if (!g.recounted) {
      const missing = shortfalls
        .filter((x) => x.variantId === g.variantId && x.at.getTime() >= since && !(x.orderId && fullOrders.has(x.orderId)))
        .reduce((n, x) => n + x.units, 0);
      g.oversold = Math.min(missing, g.units);
      g.units -= g.oversold;
      let skip = g.oversold;
      g.entries = g.entries.flatMap((e) => {
        const cut = Math.min(skip, e.units);
        skip -= cut;
        return e.units > cut ? [{ ...e, units: e.units - cut }] : [];
      });
    }
    if (g.units > 0) out.push(g);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Búsqueda en Mercado Libre (en segundo plano)
// ---------------------------------------------------------------------------

const scan = { running: false, total: 0, done: 0, failed: 0, finishedAt: null as string | null };
const SCAN_PARALLEL = 4;

async function loadMovements(): Promise<RecoveryMovement[]> {
  const rows = (await query(
    `SELECT variant_id, movement_type, quantity_change, created_at, source, source_id, reference FROM stock_movements
     WHERE movement_type IN (?) AND (movement_type NOT IN (?) OR variant_id IN
       (SELECT variant_id FROM stock_movements WHERE movement_type = 'VENTA_MERCADO_LIBRE'))
     ORDER BY created_at`,
    [[...SALE_TYPES, ...RESET_TYPES], RESET_TYPES]
  )) as any[];
  return rows.map((r) => ({
    variantId: String(r.variant_id),
    type: String(r.movement_type),
    change: Number(r.quantity_change) || 0,
    at: new Date(r.created_at),
    orderId: mlOrderIdOf(r),
    reference: String(r.reference ?? ''),
  }));
}

async function scanOrder(orderId: string): Promise<void> {
  const raw = await fetchMercadoLibreOrder(orderId);
  const owner = raw ? await lookupMlStockOwner(normalizeMercadoLibreOrder(raw)) : 'hub';
  if (owner === 'wait') throw new Error('No pude leer el envío');
  await execute(`INSERT INTO ml_full_scan (order_id, is_full) VALUES (?, ?) ON DUPLICATE KEY UPDATE is_full = VALUES(is_full)`, [
    orderId,
    owner === 'full' ? 1 : 0,
  ]);
}

/** Empieza a buscar (si no está buscando). Lo ya consultado no se vuelve a pedir. */
export async function startFullScan(): Promise<void> {
  if (scan.running) return;
  Object.assign(scan, { running: true, total: 0, done: 0, failed: 0, finishedAt: null });
  try {
    const known = new Set(((await query(`SELECT order_id FROM ml_full_scan`)) as any[]).map((r) => String(r.order_id)));
    const sold = (await loadMovements()).filter((m) => m.type === 'VENTA_MERCADO_LIBRE' && m.change < 0 && m.orderId);
    const pending = Array.from(new Set(sold.map((m) => m.orderId!))).filter((id) => !known.has(id));
    scan.total = pending.length;
    void Promise.all(
      Array.from({ length: SCAN_PARALLEL }, async () => {
        for (let id = pending.pop(); id; id = pending.pop()) {
          try {
            await scanOrder(id);
          } catch (e: any) {
            scan.failed++;
            console.warn(`[Full] Orden ML ${id}: ${e?.message || e}`);
          }
          scan.done++;
        }
      })
    ).finally(() => {
      scan.running = false;
      scan.finishedAt = new Date().toISOString();
      console.log(`[Full] Búsqueda terminada: ${scan.done} ventas consultadas, ${scan.failed} sin respuesta`);
    });
  } catch (e) {
    scan.running = false;
    throw e;
  }
}

async function currentGroups(): Promise<RecoveryGroup[]> {
  const fullOrders = new Set(((await query(`SELECT order_id FROM ml_full_scan WHERE is_full = 1`)) as any[]).map((r) => String(r.order_id)));
  if (!fullOrders.size) return [];
  const alerts = (await query(
    `SELECT variant_id, message, reference, created_at FROM stock_alerts WHERE kind = 'oversold' AND variant_id IS NOT NULL`
  )) as any[];
  const shortfalls = alerts.map((a) => ({
    variantId: String(a.variant_id),
    at: new Date(a.created_at),
    units: Number(/faltaron (\d+)/.exec(String(a.message))?.[1]) || 0,
    orderId: mlOrderIdOf({ source: null, source_id: null, reference: a.reference }),
  }));
  return pendingFullRecovery(await loadMovements(), fullOrders, shortfalls);
}

export async function fullRecoveryStatus(): Promise<{ scan: typeof scan; groups: RecoveryGroup[] }> {
  return { scan: { ...scan }, groups: scan.running ? [] : await currentGroups() };
}

/** Devuelve al stock lo que el usuario eligió, solo si sigue siendo lo mismo que vio en la lista. */
export async function applyFullRecovery(
  chosen: Array<{ variantId: string; recounted: boolean; units: number }>,
  reference: string
): Promise<{ products: number; units: number; changed: number }> {
  const groups = new Map((await currentGroups()).map((g) => [`${g.variantId}|${g.recounted}`, g]));
  let products = 0;
  let units = 0;
  let changed = 0;
  for (const c of chosen) {
    const g = groups.get(`${c.variantId}|${c.recounted}`);
    if (!g || g.units !== c.units) {
      changed++;
      continue;
    }
    const given = await withTransaction(async (conn) => {
      const entries = [];
      for (const e of [...g.entries].sort((a, b) => a.orderId.localeCompare(b.orderId))) {
        // La orden queda como Full: si más adelante se cancela, no vuelve a sumar.
        await conn.query(`INSERT IGNORE INTO channel_orders (platform, external_order_id, state) VALUES ('mercadolibre', ?, 'full')`, [e.orderId]);
        const order = await q1(
          conn,
          `SELECT state FROM channel_orders WHERE platform = 'mercadolibre' AND external_order_id = ? FOR UPDATE`,
          [e.orderId]
        );
        if (order?.state === 'reverted') continue; // se canceló recién: ya volvió
        await conn.query(`UPDATE channel_orders SET state = 'full' WHERE platform = 'mercadolibre' AND external_order_id = ?`, [e.orderId]);
        entries.push({
          variantId: g.variantId,
          delta: e.units,
          type: 'RECUPERO_VENTA_FULL' as const,
          reference: `Venta Full, Orden ML: ${e.orderId} · ${reference}`.slice(0, 255),
          source: 'mercadolibre',
          sourceId: e.orderId,
          idempotencyKey: `mercadolibre:${e.orderId}:${g.variantId}:full`,
        });
      }
      const done = await applyEntriesInTx(conn, entries);
      return done.reduce((n, r) => n + (r.applied ? r.newStock - r.previousStock : 0), 0);
    });
    if (given > 0) products++;
    units += given;
  }
  return { products, units, changed };
}
