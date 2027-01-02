/**
 * Ventas de Tienda Nube y Mercado Libre → stock del Hub.
 *
 * Reglas:
 *  - Cada venta se descuenta UNA sola vez (estado en channel_orders + clave de idempotencia por línea).
 *  - Una orden de Tienda Nube sin pagar reserva el stock durante 1 hora desde que se creó. Si se paga,
 *    la reserva pasa a ser la venta; si no, el stock se libera (y si se paga después, se descuenta ahí).
 *  - Si la venta se cancela, se devuelve exactamente lo que se había descontado.
 *    En Mercado Libre, si la mercadería ya salió (devolución), el stock no vuelve
 *    hasta que la devolución llega al depósito del vendedor.
 *  - Las ventas de Mercado Libre Full no mueven stock, ni al venderse ni al cancelarse: salen del depósito de
 *    Mercado Libre. Quedan anotadas (estado 'full') para los reportes. Se sabe por el envío de la venta, no por
 *    la publicación, porque una misma publicación puede vender por Full y por Flex.
 *  - Si no hay stock suficiente, se descuenta solo lo que hay (el stock queda en 0) y se deja un aviso.
 *    Al cancelar se devuelve exactamente lo que se había descontado, no lo que pedía la venta.
 *  - Si no se sabe qué producto es, la línea queda "sin identificar" para que alguien la elija.
 *    Nunca se adivina con búsquedas aproximadas.
 *  - Las ventas anteriores al arranque del motor nuevo no se tocan (ya las manejó el sistema viejo).
 */
import axios from 'axios';
import { execute, get, query } from '../database/db';
import { applyEntriesInTx, Conn, enqueueSyncInTx, LedgerEntry, MovementType, q, q1, withTransaction } from './ledger';
import { fetchMlItem, getMlAccessToken, mlItemIdCandidates, withMlRetry } from './mlClient';
import { mlLogisticType } from '../services/sameDayShipments.logic';
import { fetchMlShipment, lookupMlCancelStock } from './mlReturns';
import { getEngineState } from './schema';

export type Platform = 'tiendanube' | 'mercadolibre';

export type OrderLine = {
  lineKey: string;
  itemId: string;
  variantExtId: string;
  sku: string;
  title: string;
  quantity: number;
};

export type NormalizedOrder = {
  platform: Platform;
  externalOrderId: string;
  orderNumber: string | null;
  createdAt: Date | null;
  /** Cuándo se pagó (si la plataforma lo informa). Decide si la venta es anterior al motor nuevo. */
  paidAt: Date | null;
  remoteStatus: string;
  /** 'hold': orden de Tienda Nube abierta y sin pagar todavía. */
  intent: 'apply' | 'revert' | 'await_return' | 'hold' | 'ignore';
  /** ML: el stock que vuelve es porque la devolución llegó al depósito. */
  revertLabel?: 'cancel' | 'return';
  buyer: string | null;
  lines: OrderLine[];
  /** ML: envío de la venta. Dice si salió de Full. */
  shipmentId?: string | null;
  /** ML: se acordó la entrega con el comprador, nunca va a tener envío. */
  noShipping?: boolean;
};

type Resolution =
  | { kind: 'variant'; variantId: string; pack: number }
  | { kind: 'bundle'; bundleId: string; items: Array<{ variantId: string; unitsPerSale: number }> }
  | { kind: 'unmatched'; reason: string };

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const s = (v: unknown) => (v == null ? '' : String(v).trim());
const PLATFORM_LABEL: Record<Platform, string> = { tiendanube: 'Tienda Nube', mercadolibre: 'Mercado Libre' };

// ---------------------------------------------------------------------------
// Normalización de órdenes
// ---------------------------------------------------------------------------

function toDate(v: unknown): Date | null {
  if (!v) return null;
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d;
}

export function normalizeTiendaNubeOrder(order: any): NormalizedOrder {
  const status = s(order?.status).toLowerCase();
  const payment = s(order?.payment_status).toLowerCase();
  let intent: NormalizedOrder['intent'] = 'ignore';
  if (status === 'cancelled' || payment === 'refunded' || payment === 'voided') intent = 'revert';
  else if (payment === 'paid') intent = 'apply';
  else if (status === 'open' && (payment === 'pending' || payment === 'authorized')) intent = 'hold';

  const lines: OrderLine[] = (Array.isArray(order?.products) ? order.products : []).map((p: any, idx: number) => ({
    lineKey: `l${s(p?.id) || idx}`,
    itemId: s(p?.product_id),
    variantExtId: s(p?.variant_id),
    sku: s(p?.sku),
    title: [s(p?.name), Array.isArray(p?.variant_values) ? p.variant_values.join(' / ') : ''].filter(Boolean).join(' — '),
    quantity: Math.max(0, Math.floor(Number(p?.quantity) || 0)),
  }));

  return {
    platform: 'tiendanube',
    externalOrderId: s(order?.id),
    orderNumber: s(order?.number) || null,
    createdAt: toDate(order?.created_at),
    paidAt: toDate(order?.paid_at),
    remoteStatus: `${status || '-'} / ${payment || '-'}`,
    intent,
    buyer: s(order?.customer?.name || order?.contact_name) || null,
    lines,
  };
}

export function normalizeMercadoLibreOrder(order: any): NormalizedOrder {
  const status = s(order?.status).toLowerCase();
  let intent: NormalizedOrder['intent'] = 'ignore';
  if (status === 'cancelled' || status === 'invalid') intent = 'revert';
  else if (status === 'paid') intent = 'apply';

  const lines: OrderLine[] = (Array.isArray(order?.order_items) ? order.order_items : []).map((oi: any, idx: number) => {
    const itemId = s(oi?.item?.id);
    const variation = s(oi?.item?.variation_id);
    const attrs = Array.isArray(oi?.item?.variation_attributes)
      ? oi.item.variation_attributes.map((a: any) => s(a?.value_name)).filter(Boolean).join(' / ')
      : '';
    return {
      lineKey: `${idx}:${itemId || 'item'}:${variation || '0'}`,
      itemId,
      variantExtId: variation,
      sku: s(oi?.item?.seller_sku || oi?.item?.seller_custom_field),
      title: [s(oi?.item?.title), attrs].filter(Boolean).join(' — '),
      quantity: Math.max(0, Math.floor(Number(oi?.quantity) || 0)),
    };
  });

  const approved = (Array.isArray(order?.payments) ? order.payments : [])
    .map((p: any) => toDate(p?.date_approved))
    .filter((d: Date | null): d is Date => !!d)
    .sort((a: Date, b: Date) => b.getTime() - a.getTime());
  return {
    platform: 'mercadolibre',
    externalOrderId: s(order?.id),
    orderNumber: s(order?.pack_id) || null,
    createdAt: toDate(order?.date_created),
    paidAt: approved[0] ?? toDate(order?.date_closed),
    remoteStatus: status || '-',
    intent,
    buyer: s(order?.buyer?.nickname) || null,
    lines,
    shipmentId: s(order?.shipping?.id) || null,
    noShipping: Array.isArray(order?.tags) && order.tags.includes('no_shipping'),
  };
}

/** Cuánto se espera a que Mercado Libre cree el envío de una venta paga antes de descontarla igual. */
export const ML_SHIPMENT_WAIT_MS = 30 * 60 * 1000;

/** ¿De qué depósito sale la venta? 'full' = de Mercado Libre; 'hub' = propio; 'wait' = todavía no se sabe. */
export function mlStockOwner(
  order: Pick<NormalizedOrder, 'shipmentId' | 'noShipping' | 'paidAt' | 'createdAt'>,
  shipment: any | null | 'error',
  now: number
): 'hub' | 'full' | 'wait' {
  if (shipment === 'error') return 'wait';
  if (order.shipmentId) return mlLogisticType(shipment) === 'fulfillment' ? 'full' : 'hub';
  if (order.noShipping) return 'hub';
  const since = order.paidAt ?? order.createdAt;
  return since && now < since.getTime() + ML_SHIPMENT_WAIT_MS ? 'wait' : 'hub';
}

export async function lookupMlStockOwner(order: NormalizedOrder): Promise<'hub' | 'full' | 'wait'> {
  let shipment: any | null | 'error' = null;
  if (order.shipmentId) {
    const token = await getMlAccessToken();
    shipment = token ? await fetchMlShipment(order.shipmentId, token.access_token) : 'error';
  }
  return mlStockOwner(order, shipment, Date.now());
}

// ---------------------------------------------------------------------------
// Identificación de producto (estricta)
// ---------------------------------------------------------------------------

function normSku(raw: string): string {
  return raw.toUpperCase().replace(/[\s\-\/]/g, '').replace(/^0+/, '');
}

async function variantsBySku(sku: string, packColumn: 'tienda_nube_pack_size' | 'mercado_libre_pack_size'): Promise<Array<{ id: string; pack: number }>> {
  if (!sku) return [];
  const exact = (await query(
    `SELECT DISTINCT pv.id, COALESCE(NULLIF(p.${packColumn}, 0), 1) AS pack
     FROM product_variants pv
     JOIN product_colors pc ON pc.id = pv.product_color_id
     JOIN products p ON p.id = pc.product_id
     WHERE pv.external_sku = ? OR pv.sku = ?`,
    [sku, sku]
  )) as any[];
  if (exact.length) return exact.map((r) => ({ id: String(r.id), pack: Number(r.pack) || 1 }));
  const n = normSku(sku);
  if (!n) return [];
  const loose = (await query(
    `SELECT DISTINCT pv.id, COALESCE(NULLIF(p.${packColumn}, 0), 1) AS pack
     FROM product_variants pv
     JOIN product_colors pc ON pc.id = pv.product_color_id
     JOIN products p ON p.id = pc.product_id
     WHERE TRIM(LEADING '0' FROM REPLACE(REPLACE(REPLACE(UPPER(TRIM(COALESCE(pv.external_sku, ''))), '-', ''), '/', ''), ' ', '')) = ?
        OR TRIM(LEADING '0' FROM REPLACE(REPLACE(REPLACE(UPPER(TRIM(COALESCE(pv.sku, ''))), '-', ''), '/', ''), ' ', '')) = ?`,
    [n, n]
  )) as any[];
  return loose.map((r) => ({ id: String(r.id), pack: Number(r.pack) || 1 }));
}

async function loadBundle(bundleId: string): Promise<Resolution> {
  const items = (await query(
    `SELECT variant_id, units_per_sale FROM publication_stock_bundle_items WHERE bundle_id = ? ORDER BY sort_order, id`,
    [bundleId]
  )) as any[];
  if (!items.length) return { kind: 'unmatched', reason: 'El pack multicolor no tiene productos cargados' };
  return {
    kind: 'bundle',
    bundleId,
    items: items.map((r) => ({ variantId: String(r.variant_id), unitsPerSale: Math.max(1, Number(r.units_per_sale) || 1) })),
  };
}

/** Clave del vínculo, igual a la que usa la sincronización (stock_sync_exclusions / stock_sync_targets). */
export function linkKey(platform: Platform, productId: string, externalVariantId: string): string {
  return platform === 'tiendanube' ? `tn:${productId}/${externalVariantId}` : `ml:${productId}/${externalVariantId || '-'}`;
}

/**
 * Si varios productos están vinculados a la misma publicación, se descartan los vínculos que el usuario quitó
 * o reemplazó (pueden renacer desde las columnas viejas del producto). Con un solo producto no cambia nada.
 */
export function dropRemovedLinks<T extends { id: string; key: string }>(rows: T[], removed: Set<string>): T[] {
  if (new Set(rows.map((r) => r.id)).size < 2) return rows;
  const alive = rows.filter((r) => !removed.has(`${r.id}|${r.key}`));
  return alive.length ? alive : rows;
}

async function activeLinks(
  platform: Platform,
  pubs: any[],
  externalVariantId: string,
  sku: string
): Promise<Array<{ id: string; pack: number; key: string }>> {
  const rows = pubs.map((p) => ({
    id: String(p.id),
    pack: Number(p.pack),
    key: linkKey(platform, s(p.product), externalVariantId),
  }));
  if (new Set(rows.map((r) => r.id)).size < 2) return rows;
  const removed = (await query(`SELECT variant_id, target_key FROM stock_sync_exclusions WHERE target_key IN (?)`, [
    Array.from(new Set(rows.map((r) => r.key))),
  ])) as any[];
  const alive = dropRemovedLinks(rows, new Set(removed.map((r) => `${r.variant_id}|${r.target_key}`)));
  const ids = Array.from(new Set(alive.map((r) => r.id)));
  if (ids.length < 2 || !sku) return alive;
  const same = (await query(`SELECT id FROM product_variants WHERE id IN (?) AND (external_sku = ? OR sku = ?)`, [ids, sku, sku])) as any[];
  return narrowBySku(alive, same.map((r) => String(r.id)));
}

/**
 * Publicación vinculada a varios productos: si el SKU de la venta es exactamente el de uno solo de ellos, es ese.
 * Si no coincide con ninguno, o coincide con más de uno, no se adivina.
 */
export function narrowBySku<T extends { id: string }>(rows: T[], idsWithSku: string[]): T[] {
  const match = new Set(idsWithSku);
  return match.size === 1 ? rows.filter((r) => match.has(r.id)) : rows;
}

function uniqueVariant(rows: Array<{ id: string; pack: number }>, what: string): Resolution | null {
  const ids = Array.from(new Set(rows.map((r) => r.id)));
  if (ids.length === 1) return { kind: 'variant', variantId: ids[0], pack: Math.max(1, rows[0].pack) };
  if (ids.length > 1) return { kind: 'unmatched', reason: `${what} coincide con ${ids.length} productos distintos` };
  return null;
}

export async function resolveTiendaNubeLine(line: OrderLine): Promise<Resolution> {
  if (line.itemId && line.variantExtId) {
    const b = await get(
      `SELECT id FROM publication_stock_bundles WHERE platform = 'tiendanube' AND external_product_id = ? AND external_variant_id = ?`,
      [line.itemId, line.variantExtId]
    ).catch(() => null);
    if (b?.id) return loadBundle(String(b.id));
  }
  if (line.variantExtId) {
    const pubs = (await query(
      `SELECT variant_id AS id, external_product_id AS product, COALESCE(NULLIF(pack_size, 0), 1) AS pack
       FROM variant_publications WHERE platform = 'tiendanube' AND external_variant_id = ?`,
      [line.variantExtId]
    )) as any[];
    const r = uniqueVariant(await activeLinks('tiendanube', pubs, line.variantExtId, line.sku), 'El vínculo de Tienda Nube');
    if (r) return r;
    const legacy = (await query(
      `SELECT pv.id, COALESCE(NULLIF(p.tienda_nube_pack_size, 0), 1) AS pack
       FROM product_variants pv
       JOIN product_colors pc ON pc.id = pv.product_color_id
       JOIN products p ON p.id = pc.product_id
       WHERE pv.tienda_nube_variant_id = ?`,
      [line.variantExtId]
    )) as any[];
    const r2 = uniqueVariant(legacy.map((p) => ({ id: String(p.id), pack: Number(p.pack) })), 'El vínculo de Tienda Nube');
    if (r2) return r2;
  }
  const bySku = uniqueVariant(await variantsBySku(line.sku, 'tienda_nube_pack_size'), `El SKU "${line.sku}"`);
  if (bySku) return bySku;
  return {
    kind: 'unmatched',
    reason: line.sku ? `No hay ningún producto con SKU "${line.sku}" ni vinculado a esta publicación` : 'La publicación no está vinculada y no tiene SKU',
  };
}

export async function resolveMercadoLibreLine(line: OrderLine): Promise<Resolution> {
  const items = mlItemIdCandidates(line.itemId);
  const v = line.variantExtId;
  if (items.length) {
    const b = await get(
      `SELECT id FROM publication_stock_bundles WHERE platform = 'mercadolibre' AND external_product_id IN (?) AND external_variant_id = ? LIMIT 1`,
      [items, v]
    ).catch(() => null);
    if (b?.id) return loadBundle(String(b.id));

    const pubs = (await query(
      `SELECT variant_id AS id, external_product_id AS product, COALESCE(NULLIF(pack_size, 0), 1) AS pack
       FROM variant_publications WHERE platform = 'mercadolibre' AND external_product_id IN (?) AND external_variant_id = ?`,
      [items, v]
    )) as any[];
    const r = uniqueVariant(await activeLinks('mercadolibre', pubs, v, line.sku), 'El vínculo de Mercado Libre');
    if (r) return r;
  }
  if (v) {
    const legacy = (await query(
      `SELECT pv.id, COALESCE(NULLIF(p.mercado_libre_pack_size, 0), 1) AS pack
       FROM product_variants pv
       JOIN product_colors pc ON pc.id = pv.product_color_id
       JOIN products p ON p.id = pc.product_id
       WHERE pv.mercado_libre_variant_id = ?`,
      [v]
    )) as any[];
    const r = uniqueVariant(legacy.map((p) => ({ id: String(p.id), pack: Number(p.pack) })), 'La variación de Mercado Libre');
    if (r) return r;
  } else if (items.length) {
    const legacy = (await query(
      `SELECT pv.id, COALESCE(NULLIF(p.mercado_libre_pack_size, 0), 1) AS pack
       FROM product_variants pv
       JOIN product_colors pc ON pc.id = pv.product_color_id
       JOIN products p ON p.id = pc.product_id
       WHERE pv.mercado_libre_item_id IN (?)`,
      [items]
    )) as any[];
    const r = uniqueVariant(legacy.map((p) => ({ id: String(p.id), pack: Number(p.pack) })), 'La publicación de Mercado Libre');
    if (r) return r;
  }

  let sku = line.sku;
  if (!sku && line.itemId) sku = await mlSkuFromItem(line.itemId, v);
  const bySku = uniqueVariant(await variantsBySku(sku, 'mercado_libre_pack_size'), `El SKU "${sku}"`);
  if (bySku) return bySku;
  return {
    kind: 'unmatched',
    reason: sku ? `No hay ningún producto con SKU "${sku}" ni vinculado a esta publicación` : 'La publicación no está vinculada y no tiene SKU',
  };
}

async function mlSkuFromItem(itemId: string, variationId: string): Promise<string> {
  try {
    const token = await getMlAccessToken();
    if (!token) return '';
    const fetched = await fetchMlItem(itemId, token, variationId || undefined);
    if (!fetched.ok) return '';
    const item = fetched.item;
    const skuOf = (x: any) => {
      const attr = Array.isArray(x?.attributes) ? x.attributes.find((a: any) => s(a?.id).toUpperCase() === 'SELLER_SKU') : null;
      return s(attr?.value_name ?? attr?.value) || s(x?.seller_sku ?? x?.seller_custom_field);
    };
    if (variationId && Array.isArray(item.variations)) {
      const vv = item.variations.find((x: any) => s(x?.id) === variationId);
      if (vv && skuOf(vv)) return skuOf(vv);
    }
    return skuOf(item);
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Procesamiento (máquina de estados)
// ---------------------------------------------------------------------------

export type IngestResult = {
  state: string;
  applied: number;
  reverted: number;
  unmatched: number;
  message: string;
};

function saleType(p: Platform): MovementType {
  return p === 'tiendanube' ? 'VENTA_TIENDA_NUBE' : 'VENTA_MERCADO_LIBRE';
}
function cancelType(p: Platform): MovementType {
  return p === 'tiendanube' ? 'CANCEL_VENTA_TIENDA_NUBE' : 'CANCEL_VENTA_MERCADO_LIBRE';
}
function orderRef(o: { platform: Platform; externalOrderId: string; orderNumber?: string | null }): string {
  const num = o.orderNumber && o.platform === 'tiendanube' ? ` (#${o.orderNumber})` : '';
  return o.platform === 'tiendanube' ? `Orden TN: ${o.externalOrderId}${num}` : `Orden ML: ${o.externalOrderId}`;
}

/** Movimientos que el sistema viejo hizo para esta orden (para no descontar dos veces). */
async function legacyNetByVariant(platform: Platform, orderId: string): Promise<{ sold: Map<string, number>; cancelled: boolean }> {
  const rows =
    platform === 'tiendanube'
      ? ((await query(
          `SELECT variant_id, movement_type, SUM(quantity_change) AS qty FROM stock_movements
           WHERE idempotency_key IS NULL
             AND ((movement_type = 'VENTA_TIENDA_NUBE' AND reference = ?)
               OR (movement_type = 'CANCEL_VENTA_TIENDA_NUBE' AND reference = ?))
           GROUP BY variant_id, movement_type`,
          [`Orden TN: ${orderId}`, `Cancelación orden TN: ${orderId}`]
        )) as any[])
      : ((await query(
          `SELECT variant_id, movement_type, SUM(quantity_change) AS qty FROM stock_movements
           WHERE idempotency_key IS NULL AND movement_type = 'VENTA_MERCADO_LIBRE'
             AND (reference = ? OR reference LIKE ?)
           GROUP BY variant_id, movement_type`,
          [`Orden ML: ${orderId}`, `Orden ML: ${orderId} · %`]
        )) as any[]);
  const sold = new Map<string, number>();
  let cancelled = false;
  for (const r of rows) {
    if (String(r.movement_type).startsWith('CANCEL_')) {
      cancelled = true;
      continue;
    }
    const units = Math.max(0, -Math.round(Number(r.qty) || 0));
    if (units > 0) sold.set(String(r.variant_id), (sold.get(String(r.variant_id)) ?? 0) + units);
  }
  return { sold, cancelled };
}

async function variantLabel(variantId: string): Promise<string> {
  const r = await get(
    `SELECT p.name, c.name AS color, sz.size_code
     FROM product_variants pv
     JOIN product_colors pc ON pc.id = pv.product_color_id
     JOIN products p ON p.id = pc.product_id
     LEFT JOIN colors c ON c.id = pc.color_id
     LEFT JOIN sizes sz ON sz.id = pv.size_id
     WHERE pv.id = ?`,
    [variantId]
  );
  if (!r) return variantId;
  return [s(r.name), s(r.color), s(r.size_code) ? `talle ${s(r.size_code)}` : ''].filter(Boolean).join(' · ');
}

type PreparedLine = {
  line: OrderLine;
  rows: Array<{ lineKey: string; variantId: string | null; bundleId: string | null; pack: number; units: number; state: 'applied' | 'unmatched'; reason?: string }>;
};

async function prepareLines(order: NormalizedOrder): Promise<PreparedLine[]> {
  const out: PreparedLine[] = [];
  for (const line of order.lines) {
    if (line.quantity <= 0) continue;
    const res =
      order.platform === 'tiendanube' ? await resolveTiendaNubeLine(line) : await resolveMercadoLibreLine(line);
    if (res.kind === 'variant') {
      out.push({
        line,
        rows: [{ lineKey: line.lineKey, variantId: res.variantId, bundleId: null, pack: res.pack, units: line.quantity * res.pack, state: 'applied' }],
      });
    } else if (res.kind === 'bundle') {
      out.push({
        line,
        rows: res.items.map((it) => ({
          lineKey: `${line.lineKey}#${it.variantId}`,
          variantId: it.variantId,
          bundleId: res.bundleId,
          pack: it.unitsPerSale,
          units: line.quantity * it.unitsPerSale,
          state: 'applied' as const,
        })),
      });
    } else {
      out.push({ line, rows: [{ lineKey: line.lineKey, variantId: null, bundleId: null, pack: 1, units: 0, state: 'unmatched', reason: res.reason }] });
    }
  }
  return out;
}

/** Venta que el sistema viejo ya tuvo que haber manejado (pagada antes del corte). */
export function isBeforeCutover(order: Pick<NormalizedOrder, 'createdAt' | 'paidAt'>, cutover: Date): boolean {
  const decisive = order.paidAt ?? order.createdAt;
  return !!decisive && decisive.getTime() < cutover.getTime();
}

/** Cuánto se guarda el stock de una orden de Tienda Nube sin pagar, contado desde que se creó. */
export const HOLD_MS = 60 * 60 * 1000;

/** Qué hacer con la reserva de una orden que todavía no está pagada. */
export function holdAction(
  state: string,
  order: Pick<NormalizedOrder, 'intent' | 'createdAt'>,
  now: number
): 'reserve' | 'release' | 'none' {
  const inTime = order.intent === 'hold' && !!order.createdAt && now < order.createdAt.getTime() + HOLD_MS;
  if (state === 'reserved') return inTime ? 'none' : 'release';
  return inTime && (state === 'new' || state === 'pending') ? 'reserve' : 'none';
}

type HeldLine = { lineKey: string; variantId: string; units: number; need: number };

/** ¿La reserva cubre justo lo que se está pagando? Si la orden cambió o faltó stock, no. */
export function holdMatchesSale(
  held: HeldLine[],
  sale: Array<{ lineKey: string; variantId: string | null; units: number }>
): boolean {
  const byKey = new Map(held.map((h) => [h.lineKey, h]));
  return (
    held.length === sale.length &&
    sale.every((r) => {
      const h = byKey.get(r.lineKey);
      return !!h && h.variantId === r.variantId && h.need === r.units && h.units === r.units;
    })
  );
}

const saleKey = (o: Pick<NormalizedOrder, 'platform' | 'externalOrderId'>, lineKey: string) =>
  `${o.platform}:${o.externalOrderId}:${lineKey}`;
const holdKey = (o: Pick<NormalizedOrder, 'platform' | 'externalOrderId'>, lineKey: string) => `${saleKey(o, lineKey)}:hold`;

async function heldLines(conn: Conn, order: Pick<NormalizedOrder, 'platform' | 'externalOrderId'>): Promise<HeldLine[]> {
  const rows = await q(
    conn,
    `SELECT line_key, variant_id, units, quantity, pack_size FROM channel_order_lines
     WHERE platform = ? AND external_order_id = ? AND state = 'held' FOR UPDATE`,
    [order.platform, order.externalOrderId]
  );
  return (rows as any[]).map((r) => ({
    lineKey: String(r.line_key),
    variantId: String(r.variant_id),
    units: Number(r.units) || 0,
    need: (Number(r.quantity) || 0) * (Number(r.pack_size) || 1),
  }));
}

/** Devuelve al stock lo reservado y borra las líneas, para que un pago posterior se procese de cero. */
async function releaseHoldInTx(conn: Conn, order: Pick<NormalizedOrder, 'platform' | 'externalOrderId'>, ref: string): Promise<number> {
  const held = await heldLines(conn, order);
  const taken = held.filter((h) => h.units > 0);
  const alive = new Set(
    taken.length
      ? ((await q(conn, `SELECT id FROM product_variants WHERE id IN (?)`, [taken.map((h) => h.variantId)])) as any[]).map((r) => String(r.id))
      : []
  );
  const results = await applyEntriesInTx(
    conn,
    taken
      .filter((h) => alive.has(h.variantId))
      .map((h) => ({
        variantId: h.variantId,
        delta: h.units,
        type: 'LIBERA_RESERVA_TIENDA_NUBE' as const,
        reference: ref,
        source: order.platform,
        sourceId: order.externalOrderId,
        idempotencyKey: `${holdKey(order, h.lineKey)}:release`,
      }))
  );
  await conn.query(`DELETE FROM channel_order_lines WHERE platform = ? AND external_order_id = ? AND state = 'held'`, [
    order.platform,
    order.externalOrderId,
  ]);
  return results.filter((r) => r.applied).length;
}

/** Libera las reservas que cumplieron la hora. Antes mira en Tienda Nube si la orden ya se pagó. */
export async function releaseExpiredHolds(now = Date.now()): Promise<number> {
  const rows = (await query(
    `SELECT external_order_id, order_number FROM channel_orders
     WHERE platform = 'tiendanube' AND state = 'reserved' AND order_created_at <= ? LIMIT 100`,
    [new Date(now - HOLD_MS)]
  )) as any[];
  let released = 0;
  for (const row of rows) {
    const order = { platform: 'tiendanube' as const, externalOrderId: String(row.external_order_id), orderNumber: s(row.order_number) || null };
    try {
      const r = await ingestTiendaNubeOrderById(order.externalOrderId);
      if (r.state !== 'not_found') {
        released += r.reverted ? 1 : 0;
        continue;
      }
    } catch (e: any) {
      console.warn(`[StockEngine] No pude consultar la orden TN ${order.externalOrderId}, libero la reserva igual:`, e?.message || e);
    }
    // Sin respuesta de Tienda Nube la hora se respeta igual. Si estaba paga, se descuenta en la próxima revisión.
    await withTransaction(async (conn) => {
      const cur = await q1(conn, `SELECT state FROM channel_orders WHERE platform = ? AND external_order_id = ? FOR UPDATE`, [
        order.platform,
        order.externalOrderId,
      ]);
      if (cur?.state !== 'reserved') return;
      await releaseHoldInTx(conn, order, orderRef(order));
      await conn.query(`UPDATE channel_orders SET state = 'pending' WHERE platform = ? AND external_order_id = ?`, [
        order.platform,
        order.externalOrderId,
      ]);
      released++;
    });
  }
  return released;
}

const FULL_MESSAGE = 'Venta Full: sale del depósito de Mercado Libre, no se descuenta';

/** Procesa una orden ya descargada. Idempotente: se puede llamar mil veces con la misma orden. */
export async function ingestOrder(order: NormalizedOrder): Promise<IngestResult> {
  if (!order.externalOrderId) return { state: 'invalid', applied: 0, reverted: 0, unmatched: 0, message: 'Orden sin ID' };
  const { platform, externalOrderId } = order;

  // Crear la fila si no existe (fuera de la transacción) para poder bloquearla después.
  await execute(
    `INSERT IGNORE INTO channel_orders (platform, external_order_id, state) VALUES (?, ?, 'new')`,
    [platform, externalOrderId]
  );

  // Identificar productos antes de abrir la transacción (puede consultar la API de ML).
  // Si la venta ya estaba procesada no hace falta (ML manda muchos avisos por la misma venta).
  const pre = await get(`SELECT state FROM channel_orders WHERE platform = ? AND external_order_id = ?`, [platform, externalOrderId]);
  const preState = s(pre?.state) || 'new';
  const needsLines =
    (order.intent === 'apply' && ['new', 'pending', 'reserved'].includes(preState)) ||
    holdAction(preState, order, Date.now()) === 'reserve';
  const prepared = needsLines ? await prepareLines(order) : [];
  const owner = needsLines && platform === 'mercadolibre' ? await lookupMlStockOwner(order) : 'hub';
  const labels = new Map<string, string>();
  for (const p of prepared) for (const r of p.rows) if (r.variantId && !labels.has(r.variantId)) labels.set(r.variantId, await variantLabel(r.variantId));
  const cutoverIso = await getEngineState('cutover_at');
  const cutover = cutoverIso ? new Date(cutoverIso) : null;
  const ref = orderRef(order);

  return withTransaction(async (conn) => {
    const row = await q1(conn, `SELECT state FROM channel_orders WHERE platform = ? AND external_order_id = ? FOR UPDATE`, [
      platform,
      externalOrderId,
    ]);
    let state = s(row?.state) || 'new';

    const touchMeta = async (newState: string, extra = '') => {
      await conn.query(
        `UPDATE channel_orders SET state = ?, remote_status = ?, order_number = COALESCE(?, order_number), buyer = COALESCE(?, buyer),
           order_created_at = COALESCE(?, order_created_at) ${extra}
         WHERE platform = ? AND external_order_id = ?`,
        [newState, order.remoteStatus.slice(0, 64), order.orderNumber?.slice(0, 64) ?? null, order.buyer?.slice(0, 255) ?? null, order.createdAt, platform, externalOrderId]
      );
      state = newState;
    };

    // Primera vez que vemos esta orden: ¿la manejó el sistema viejo?
    if (state === 'new') {
      const legacy = await legacyNetByVariant(platform, externalOrderId);
      if (legacy.sold.size > 0) {
        for (const [variantId, units] of legacy.sold) {
          await conn.query(
            `INSERT IGNORE INTO channel_order_lines (platform, external_order_id, line_key, quantity, pack_size, units, variant_id, state, title)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Venta procesada por el sistema anterior')`,
            [platform, externalOrderId, `legacy:${variantId}`, units, units, variantId, legacy.cancelled ? 'reverted' : 'applied']
          );
        }
        await touchMeta(legacy.cancelled ? 'reverted' : 'applied', ', applied_at = COALESCE(applied_at, NOW())');
      } else if (cutover && isBeforeCutover(order, cutover)) {
        await touchMeta('pre_cutover');
      }
    }

    if (state === 'pre_cutover') {
      await touchMeta('pre_cutover');
      return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Venta anterior al sistema nuevo: no se toca' };
    }

    if (state === 'full') {
      // No se descontó nada: si se cancela o se devuelve, tampoco hay nada que sumar.
      const cancelled = order.intent === 'revert' || order.intent === 'await_return';
      if (cancelled) {
        await conn.query(`UPDATE channel_order_lines SET state = 'cancelled' WHERE platform = ? AND external_order_id = ?`, [
          platform,
          externalOrderId,
        ]);
      }
      await touchMeta(cancelled ? 'cancelled' : 'full');
      return { state, applied: 0, reverted: 0, unmatched: 0, message: cancelled ? 'Venta Full cancelada: no mueve stock' : FULL_MESSAGE };
    }

    if (order.intent === 'await_return') {
      if (state === 'applied' || state === 'return_pending') {
        await touchMeta('return_pending');
        return {
          state,
          applied: 0,
          reverted: 0,
          unmatched: 0,
          message: 'Devolución en camino: el stock vuelve cuando llegue al depósito',
        };
      }
      if (state === 'reverted') {
        await touchMeta('reverted');
        return { state, applied: 0, reverted: 0, unmatched: 0, message: 'El stock de esta venta ya se había devuelto' };
      }
      await touchMeta('cancelled');
      return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Cancelada (no había stock descontado)' };
    }

    if (order.intent === 'apply') {
      if (state === 'applied' || state === 'reverted' || state === 'cancelled' || state === 'return_pending') {
        await touchMeta(state);
        return { state, applied: 0, reverted: 0, unmatched: 0, message: 'La venta ya estaba procesada' };
      }
      if (owner === 'wait') {
        await touchMeta('pending');
        return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Falta saber si la venta es Full: se vuelve a revisar' };
      }
      // Orden reservada: la reserva pasa a ser la venta. Si no coincide justo, se libera y se descuenta de cero.
      const converted = new Set<string>();
      if (state === 'reserved') {
        const held = await heldLines(conn, order);
        const sale = prepared.flatMap((p) => p.rows).filter((r) => r.state === 'applied');
        if (holdMatchesSale(held, sale)) {
          for (const h of held) {
            await conn.query(`UPDATE stock_movements SET movement_type = ?, idempotency_key = ? WHERE idempotency_key = ?`, [
              saleType(platform),
              saleKey(order, h.lineKey),
              holdKey(order, h.lineKey),
            ]);
            converted.add(h.lineKey);
          }
          await conn.query(
            `UPDATE channel_order_lines SET state = 'applied' WHERE platform = ? AND external_order_id = ? AND state = 'held'`,
            [platform, externalOrderId]
          );
        } else {
          await releaseHoldInTx(conn, order, ref);
        }
      }
      const entries: LedgerEntry[] = [];
      const entryLines: string[] = [];
      let unmatched = 0;
      for (const p of prepared) {
        for (const r of p.rows) {
          if (converted.has(r.lineKey)) continue;
          await conn.query(
            `INSERT INTO channel_order_lines
               (platform, external_order_id, line_key, external_item_id, external_variant_id, sku, title, quantity, pack_size, units, variant_id, bundle_id, state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE line_key = line_key`,
            [
              platform,
              externalOrderId,
              r.lineKey,
              p.line.itemId.slice(0, 64) || null,
              p.line.variantExtId.slice(0, 64) || null,
              p.line.sku.slice(0, 128) || null,
              (r.reason ? `${p.line.title} ⚠ ${r.reason}` : p.line.title).slice(0, 255) || null,
              p.line.quantity,
              r.pack,
              r.units,
              r.variantId,
              r.bundleId,
              owner === 'full' ? 'full' : r.state,
            ]
          );
          if (owner === 'full') continue;
          if (r.state === 'unmatched') {
            unmatched++;
            continue;
          }
          entries.push({
            variantId: r.variantId!,
            delta: -r.units,
            type: saleType(platform),
            reference: ref,
            source: platform,
            sourceId: externalOrderId,
            idempotencyKey: saleKey(order, r.lineKey),
            alertIfNegative: `Venta de ${PLATFORM_LABEL[platform]} sin stock suficiente: ${labels.get(r.variantId!) || r.variantId} (${r.units} u.).`,
          });
          entryLines.push(r.lineKey);
        }
      }
      if (owner === 'full') {
        await touchMeta('full');
        return { state, applied: 0, reverted: 0, unmatched: 0, message: FULL_MESSAGE };
      }
      const results = await applyEntriesInTx(conn, entries);
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        const lineKey = entryLines[i];
        if (!res?.applied || !lineKey || res.shortfall <= 0) continue;
        await conn.query(
          `UPDATE channel_order_lines SET units = ? WHERE platform = ? AND external_order_id = ? AND line_key = ?`,
          [res.deducted, platform, externalOrderId, lineKey]
        );
      }
      await touchMeta('applied', ', applied_at = NOW()');
      const applied = results.filter((x) => x.applied).length + converted.size;
      return {
        state,
        applied,
        reverted: 0,
        unmatched,
        message: unmatched ? `Descontado. ${unmatched} producto(s) sin identificar` : 'Descontado',
      };
    }

    if (order.intent === 'revert') {
      if (state === 'reserved') {
        const reverted = await releaseHoldInTx(conn, order, ref);
        await touchMeta('cancelled');
        return { state, applied: 0, reverted, unmatched: 0, message: 'Cancelada: se liberó la reserva' };
      }
      if (state !== 'applied' && state !== 'return_pending') {
        // Tuvo una reserva que venció: Tienda Nube suma la unidad al cancelar, así que se le reenvía el stock real.
        const once = await q(conn, `SELECT DISTINCT variant_id FROM stock_movements WHERE source = ? AND source_id = ?`, [platform, externalOrderId]);
        if (state === 'pending' && once.length) await enqueueSyncInTx(conn, (once as any[]).map((r) => String(r.variant_id)));
        await touchMeta(state === 'reverted' ? 'reverted' : 'cancelled');
        return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Cancelada (no había nada que devolver)' };
      }
      const lines = await q(
        conn,
        `SELECT line_key, variant_id, units, state FROM channel_order_lines WHERE platform = ? AND external_order_id = ? FOR UPDATE`,
        [platform, externalOrderId]
      );
      const lineVariantIds = (lines as any[]).map((l) => String(l.variant_id || '')).filter(Boolean);
      const alive = new Set(
        lineVariantIds.length
          ? ((await q(conn, `SELECT id FROM product_variants WHERE id IN (?)`, [lineVariantIds])) as any[]).map((r) => String(r.id))
          : []
      );
      const entries: LedgerEntry[] = [];
      for (const l of lines as any[]) {
        if (l.state !== 'applied' || !l.variant_id || !(Number(l.units) > 0)) continue;
        if (!alive.has(String(l.variant_id))) continue; // producto borrado: no hay a dónde devolver
        entries.push({
          variantId: String(l.variant_id),
          delta: Number(l.units),
          type: cancelType(platform),
          reference: order.revertLabel === 'return' ? `Devolución en depósito ${ref}` : `Cancelación ${ref}`,
          source: platform,
          sourceId: externalOrderId,
          idempotencyKey: `${platform}:${externalOrderId}:${l.line_key}:revert`,
        });
      }
      const results = await applyEntriesInTx(conn, entries);
      await conn.query(
        `UPDATE channel_order_lines SET state = CASE WHEN state = 'applied' THEN 'reverted' WHEN state IN ('unmatched', 'full') THEN 'cancelled' ELSE state END
         WHERE platform = ? AND external_order_id = ?`,
        [platform, externalOrderId]
      );
      await touchMeta('reverted', ', reverted_at = NOW()');
      const reverted = results.filter((x) => x.applied).length;
      const message = order.revertLabel === 'return' ? 'Devolución recibida en el depósito: stock devuelto' : 'Cancelada: stock devuelto';
      return { state, applied: 0, reverted, unmatched: 0, message };
    }

    // Sin pagar todavía.
    const hold = holdAction(state, order, Date.now());
    if (hold === 'release') {
      const reverted = await releaseHoldInTx(conn, order, ref);
      await touchMeta('pending');
      return { state, applied: 0, reverted, unmatched: 0, message: 'No se pagó: se liberó la reserva' };
    }
    if (hold === 'reserve') {
      const rows = prepared.flatMap((p) => p.rows.filter((r) => r.variantId).map((r) => ({ line: p.line, r })));
      if (rows.length) {
        const results = await applyEntriesInTx(
          conn,
          rows.map(({ r }) => ({
            variantId: r.variantId!,
            delta: -r.units,
            type: 'RESERVA_TIENDA_NUBE' as const,
            reference: ref,
            source: platform,
            sourceId: externalOrderId,
            idempotencyKey: holdKey(order, r.lineKey),
          }))
        );
        for (let i = 0; i < rows.length; i++) {
          const { line, r } = rows[i];
          await conn.query(
            `INSERT INTO channel_order_lines
               (platform, external_order_id, line_key, external_item_id, external_variant_id, sku, title, quantity, pack_size, units, variant_id, bundle_id, state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'held')`,
            [
              platform,
              externalOrderId,
              r.lineKey,
              line.itemId.slice(0, 64) || null,
              line.variantExtId.slice(0, 64) || null,
              line.sku.slice(0, 128) || null,
              line.title.slice(0, 255) || null,
              line.quantity,
              r.pack,
              results[i].deducted,
              r.variantId,
              r.bundleId,
            ]
          );
        }
        await touchMeta('reserved');
        return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Reservada 1 hora, a la espera del pago' };
      }
    }
    if (state === 'new') await touchMeta('pending');
    else await touchMeta(state);
    return { state, applied: 0, reverted: 0, unmatched: 0, message: 'Todavía no está pagada' };
  });
}

// ---------------------------------------------------------------------------
// Descarga desde las APIs
// ---------------------------------------------------------------------------

async function tnIntegration(): Promise<{ token: string; storeId: string } | null> {
  const i = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
  const storeId = s(i?.store_id || i?.user_id);
  if (!i?.access_token || !storeId) return null;
  return { token: String(i.access_token), storeId };
}

function tnHeaders(token: string) {
  return { Authentication: `bearer ${token}`, 'User-Agent': TN_USER_AGENT };
}

export async function fetchTiendaNubeOrder(orderIdOrNumber: string): Promise<any | null> {
  const tn = await tnIntegration();
  if (!tn) throw new Error('Tienda Nube no está conectada');
  const headers = tnHeaders(tn.token);
  const base = `https://api.tiendanube.com/v1/${tn.storeId}`;
  let r = await axios.get(`${base}/orders/${encodeURIComponent(orderIdOrNumber)}`, { headers, validateStatus: () => true });
  if (r.status === 404) {
    // A veces llega el número visible (ej. 1909) en lugar del ID interno.
    const search = await axios.get(`${base}/orders`, { headers, params: { q: orderIdOrNumber, per_page: 5 }, validateStatus: () => true });
    const hit = Array.isArray(search.data) ? search.data.find((o: any) => s(o?.number) === orderIdOrNumber || s(o?.id) === orderIdOrNumber) : null;
    if (!hit) return null;
    r = await axios.get(`${base}/orders/${hit.id}`, { headers, validateStatus: () => true });
  }
  if (r.status === 401 || r.status === 403) throw new Error('Tienda Nube rechazó el acceso a órdenes. Reconectá Tienda Nube.');
  if (r.status !== 200) throw new Error(`Tienda Nube respondió ${r.status} al pedir la orden ${orderIdOrNumber}`);
  return r.data;
}

export async function fetchMercadoLibreOrder(orderId: string): Promise<any | null> {
  const token = await getMlAccessToken();
  if (!token) throw new Error('Mercado Libre no está conectado');
  const r = await withMlRetry(() =>
    axios.get(`https://api.mercadolibre.com/orders/${encodeURIComponent(orderId)}`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
      validateStatus: (st) => st < 500 && st !== 429,
    })
  );
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`Mercado Libre respondió ${r.status} al pedir la orden ${orderId}`);
  return r.data;
}

export async function ingestTiendaNubeOrderById(orderId: string): Promise<IngestResult> {
  const raw = await fetchTiendaNubeOrder(orderId);
  if (!raw) return { state: 'not_found', applied: 0, reverted: 0, unmatched: 0, message: 'No existe en Tienda Nube' };
  return ingestOrder(normalizeTiendaNubeOrder(raw));
}

export async function ingestMercadoLibreOrderById(orderId: string): Promise<{ result: IngestResult; raw: any | null }> {
  const raw = await fetchMercadoLibreOrder(orderId);
  if (!raw) return { raw: null, result: { state: 'not_found', applied: 0, reverted: 0, unmatched: 0, message: 'No existe en Mercado Libre' } };
  const normalized = normalizeMercadoLibreOrder(raw);
  if (normalized.intent === 'revert') {
    const decision = await lookupMlCancelStock(raw);
    if (decision.action === 'await_return') normalized.intent = 'await_return';
    else if (decision.because === 'return_arrived' || decision.because === 'back_to_sender') normalized.revertLabel = 'return';
  }
  return { raw, result: await ingestOrder(normalized) };
}

// ---------------------------------------------------------------------------
// Red de seguridad: revisar periódicamente las órdenes recientes (por si se perdió un aviso)
// ---------------------------------------------------------------------------

export async function pollRecentOrders(sinceMs: number): Promise<{ tn: number; ml: number; errors: string[] }> {
  const since = new Date(sinceMs).toISOString();
  const errors: string[] = [];
  let tnCount = 0;
  let mlCount = 0;

  const tn = await tnIntegration();
  if (tn) {
    try {
      for (let page = 1; page <= 20; page++) {
        const r = await axios.get(`https://api.tiendanube.com/v1/${tn.storeId}/orders`, {
          headers: tnHeaders(tn.token),
          params: { updated_at_min: since, per_page: 50, page },
          validateStatus: () => true,
        });
        if (r.status === 404) break; // TN devuelve 404 cuando no hay más páginas
        if (r.status !== 200) {
          errors.push(`Tienda Nube respondió ${r.status} al listar órdenes`);
          break;
        }
        const list: any[] = Array.isArray(r.data) ? r.data : [];
        for (const o of list) {
          try {
            await ingestOrder(normalizeTiendaNubeOrder(o));
            tnCount++;
          } catch (e: any) {
            errors.push(`TN orden ${o?.id}: ${e?.message || e}`);
          }
        }
        if (list.length < 50) break;
      }
    } catch (e: any) {
      errors.push(`Tienda Nube: ${e?.message || e}`);
    }
  }

  const token = await getMlAccessToken().catch(() => null);
  if (token) {
    try {
      for (let offset = 0; offset < 1000; offset += 50) {
        const r = await withMlRetry(() =>
          axios.get(`https://api.mercadolibre.com/orders/search`, {
            headers: { Authorization: `Bearer ${token.access_token}` },
            params: { seller: token.user_id, 'order.date_last_updated.from': since, sort: 'date_desc', limit: 50, offset },
            validateStatus: (st) => st < 500 && st !== 429,
          })
        );
        if (r.status !== 200) {
          errors.push(`Mercado Libre respondió ${r.status} al listar órdenes`);
          break;
        }
        const list: any[] = Array.isArray(r.data?.results) ? r.data.results : [];
        for (const o of list) {
          try {
            const normalized = normalizeMercadoLibreOrder(o);
            if (normalized.intent === 'revert' && normalized.externalOrderId) {
              await ingestMercadoLibreOrderById(normalized.externalOrderId);
            } else {
              await ingestOrder(normalized);
            }
            mlCount++;
          } catch (e: any) {
            errors.push(`ML orden ${o?.id}: ${e?.message || e}`);
          }
        }
        if (list.length < 50) break;
      }
    } catch (e: any) {
      errors.push(`Mercado Libre: ${e?.message || e}`);
    }
    // Ventas pagas que quedaron sin descontar porque no se pudo saber si eran Full.
    try {
      const unknown = (await query(
        `SELECT external_order_id, order_created_at FROM channel_orders
         WHERE platform = 'mercadolibre' AND state = 'pending' AND remote_status = 'paid' ORDER BY updated_at LIMIT 200`
      )) as any[];
      for (const row of unknown) {
        const id = s(row.external_order_id);
        try {
          const { result } = await ingestMercadoLibreOrderById(id);
          const age = Date.now() - new Date(row.order_created_at || 0).getTime();
          if (result.state === 'pending' && age > ML_SHIPMENT_WAIT_MS) {
            errors.push(`ML orden ${id}: no pude leer el envío para saber si es Full. Todavía no se descontó.`);
          }
        } catch (e: any) {
          errors.push(`ML orden ${id}: ${e?.message || e}`);
        }
      }
    } catch (e: any) {
      errors.push(`Mercado Libre Full: ${e?.message || e}`);
    }
    try {
      const waiting = (await query(
        `SELECT external_order_id FROM channel_orders WHERE platform = 'mercadolibre' AND state = 'return_pending' LIMIT 200`
      )) as any[];
      for (const row of waiting) {
        const id = s(row?.external_order_id);
        if (!id) continue;
        try {
          await ingestMercadoLibreOrderById(id);
          mlCount++;
        } catch (e: any) {
          errors.push(`ML devolución ${id}: ${e?.message || e}`);
        }
      }
    } catch (e: any) {
      errors.push(`Mercado Libre devoluciones: ${e?.message || e}`);
    }
  }

  return { tn: tnCount, ml: mlCount, errors };
}

// ---------------------------------------------------------------------------
// Acciones del usuario sobre líneas sin identificar
// ---------------------------------------------------------------------------

type PendingLine = { lineId: number; orderNumber: string | null; quantity: number; date: string | null };

/** Otras ventas sin identificar de exactamente la misma publicación y variante. */
async function samePublicationPending(line: any): Promise<PendingLine[]> {
  const platform = String(line.platform) as Platform;
  const item = s(line.external_item_id);
  const extVar = s(line.external_variant_id);
  if (!item || (platform === 'tiendanube' && !extVar)) return [];
  const items = platform === 'mercadolibre' ? mlItemIdCandidates(item) : [item];
  if (!items.length) return [];
  const rows = (await query(
    `SELECT l.id, l.external_order_id, l.quantity, l.created_at, o.order_number, o.order_created_at
     FROM channel_order_lines l
     JOIN channel_orders o ON o.platform = l.platform AND o.external_order_id = l.external_order_id
     WHERE l.state = 'unmatched' AND o.state = 'applied' AND l.id <> ?
       AND l.platform = ? AND l.external_item_id IN (?) AND COALESCE(l.external_variant_id, '') = ?
     ORDER BY l.created_at DESC`,
    [line.id, platform, items, extVar]
  )) as any[];
  return rows.map((r) => ({
    lineId: Number(r.id),
    orderNumber: s(r.order_number) || s(r.external_order_id) || null,
    quantity: Math.max(0, Number(r.quantity) || 0),
    date: r.order_created_at || r.created_at || null,
  }));
}

/** Otros productos del Hub vinculados a la misma publicación (vínculo explícito o columnas viejas). */
async function otherLinkedVariants(run: (sql: string, params: any[]) => Promise<any[]>, line: any, variantId: string): Promise<string[]> {
  const platform = String(line.platform) as Platform;
  const item = s(line.external_item_id);
  const extVar = s(line.external_variant_id);
  if (!item || (platform === 'tiendanube' && !extVar)) return [];
  const items = platform === 'mercadolibre' ? mlItemIdCandidates(item) : [item];
  if (!items.length) return [];

  const pubs = await run(
    `SELECT variant_id AS id, external_product_id AS product FROM variant_publications
     WHERE platform = ? AND external_product_id IN (?) AND external_variant_id = ? AND variant_id <> ?`,
    [platform, items, extVar, variantId]
  );
  let legacy: any[];
  if (platform === 'tiendanube') {
    legacy = await run(`SELECT id FROM product_variants WHERE tienda_nube_variant_id = ? AND id <> ?`, [extVar, variantId]);
  } else if (extVar) {
    legacy = await run(`SELECT id FROM product_variants WHERE mercado_libre_variant_id = ? AND id <> ?`, [extVar, variantId]);
  } else {
    legacy = await run(
      `SELECT id FROM product_variants WHERE mercado_libre_item_id IN (?) AND COALESCE(mercado_libre_variant_id, '') = '' AND id <> ?`,
      [items, variantId]
    );
  }
  // Los vínculos que el usuario ya quitó no cuentan.
  const keys = items.map((i) => linkKey(platform, i, extVar));
  const removed = new Set(
    (await run(`SELECT variant_id, target_key FROM stock_sync_exclusions WHERE target_key IN (?)`, [keys])).map(
      (r) => `${r.variant_id}|${r.target_key}`
    )
  );
  const ids = new Set<string>(legacy.map((r) => String(r.id)));
  for (const p of pubs) if (!removed.has(`${p.id}|${linkKey(platform, s(p.product), extVar)}`)) ids.add(String(p.id));
  return Array.from(ids);
}

/** Lo que se le muestra al usuario antes de guardar. No cambia nada. */
export async function previewUnmatchedLine(
  lineId: number,
  variantId: string
): Promise<{ others: PendingLine[]; linkedTo: string[] } | null> {
  const line = await get(`SELECT * FROM channel_order_lines WHERE id = ?`, [lineId]);
  if (!line) return null;
  const [others, linkedIds] = await Promise.all([samePublicationPending(line), otherLinkedVariants(query, line, variantId)]);
  return { others, linkedTo: await Promise.all(linkedIds.map(variantLabel)) };
}

/** Saca el vínculo de esta publicación con estos productos y lo anota como quitado. */
export async function unlinkVariantsInTx(conn: Conn, line: any, variantIds: string[]): Promise<void> {
  const platform = String(line.platform) as Platform;
  const extVar = s(line.external_variant_id);
  const item = s(line.external_item_id);
  const items = platform === 'mercadolibre' ? mlItemIdCandidates(item) : [item];
  await conn.query(
    `DELETE FROM variant_publications WHERE platform = ? AND external_product_id IN (?) AND external_variant_id = ? AND variant_id IN (?)`,
    [platform, items, extVar, variantIds]
  );
  if (platform === 'tiendanube') {
    await conn.query(`UPDATE product_variants SET tienda_nube_variant_id = NULL WHERE id IN (?) AND tienda_nube_variant_id = ?`, [
      variantIds,
      extVar,
    ]);
  } else {
    // Primero el ítem: después de borrar la variación ya no se sabría que apuntaba acá.
    await conn.query(
      `UPDATE product_variants SET mercado_libre_item_id = NULL
       WHERE id IN (?) AND mercado_libre_item_id IN (?) AND COALESCE(mercado_libre_variant_id, '') = ?`,
      [variantIds, items, extVar]
    );
    if (extVar) {
      await conn.query(`UPDATE product_variants SET mercado_libre_variant_id = NULL WHERE id IN (?) AND mercado_libre_variant_id = ?`, [
        variantIds,
        extVar,
      ]);
    }
  }
  // Queda anotado como quitado, por si el vínculo renace desde los datos viejos del producto.
  for (const id of variantIds) {
    for (const i of items) {
      const key = linkKey(platform, i, extVar);
      await conn.query(`INSERT IGNORE INTO stock_sync_exclusions (variant_id, target_key) VALUES (?, ?)`, [id, key]);
      await conn.query(`DELETE FROM stock_sync_targets WHERE variant_id = ? AND target_key = ?`, [id, key]);
    }
  }
}

/**
 * El usuario eligió qué producto era. Descuenta y (opcional) recuerda el vínculo para la próxima.
 *  - alsoLineIds: otras ventas pendientes de la misma publicación que el usuario aceptó resolver igual.
 *  - replaceLink: si la publicación ya estaba vinculada a otro producto, reemplazar ese vínculo.
 */
export async function resolveUnmatchedLine(
  lineId: number,
  variantId: string,
  pack: number,
  remember: boolean,
  opts: { alsoLineIds?: number[]; replaceLink?: boolean } = {}
): Promise<{ ok: boolean; message: string }> {
  const packSize = Math.max(1, Math.floor(Number(pack) || 1));
  const line = await get(`SELECT * FROM channel_order_lines WHERE id = ?`, [lineId]);
  if (!line) return { ok: false, message: 'No encontré esa venta' };
  const label = await variantLabel(variantId);
  const platform = String(line.platform) as Platform;

  // Solo se aceptan ventas que de verdad sean de la misma publicación.
  const wanted = new Set(opts.alsoLineIds ?? []);
  const others = wanted.size ? (await samePublicationPending(line)).filter((o) => wanted.has(o.lineId)).map((o) => o.lineId) : [];

  // Ventas que quedaron en "Para revisar" y resultan ser Full: se identifican, pero no se descuentan.
  const owners = new Map<number, 'hub' | 'full' | 'wait'>();
  if (platform === 'mercadolibre') {
    for (const id of [lineId, ...others]) {
      const l = await get(`SELECT external_order_id FROM channel_order_lines WHERE id = ?`, [id]);
      const raw = await fetchMercadoLibreOrder(String(l?.external_order_id)).catch(() => 'error');
      owners.set(id, raw === 'error' ? 'wait' : raw ? await lookupMlStockOwner(normalizeMercadoLibreOrder(raw)) : 'hub');
    }
  }

  return withTransaction(async (conn) => {
    /** Descuenta una venta, o dice por qué no se pudo. */
    const resolveOne = async (id: number): Promise<{ units: number; taken: number; full?: boolean } | { why: string }> => {
      const ref = await q1(conn, `SELECT external_order_id FROM channel_order_lines WHERE id = ?`, [id]);
      const ord = await q1(conn, `SELECT state, order_number FROM channel_orders WHERE platform = ? AND external_order_id = ? FOR UPDATE`, [
        platform,
        ref?.external_order_id,
      ]);
      const l = await q1(conn, `SELECT * FROM channel_order_lines WHERE id = ? FOR UPDATE`, [id]);
      if (!l || l.state !== 'unmatched') return { why: 'Esta venta ya fue resuelta' };
      if (ord?.state !== 'applied' && ord?.state !== 'full') {
        await conn.query(`UPDATE channel_order_lines SET state = 'cancelled' WHERE id = ?`, [id]);
        return { why: 'La venta fue cancelada: no hay nada que descontar' };
      }
      const units = Math.max(0, Number(l.quantity) || 0) * packSize;
      const owner = owners.get(id) ?? 'hub';
      if (owner === 'wait') return { why: 'No pude consultar en Mercado Libre si esta venta es Full. Probá de nuevo en un momento.' };
      if (owner === 'full') {
        await conn.query(`UPDATE channel_order_lines SET state = 'full', variant_id = ?, pack_size = ?, units = ? WHERE id = ?`, [
          variantId,
          packSize,
          units,
          id,
        ]);
        return { units: 0, taken: 0, full: true };
      }
      const idempotencyKey = `${platform}:${l.external_order_id}:${l.line_key}`;
      const [res] = await applyEntriesInTx(conn, [
        {
          variantId,
          delta: -units,
          type: saleType(platform),
          reference: orderRef({ platform, externalOrderId: String(l.external_order_id), orderNumber: ord?.order_number }),
          source: platform,
          sourceId: String(l.external_order_id),
          idempotencyKey,
          alertIfNegative: `Venta de ${PLATFORM_LABEL[platform]} sin stock suficiente: ${label} (${units} u.).`,
        },
      ]);
      let taken = res?.applied ? res.deducted : units;
      if (res && !res.applied) {
        const mov = await q1(conn, `SELECT quantity_change FROM stock_movements WHERE idempotency_key = ?`, [idempotencyKey]);
        if (mov) taken = Math.max(0, -Number(mov.quantity_change) || 0);
      }
      await conn.query(`UPDATE channel_order_lines SET state = 'applied', variant_id = ?, pack_size = ?, units = ? WHERE id = ?`, [
        variantId,
        packSize,
        taken,
        id,
      ]);
      return { units, taken };
    };

    const first = await resolveOne(lineId);
    if ('why' in first) return { ok: false, message: first.why };
    let { units, taken } = first;
    let sales = first.full ? 0 : 1;
    let fullSales = first.full ? 1 : 0;
    for (const id of others) {
      const r = await resolveOne(id);
      if ('why' in r) continue;
      units += r.units;
      taken += r.taken;
      if (r.full) fullSales++;
      else sales++;
    }

    let note = '';
    if (remember) {
      const item = s(line.external_item_id);
      const extVar = s(line.external_variant_id);
      if (!item || (platform === 'tiendanube' && !extVar)) {
        note = ' No se pudo recordar: la venta no dice de qué publicación es.';
      } else {
        const linked = await otherLinkedVariants((sql, params) => q(conn, sql, params), line, variantId);
        if (linked.length && !opts.replaceLink) {
          note = ' No se recordó, porque la publicación ya está vinculada a otro producto.';
        } else {
          if (linked.length) await unlinkVariantsInTx(conn, line, linked);
          await conn.query(
            `INSERT INTO variant_publications (id, variant_id, platform, external_product_id, external_variant_id, pack_size)
             VALUES (UUID(), ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE pack_size = VALUES(pack_size)`,
            [variantId, platform, item, extVar, packSize]
          );
          // Si antes se había quitado este mismo vínculo, vuelve a valer.
          const items = platform === 'mercadolibre' ? Array.from(new Set([item, ...mlItemIdCandidates(item)])) : [item];
          await conn.query(`DELETE FROM stock_sync_exclusions WHERE variant_id = ? AND target_key IN (?)`, [
            variantId,
            items.map((i) => linkKey(platform, i, extVar)),
          ]);
          // Con el vínculo ya guardado, mandar el stock también a esta publicación.
          await enqueueSyncInTx(conn, [variantId]);
        }
      }
    }

    const inSales = sales > 1 ? ` en ${sales} ventas` : '';
    const faltaron = Math.max(0, units - taken);
    return {
      ok: true,
      message:
        (!sales
          ? `Listo: ${fullSales > 1 ? `son ${fullSales} ventas Full` : 'es una venta Full'} de ${label}, no se descuenta del stock.`
          : faltaron
          ? `Se descontaron ${taken} de ${units} u. de ${label}${inSales}. No había stock para el resto; el stock quedó en 0.`
          : `Listo: se descontaron ${taken} u. de ${label}${inSales}.`) +
        (sales && fullSales ? ` ${fullSales} por Full no se descontaron.` : '') +
        note,
    };
  });
}

/** El usuario decide que esa línea no mueve stock (ej. producto que no se maneja en el Hub). */
export async function dismissUnmatchedLine(lineId: number): Promise<boolean> {
  const r = await execute(`UPDATE channel_order_lines SET state = 'dismissed' WHERE id = ? AND state = 'unmatched'`, [lineId]);
  return Number(r?.affectedRows || 0) > 0;
}
