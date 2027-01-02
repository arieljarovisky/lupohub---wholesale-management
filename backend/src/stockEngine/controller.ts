/** Endpoints de la pantalla "Stock y ventas". Todo en lenguaje simple: la pantalla muestra estos textos tal cual. */
import { Request, Response } from 'express';
import { execute, get, query } from '../database/db';
import { getEngineState, setEngineState } from './schema';
import { enqueueAllLinked, retryAllNow, retryVariantNow, workerHeartbeat } from './syncQueue';
import {
  dismissUnmatchedLine,
  ingestMercadoLibreOrderById,
  ingestTiendaNubeOrderById,
  previewUnmatchedLine,
  resolveUnmatchedLine,
} from './channelOrders';
import { checkRecentOrders } from './index';
import { isDeadLinkError } from './links';

const VARIANT_LABEL_SQL = `
  SELECT pv.id, p.id AS product_id, p.name AS product_name, p.sku AS product_sku, COALESCE(pv.external_sku, pv.sku) AS sku,
         c.name AS color_name, COALESCE(sz.size_code, sz.name) AS size_code, COALESCE(s.stock, 0) AS stock
  FROM product_variants pv
  JOIN product_colors pc ON pc.id = pv.product_color_id
  JOIN products p ON p.id = pc.product_id
  LEFT JOIN colors c ON c.id = pc.color_id
  LEFT JOIN sizes sz ON sz.id = pv.size_id
  LEFT JOIN stocks s ON s.variant_id = pv.id`;

/** Id del pedido mayorista guardado en el movimiento (source_id nuevo o el texto "Pedido: …"). */
const WHOLESALE_ORDER_ID_SQL = `
  CASE
    WHEN m.source = 'wholesale' AND NULLIF(TRIM(m.source_id), '') IS NOT NULL THEN TRIM(m.source_id)
    WHEN m.movement_type IN ('PEDIDO_MAYORISTA', 'DEVOLUCION')
     AND m.reference LIKE '%pedido:%'
    THEN TRIM(SUBSTRING_INDEX(m.reference, ':', -1))
    ELSE NULL
  END`;

function variantDto(r: any) {
  return {
    variantId: String(r.id),
    productId: r.product_id ? String(r.product_id) : '',
    productName: r.product_name ?? '',
    productSku: r.product_sku ?? '',
    sku: r.sku ?? '',
    color: r.color_name ?? '',
    size: r.size_code ?? '',
    stock: Number(r.stock) || 0,
  };
}

function wholesaleDto(r: any) {
  const orderId = r.order_id ? String(r.order_id) : r.wholesale_order_id ? String(r.wholesale_order_id) : '';
  if (!orderId) return null;
  const change = Number(r.quantity_change) || 0;
  return {
    orderId,
    customer: r.customer_name ? String(r.customer_name) : null,
    date: r.order_date ? String(r.order_date).slice(0, 10) : null,
    status: r.order_status ? String(r.order_status) : null,
    notes: r.order_notes ? String(r.order_notes).trim() : null,
    direction: change < 0 ? 'out' : change > 0 ? 'back' : 'none',
  };
}

async function variantsById(ids: string[]): Promise<Map<string, ReturnType<typeof variantDto>>> {
  const out = new Map<string, ReturnType<typeof variantDto>>();
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (!unique.length) return out;
  const rows = await query(`${VARIANT_LABEL_SQL} WHERE pv.id IN (?)`, [unique]);
  for (const r of rows as any[]) out.set(String(r.id), variantDto(r));
  return out;
}

const PLATFORM_NAME: Record<string, string> = { tiendanube: 'Tienda Nube', mercadolibre: 'Mercado Libre' };

/** Nombre de quien hizo un ajuste a mano, a partir de la referencia guardada. */
function manualActor(reference: string): { name: string; userId: string } {
  const ref = reference.trim();
  const named = /^Ajuste por usuario:\s*(.+)$/i.exec(ref);
  if (named?.[1]?.trim()) return { name: named[1].trim(), userId: '' };
  const byId = /^Ajuste por usuario\s+(.+)$/i.exec(ref);
  if (byId?.[1]?.trim()) return { name: '', userId: byId[1].trim() };
  return { name: '', userId: '' };
}

function movementText(type: string, reference?: string): string {
  switch (type) {
    case 'VENTA_TIENDA_NUBE':
      return 'Venta en Tienda Nube';
    case 'RESERVA_TIENDA_NUBE':
      return 'Reserva por orden sin pagar en Tienda Nube';
    case 'LIBERA_RESERVA_TIENDA_NUBE':
      return 'Se liberó la reserva de Tienda Nube';
    case 'VENTA_MERCADO_LIBRE':
      return 'Venta en Mercado Libre';
    case 'CANCEL_VENTA_TIENDA_NUBE':
      return 'Venta cancelada en Tienda Nube';
    case 'CANCEL_VENTA_MERCADO_LIBRE':
      return String(reference || '').startsWith('Devolución en depósito')
        ? 'Devolución de Mercado Libre recibida en el depósito'
        : 'Venta cancelada en Mercado Libre';
    case 'RECUPERO_VENTA_FULL':
      return 'Se recuperó una venta Full';
    case 'PEDIDO_MAYORISTA':
      return 'Pedido mayorista';
    case 'DEVOLUCION':
      return 'Devolución al stock';
    case 'AJUSTE_MANUAL':
      return 'Ajuste manual';
    case 'VENTA_SHOWROOM':
      return 'Venta en el showroom';
    default:
      return 'Carga de stock';
  }
}

export const getOverview = async (_req: Request, res: Response) => {
  try {
    const [integrations, queueRow, failingRows, unmatchedRows, alertRows, recentRows] = await Promise.all([
      query(`SELECT platform, access_token FROM integrations WHERE platform IN ('tiendanube', 'mercadolibre')`),
      get(
        `SELECT COUNT(*) AS pending,
                SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS failing,
                SUM(CASE WHEN priority = 1 THEN 1 ELSE 0 END) AS bulk,
                TIMESTAMPDIFF(SECOND, MIN(created_at), NOW()) AS oldest_seconds
         FROM stock_sync_queue`
      ),
      query(
        `SELECT q.variant_id, q.attempts, q.last_error, q.due_at, q.updated_at
         FROM stock_sync_queue q WHERE q.attempts > 0
         ORDER BY q.updated_at DESC LIMIT 500`
      ),
      query(
        `SELECT l.id, l.platform, l.external_order_id, l.sku, l.title, l.quantity, l.external_item_id, l.external_variant_id,
                o.order_number, o.buyer, o.order_created_at, l.created_at
         FROM channel_order_lines l
         JOIN channel_orders o ON o.platform = l.platform AND o.external_order_id = l.external_order_id
         WHERE l.state = 'unmatched'
         ORDER BY l.created_at DESC LIMIT 100`
      ),
      query(
        `SELECT id, kind, variant_id, message, reference, created_at FROM stock_alerts
         WHERE dismissed_at IS NULL ORDER BY created_at DESC LIMIT 100`
      ),
      query(
        `SELECT m.id, m.variant_id, m.quantity_change, m.new_stock, m.movement_type, m.reference, m.created_at,
                ${WHOLESALE_ORDER_ID_SQL} AS wholesale_order_id,
                o.id AS order_id, DATE_FORMAT(o.date, '%Y-%m-%d') AS order_date, o.status AS order_status, o.notes AS order_notes,
                COALESCE(NULLIF(TRIM(cu.business_name), ''), cu.name) AS customer_name
         FROM stock_movements m
         LEFT JOIN orders o ON o.id = ${WHOLESALE_ORDER_ID_SQL}
         LEFT JOIN customers cu ON cu.id = o.customer_id
         WHERE m.movement_type IN ('VENTA_TIENDA_NUBE','RESERVA_TIENDA_NUBE','LIBERA_RESERVA_TIENDA_NUBE','VENTA_MERCADO_LIBRE','CANCEL_VENTA_TIENDA_NUBE','CANCEL_VENTA_MERCADO_LIBRE','RECUPERO_VENTA_FULL','PEDIDO_MAYORISTA','DEVOLUCION','AJUSTE_MANUAL','VENTA_SHOWROOM')
         ORDER BY m.created_at DESC LIMIT 40`
      ),
    ]);

    const connected = new Set((integrations as any[]).filter((r) => r.access_token).map((r) => String(r.platform)));
    const ids = [
      ...(failingRows as any[]).map((r) => String(r.variant_id)),
      ...(alertRows as any[]).map((r) => String(r.variant_id || '')),
      ...(recentRows as any[]).map((r) => String(r.variant_id)),
    ];
    const variants = await variantsById(ids);

    const actorByMovement = new Map<string, { name: string; userId: string }>();
    const actorIds = new Set<string>();
    for (const r of recentRows as any[]) {
      if (String(r.movement_type) !== 'AJUSTE_MANUAL') continue;
      const actor = manualActor(r.reference ? String(r.reference) : '');
      actorByMovement.set(String(r.id), actor);
      if (actor.userId) actorIds.add(actor.userId);
    }
    const userNames = new Map<string, string>();
    if (actorIds.size) {
      const people = await query(`SELECT id, name FROM users WHERE id IN (?)`, [Array.from(actorIds)]);
      for (const p of people as any[]) {
        if (p?.name) userNames.set(String(p.id), String(p.name));
      }
    }

    const allTargets = (failingRows as any[]).length
      ? await query(
          `SELECT variant_id, platform, label, ok, last_error FROM stock_sync_targets WHERE variant_id IN (?)`,
          [(failingRows as any[]).map((r) => String(r.variant_id))]
        )
      : [];
    // Plataformas que funcionan bien para cada variante (para detectar vínculos viejos).
    const okPlatforms = new Map<string, Set<string>>();
    for (const t of allTargets as any[]) {
      if (!Number(t.ok)) continue;
      const set = okPlatforms.get(String(t.variant_id)) ?? new Set<string>();
      set.add(String(t.platform));
      okPlatforms.set(String(t.variant_id), set);
    }
    const targetsByVariant = new Map<string, Array<{ label: string; error: string; stale: boolean }>>();
    for (const t of allTargets as any[]) {
      if (Number(t.ok)) continue;
      const error = String(t.last_error || '');
      const stale = isDeadLinkError(error) && !!okPlatforms.get(String(t.variant_id))?.has(String(t.platform));
      const list = targetsByVariant.get(String(t.variant_id)) ?? [];
      list.push({ label: String(t.label || ''), error, stale });
      targetsByVariant.set(String(t.variant_id), list);
    }

    const heartbeat = workerHeartbeat();
    res.json({
      connections: {
        mercadolibre: connected.has('mercadolibre'),
        tiendanube: connected.has('tiendanube'),
      },
      worker: { alive: heartbeat != null && Date.now() - heartbeat < 60_000 },
      queue: {
        pending: Number(queueRow?.pending) || 0,
        failing: Number(queueRow?.failing) || 0,
        bulk: Number(queueRow?.bulk) || 0,
        oldestSeconds: Number(queueRow?.oldest_seconds) || 0,
      },
      fullResync: {
        enabled: (await getEngineState('full_resync_enabled')) === '1',
        lastAt: await getEngineState('last_full_resync_at'),
      },
      ordersCheck: {
        lastAt: await getEngineState('last_order_poll_at'),
        errors: ((await getEngineState('last_order_poll_errors')) || '').split('\n').filter(Boolean),
      },
      failing: (failingRows as any[]).map((r) => ({
        variant: variants.get(String(r.variant_id)) ?? { variantId: String(r.variant_id), productName: '(producto borrado)', sku: '', color: '', size: '', stock: 0 },
        attempts: Number(r.attempts) || 0,
        nextTryAt: r.due_at,
        targets: targetsByVariant.get(String(r.variant_id)) ?? [],
        error: String(r.last_error || ''),
      })),
      unmatched: (unmatchedRows as any[]).map((r) => {
        const title = String(r.title || '');
        const [name, reason] = title.split(' ⚠ ');
        return {
          lineId: Number(r.id),
          platform: String(r.platform),
          platformName: PLATFORM_NAME[String(r.platform)] || String(r.platform),
          orderId: String(r.external_order_id),
          orderNumber: r.order_number ? String(r.order_number) : null,
          buyer: r.buyer ? String(r.buyer) : null,
          title: name || '',
          reason: reason || '',
          sku: r.sku ? String(r.sku) : '',
          quantity: Number(r.quantity) || 0,
          date: r.order_created_at || r.created_at,
        };
      }),
      alerts: (alertRows as any[]).map((r) => ({
        id: String(r.id),
        kind: String(r.kind),
        message: String(r.message),
        reference: r.reference ? String(r.reference) : null,
        date: r.created_at,
        variant: r.variant_id ? variants.get(String(r.variant_id)) ?? null : null,
      })),
      recent: (recentRows as any[]).map((r) => {
        const id = String(r.id);
        const actor = actorByMovement.get(id);
        const actorName = actor ? actor.name || (actor.userId ? userNames.get(actor.userId) || '' : '') : '';
        return {
          id,
          what: movementText(String(r.movement_type), r.reference ? String(r.reference) : ''),
          type: String(r.movement_type),
          change: Number(r.quantity_change) || 0,
          stockAfter: Number(r.new_stock) || 0,
          reference: r.reference ? String(r.reference) : '',
          actor: actorName,
          date: r.created_at,
          variant: variants.get(String(r.variant_id)) ?? null,
          wholesale: wholesaleDto(r),
        };
      }),
    });
  } catch (e: any) {
    console.error('[StockSync overview]', e);
    res.status(500).json({ message: 'No pude cargar el estado. Probá de nuevo en un momento.' });
  }
};

export const searchVariants = async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ items: [] });
    const like = `%${q.replace(/[%_]/g, (m) => `\\${m}`)}%`;
    const rows = await query(
      `${VARIANT_LABEL_SQL}
       WHERE p.name LIKE ? OR p.sku LIKE ? OR pv.sku LIKE ? OR pv.external_sku LIKE ? OR pv.barcode LIKE ? OR c.name LIKE ?
       ORDER BY p.name, c.name, sz.size_code
       LIMIT 40`,
      [like, like, like, like, like, like]
    );
    res.json({ items: (rows as any[]).map(variantDto) });
  } catch (e: any) {
    res.status(500).json({ message: 'No pude buscar productos' });
  }
};

/** Historial de un artículo (todas sus variantes) o de una variante, con el pedido mayorista en el que salió. */
export const getHistory = async (req: Request, res: Response) => {
  try {
    const variantId = String(req.query.variantId || '').trim();
    const productId = String(req.query.productId || '').trim();
    if (!variantId && !productId) return res.status(400).json({ message: 'Elegí un artículo.' });

    const scopedToVariant = Boolean(variantId);
    const rows = await query(
      `SELECT m.id, m.variant_id, m.previous_stock, m.new_stock, m.quantity_change, m.movement_type, m.reference, m.created_at,
              ${WHOLESALE_ORDER_ID_SQL} AS wholesale_order_id,
              o.id AS order_id, DATE_FORMAT(o.date, '%Y-%m-%d') AS order_date, o.status AS order_status, o.notes AS order_notes,
              COALESCE(NULLIF(TRIM(cu.business_name), ''), cu.name) AS customer_name
       FROM stock_movements m
       JOIN product_variants pv ON pv.id = m.variant_id
       JOIN product_colors pc ON pc.id = pv.product_color_id
       JOIN products p ON p.id = pc.product_id
       LEFT JOIN orders o ON o.id = ${WHOLESALE_ORDER_ID_SQL}
       LEFT JOIN customers cu ON cu.id = o.customer_id
       WHERE ${scopedToVariant ? 'm.variant_id = ?' : 'p.id = ?'}
       ORDER BY m.created_at DESC
       LIMIT 1000`,
      [scopedToVariant ? variantId : productId]
    );

    const list = rows as any[];
    const variants = await variantsById(list.map((r) => String(r.variant_id)));
    const actorByMovement = new Map<string, { name: string; userId: string }>();
    const actorIds = new Set<string>();
    for (const r of list) {
      if (String(r.movement_type) !== 'AJUSTE_MANUAL') continue;
      const actor = manualActor(r.reference ? String(r.reference) : '');
      actorByMovement.set(String(r.id), actor);
      if (actor.userId) actorIds.add(actor.userId);
    }
    const userNames = new Map<string, string>();
    if (actorIds.size) {
      const people = await query(`SELECT id, name FROM users WHERE id IN (?)`, [Array.from(actorIds)]);
      for (const p of people as any[]) {
        if (p?.name) userNames.set(String(p.id), String(p.name));
      }
    }

    const orders = new Map<string, {
      orderId: string;
      customer: string | null;
      date: string | null;
      status: string | null;
      notes: string | null;
      unitsOut: number;
      unitsBack: number;
    }>();

    const movements = list.map((r) => {
      const id = String(r.id);
      const actor = actorByMovement.get(id);
      const actorName = actor ? actor.name || (actor.userId ? userNames.get(actor.userId) || '' : '') : '';
      const wholesale = wholesaleDto(r);
      if (wholesale && (r.movement_type === 'PEDIDO_MAYORISTA' || r.movement_type === 'DEVOLUCION')) {
        const prev = orders.get(wholesale.orderId) ?? {
          orderId: wholesale.orderId,
          customer: wholesale.customer,
          date: wholesale.date,
          status: wholesale.status,
          notes: wholesale.notes,
          unitsOut: 0,
          unitsBack: 0,
        };
        const units = Math.abs(Number(r.quantity_change) || 0);
        if (r.movement_type === 'PEDIDO_MAYORISTA') prev.unitsOut += units;
        else prev.unitsBack += units;
        if (!prev.customer && wholesale.customer) prev.customer = wholesale.customer;
        orders.set(wholesale.orderId, prev);
      }
      return {
        id,
        what: movementText(String(r.movement_type), r.reference ? String(r.reference) : ''),
        type: String(r.movement_type),
        change: Number(r.quantity_change) || 0,
        stockBefore: Number(r.previous_stock) || 0,
        stockAfter: Number(r.new_stock) || 0,
        reference: r.reference ? String(r.reference) : '',
        actor: actorName,
        date: r.created_at,
        variant: variants.get(String(r.variant_id)) ?? null,
        wholesale,
      };
    });

    const first = movements.find((m) => m.variant)?.variant;
    const title = scopedToVariant
      ? [first?.productName, first?.color, first?.size ? `T. ${first.size}` : ''].filter(Boolean).join(' · ') || 'Artículo'
      : first?.productName || 'Artículo';

    res.json({
      title,
      scope: scopedToVariant ? 'variant' : 'article',
      truncated: list.length >= 1000,
      movements,
      orders: Array.from(orders.values()).sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
    });
  } catch (e: any) {
    console.error('[StockSync history]', e);
    res.status(500).json({ message: 'No pude cargar el historial de este artículo.' });
  }
};

export const resyncAll = async (_req: Request, res: Response) => {
  try {
    const n = await enqueueAllLinked();
    await setEngineState('full_resync_enabled', '1');
    await setEngineState('last_full_resync_at', new Date().toISOString());
    res.json({ queued: n, message: `Listo. Se van a enviar ${n} productos a Mercado Libre y Tienda Nube. Esto sigue solo, podés cerrar esta pantalla.` });
  } catch (e: any) {
    res.status(500).json({ message: 'No pude empezar el envío. Probá de nuevo.' });
  }
};

export const retryAll = async (_req: Request, res: Response) => {
  try {
    const n = await retryAllNow();
    res.json({ retried: n, message: n ? `Reintentando ${n} producto(s) ahora.` : 'No había nada pendiente.' });
  } catch {
    res.status(500).json({ message: 'No pude reintentar. Probá de nuevo.' });
  }
};

export const retryOne = async (req: Request, res: Response) => {
  try {
    await retryVariantNow(String(req.params.variantId));
    res.json({ message: 'Reintentando ahora.' });
  } catch {
    res.status(500).json({ message: 'No pude reintentar. Probá de nuevo.' });
  }
};

/** Qué más pasaría al elegir ese producto: otras ventas iguales pendientes y vínculos con otros productos. */
export const previewLine = async (req: Request, res: Response) => {
  try {
    const lineId = Number(req.params.lineId);
    const variantId = String(req.query?.variantId || '').trim();
    if (!lineId || !variantId) return res.status(400).json({ message: 'Elegí un producto.' });
    const r = await previewUnmatchedLine(lineId, variantId);
    if (!r) return res.status(404).json({ message: 'No encontré esa venta' });
    res.json(r);
  } catch (e: any) {
    console.error('[StockSync preview]', e);
    res.status(500).json({ message: 'No pude revisar las otras ventas. Probá de nuevo.' });
  }
};

export const resolveLine = async (req: Request, res: Response) => {
  try {
    const lineId = Number(req.params.lineId);
    const variantId = String(req.body?.variantId || '').trim();
    const pack = Math.max(1, Math.floor(Number(req.body?.pack) || 1));
    const remember = req.body?.remember !== false;
    if (!lineId || !variantId) return res.status(400).json({ message: 'Elegí un producto.' });
    const alsoLineIds = (Array.isArray(req.body?.alsoLineIds) ? req.body.alsoLineIds : [])
      .map(Number)
      .filter((n: number) => Number.isInteger(n) && n > 0);
    const r = await resolveUnmatchedLine(lineId, variantId, pack, remember, {
      alsoLineIds,
      replaceLink: req.body?.replaceLink === true,
    });
    res.status(r.ok ? 200 : 409).json(r);
  } catch (e: any) {
    console.error('[StockSync resolve]', e);
    res.status(500).json({ message: 'No pude guardar. Probá de nuevo.' });
  }
};

export const dismissLine = async (req: Request, res: Response) => {
  try {
    const ok = await dismissUnmatchedLine(Number(req.params.lineId));
    res.json({ ok, message: ok ? 'Listo, no se descuenta nada por esta venta.' : 'Ya estaba resuelta.' });
  } catch {
    res.status(500).json({ message: 'No pude guardar. Probá de nuevo.' });
  }
};

export const dismissAlert = async (req: Request, res: Response) => {
  try {
    await execute(`UPDATE stock_alerts SET dismissed_at = NOW() WHERE id = ? AND dismissed_at IS NULL`, [String(req.params.id)]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ message: 'No pude guardar. Probá de nuevo.' });
  }
};

export const dismissAllAlerts = async (_req: Request, res: Response) => {
  try {
    await execute(`UPDATE stock_alerts SET dismissed_at = NOW() WHERE dismissed_at IS NULL`);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ message: 'No pude guardar. Probá de nuevo.' });
  }
};

export const checkOrdersNow = async (_req: Request, res: Response) => {
  try {
    const r = await checkRecentOrders(48 * 60 * 60 * 1000);
    res.json({
      ...r,
      message: r.errors.length
        ? `Revisé ${r.tn + r.ml} ventas, pero hubo problemas: ${r.errors[0]}`
        : `Listo. Revisé ${r.tn} ventas de Tienda Nube y ${r.ml} de Mercado Libre de las últimas 48 horas.`,
    });
  } catch (e: any) {
    res.status(500).json({ message: 'No pude revisar las ventas. Probá de nuevo.' });
  }
};

export const reprocessOrder = async (req: Request, res: Response) => {
  try {
    const platform = String(req.body?.platform || '');
    const orderId = String(req.body?.orderId || '').replace(/[^0-9A-Za-z-]/g, '');
    if (!orderId) return res.status(400).json({ message: 'Escribí el número de venta.' });
    if (platform === 'tiendanube') {
      const r = await ingestTiendaNubeOrderById(orderId);
      return res.json(r);
    }
    if (platform === 'mercadolibre') {
      const { result } = await ingestMercadoLibreOrderById(orderId);
      return res.json(result);
    }
    res.status(400).json({ message: 'Elegí Tienda Nube o Mercado Libre.' });
  } catch (e: any) {
    res.status(500).json({ message: e?.message || 'No pude procesar esa venta.' });
  }
};

/** Ventas Full que se habían descontado: lo encontrado hasta ahora. */
export const getFullRecovery = async (_req: Request, res: Response) => {
  try {
    const { fullRecoveryStatus } = await import('./fullRecovery');
    const { scan, groups } = await fullRecoveryStatus();
    const variants = await variantsById(groups.map((g) => g.variantId));
    const items = groups
      .filter((g) => variants.has(g.variantId))
      .map((g) => ({
        variant: variants.get(g.variantId)!,
        recounted: g.recounted,
        units: g.units,
        oversold: g.oversold,
        sales: g.entries.length,
      }))
      .sort((a, b) => b.units - a.units || a.variant.productName.localeCompare(b.variant.productName, 'es'));
    res.json({ scan, items });
  } catch (e: any) {
    console.error('[StockSync full]', e);
    res.status(500).json({ message: 'No pude cargar las ventas Full. Probá de nuevo.' });
  }
};

export const scanFullRecovery = async (_req: Request, res: Response) => {
  try {
    const { startFullScan } = await import('./fullRecovery');
    await startFullScan();
    res.json({ ok: true });
  } catch (e: any) {
    console.error('[StockSync full scan]', e);
    res.status(500).json({ message: 'No pude empezar la búsqueda. Probá de nuevo.' });
  }
};

export const applyFullRecoveryNow = async (req: Request, res: Response) => {
  try {
    const items = (Array.isArray(req.body?.items) ? req.body.items : [])
      .map((i: any) => ({ variantId: String(i?.variantId || ''), recounted: i?.recounted === true, units: Number(i?.units) || 0 }))
      .filter((i: any) => i.variantId && i.units > 0);
    if (!items.length) return res.status(400).json({ message: 'Elegí al menos un producto.' });
    const { applyFullRecovery } = await import('./fullRecovery');
    const { referenceForManualAdjust } = await import('../controllers/stock.controller');
    const r = await applyFullRecovery(items, await referenceForManualAdjust((req as any).user));
    const changed = r.changed ? ` ${r.changed} cambiaron mientras tanto: revisalos de nuevo.` : '';
    res.json({ ...r, message: `Listo: volvieron ${r.units} u. de ${r.products} producto(s).${changed}` });
  } catch (e: any) {
    console.error('[StockSync full apply]', e);
    res.status(500).json({ message: 'No pude devolver todo. Lo que ya volvió no se repite: probá de nuevo.' });
  }
};

export const getLinks = async (req: Request, res: Response) => {
  try {
    const { getVariantLinks } = await import('./links');
    res.json({ links: await getVariantLinks(String(req.params.variantId)) });
  } catch (e: any) {
    console.error('[StockSync links]', e);
    res.status(500).json({ message: 'No pude cargar los vínculos. Probá de nuevo.' });
  }
};

export const fixLink = async (req: Request, res: Response) => {
  try {
    const { fixVariantLink } = await import('./links');
    const key = String(req.body?.key || '');
    const externalVariantId = String(req.body?.externalVariantId || '');
    if (!key || !externalVariantId) return res.status(400).json({ message: 'Elegí una variación.' });
    res.json({ message: await fixVariantLink(String(req.params.variantId), key, externalVariantId) });
  } catch (e: any) {
    res.status(400).json({ message: e?.message || 'No pude corregir el vínculo.' });
  }
};

export const removeLink = async (req: Request, res: Response) => {
  try {
    const { removeVariantLink } = await import('./links');
    const key = String(req.body?.key || '');
    if (!key) return res.status(400).json({ message: 'Falta el vínculo.' });
    res.json({ message: await removeVariantLink(String(req.params.variantId), key) });
  } catch (e: any) {
    res.status(400).json({ message: e?.message || 'No pude quitar el vínculo.' });
  }
};

export const cleanupStaleLinks = async (_req: Request, res: Response) => {
  try {
    const { removeStaleLinks } = await import('./links');
    const n = await removeStaleLinks();
    res.json({
      removed: n,
      message: n ? `Listo, quité ${n} vínculo(s) viejo(s). Las publicaciones principales siguen funcionando.` : 'No había vínculos viejos para quitar.',
    });
  } catch (e: any) {
    console.error('[StockSync cleanup]', e);
    res.status(500).json({ message: 'No pude limpiar los vínculos. Probá de nuevo.' });
  }
};
