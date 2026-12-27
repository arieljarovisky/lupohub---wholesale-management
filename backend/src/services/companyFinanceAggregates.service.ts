import axios from 'axios';
import { get, query } from '../database/db';
import { getValidMLToken } from '../controllers/integrations.controller';
import { fetchCarteraSaldoUnificadoMap } from '../controllers/customers.controller';
import {
  calcTnSaleFeeFromPreset,
  fetchListingSaleFeeAmount,
  resolveTnFeePreset,
  type FobPriceListInfo,
} from '../utils/channelMarginUtils';
import {
  fobForItem,
  resolveTnOrderLineProduct,
  skuFromMlItem,
  WHOLESALE_STATUSES,
  type MlProductIndex,
  type TnProductIndex,
} from './companyFinancePnl.service';
import { sumMlProductAds, sumMlSellerShipping, type MlShipmentRef } from './mlCharges.service';
import { saleFeeOfLine } from '../utils/mlChargesMath';
import { cogsWithEstimate, matchPaymentFees, packMultiplier } from '../utils/catalogCostMath';
import { fetchMercadoPagoMovements } from './mercadopagoFinance.service';
import { packFromText } from './mlPeriodProfit.service';

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function orderDateInRange(isoDate: string | undefined, from: string, to: string): boolean {
  if (!isoDate) return false;
  const ymd = isoDate.slice(0, 10);
  return ymd >= from && ymd <= to;
}

function isTnOrderPaid(order: Record<string, unknown>): boolean {
  const rawPaymentStatus = String(order.payment_status ?? '').trim().toLowerCase();
  const paymentDetails = Array.isArray(order.payment_details) ? order.payment_details : [];
  const detailStates = paymentDetails
    .map((d: Record<string, unknown>) => String(d?.status ?? d?.state ?? '').trim().toLowerCase())
    .filter(Boolean);
  const looksRefunded =
    rawPaymentStatus === 'refunded' || detailStates.some((s) => s === 'refunded');
  const looksPartiallyRefunded =
    rawPaymentStatus === 'partially_refunded' || detailStates.some((s) => s === 'partially_refunded');
  const looksVoided =
    rawPaymentStatus === 'voided' ||
    rawPaymentStatus === 'cancelled' ||
    detailStates.some((s) => s.includes('void') || s === 'cancelled' || s === 'canceled');
  if (looksRefunded || looksVoided) return false;
  return (
    rawPaymentStatus === 'paid' ||
    rawPaymentStatus === 'partially_paid' ||
    looksPartiallyRefunded ||
    !!order.paid_at ||
    detailStates.some((s) => s === 'paid' || s === 'approved' || s === 'accredited' || s === 'captured')
  );
}

export type AfipInvoicedSourceBreakdown = {
  total: number;
  net: number;
  count: number;
};

export type AfipInvoicedSummary = {
  total: number;
  net: number;
  iva: number;
  count: number;
  wholesale: AfipInvoicedSourceBreakdown;
  mercadoLibre: AfipInvoicedSourceBreakdown;
  tiendaNube: AfipInvoicedSourceBreakdown;
};

function netToAfipTotals(net: number): { total: number; net: number; iva: number } {
  const n = round2(net);
  const total = round2(n * 1.21);
  return { total, net: n, iva: round2(total - n) };
}

function sourceBreakdown(net: number, count: number): AfipInvoicedSourceBreakdown {
  const { total, net: n } = netToAfipTotals(net);
  return { total, net: n, count };
}

/**
 * Suma todo lo facturado AFIP en el rango:
 * - Mayorista: `invoices` + pedidos (`orders.total` neto de NC).
 * - Mercado Libre / Tienda Nube: `external_invoices` neto de NC externas.
 * Importes con IVA 21% sobre neto (misma fórmula que cartera mayorista).
 */
export async function sumInvoicedInRange(from: string, to: string): Promise<AfipInvoicedSummary> {
  const wholesaleRow = (await get(
    `SELECT
       COALESCE(SUM(GREATEST(0, o.total - COALESCE(cn.cn_total, 0))), 0) AS net,
       COUNT(*) AS cnt
     FROM invoices i
     INNER JOIN orders o ON o.id = i.order_id
     LEFT JOIN (
       SELECT order_id, SUM(amount_credited) AS cn_total
       FROM credit_notes
       GROUP BY order_id
     ) cn ON cn.order_id = o.id
     WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?`,
    [from, to]
  )) as { net: string | number; cnt: number } | undefined;

  const externalRows = (await query(
    `SELECT
       ei.source,
       COALESCE(SUM(GREATEST(0, ei.total - COALESCE(ecn.amount_credited, 0))), 0) AS net,
       COUNT(*) AS cnt
     FROM external_invoices ei
     LEFT JOIN external_credit_notes ecn ON ecn.external_invoice_id = ei.id
     WHERE DATE(ei.created_at) >= ? AND DATE(ei.created_at) <= ?
     GROUP BY ei.source`,
    [from, to]
  )) as Array<{ source: string; net: string | number; cnt: number }>;

  const wholesaleNet = Number(wholesaleRow?.net ?? 0);
  const wholesaleCount = Number(wholesaleRow?.cnt ?? 0);
  const mlRow = externalRows.find((r) => String(r.source || '').toUpperCase() === 'MERCADOLIBRE');
  const tnRow = externalRows.find((r) => String(r.source || '').toUpperCase() === 'TIENDANUBE');
  const mlNet = Number(mlRow?.net ?? 0);
  const tnNet = Number(tnRow?.net ?? 0);
  const mlCount = Number(mlRow?.cnt ?? 0);
  const tnCount = Number(tnRow?.cnt ?? 0);

  const totalNet = round2(wholesaleNet + mlNet + tnNet);
  const { total, net, iva } = netToAfipTotals(totalNet);

  return {
    total,
    net,
    iva,
    count: wholesaleCount + mlCount + tnCount,
    wholesale: sourceBreakdown(wholesaleNet, wholesaleCount),
    mercadoLibre: sourceBreakdown(mlNet, mlCount),
    tiendaNube: sourceBreakdown(tnNet, tnCount),
  };
}

const SQL_PAYMENT_EXCLUDE_COMMISSION_IMPORT = `(
  (
    COALESCE(p.notes, '') NOT LIKE '%comisión vendedor%'
    AND COALESCE(p.notes, '') NOT LIKE '%comision vendedor%'
  )
  OR EXISTS (SELECT 1 FROM payment_invoices pi_comm WHERE pi_comm.payment_id = p.id)
  OR EXISTS (SELECT 1 FROM payment_orders po_comm WHERE po_comm.payment_id = p.id)
  OR (p.invoice_id IS NOT NULL AND TRIM(COALESCE(p.invoice_id, '')) <> '')
  OR (p.order_id IS NOT NULL AND TRIM(COALESCE(p.order_id, '')) <> '')
)`;

export async function sumReceiptsInRange(from: string, to: string): Promise<{ total: number; count: number }> {
  const row = (await get(
    `SELECT COALESCE(SUM(p.amount), 0) AS total, COUNT(*) AS cnt
     FROM payments p
     WHERE p.date >= ? AND p.date <= ?
       AND ${SQL_PAYMENT_EXCLUDE_COMMISSION_IMPORT}`,
    [from, to]
  )) as { total: string | number; cnt: number } | undefined;
  return { total: round2(Number(row?.total ?? 0)), count: Number(row?.cnt ?? 0) };
}

export async function sumDespachosCostInRange(from: string, to: string): Promise<{ total: number; count: number }> {
  const rows = (await query(
    `SELECT d.id, d.valor_cif, d.valor_fob
     FROM despachos d
     WHERE d.fecha_despacho >= ? AND d.fecha_despacho <= ?`,
    [from, to]
  )) as Array<{ id: string; valor_cif: string | number | null; valor_fob: string | number | null }>;

  let total = 0;
  for (const d of rows) {
    const cif = Number(d.valor_cif);
    const fob = Number(d.valor_fob);
    if (Number.isFinite(cif) && cif > 0) {
      total += cif;
      continue;
    }
    if (Number.isFinite(fob) && fob > 0) {
      total += fob;
      continue;
    }
    const itemsRow = (await get(
      `SELECT COALESCE(SUM(cantidad * COALESCE(costo_unitario, 0)), 0) AS sub
       FROM despacho_items WHERE despacho_id = ?`,
      [d.id]
    )) as { sub: string | number } | undefined;
    total += Number(itemsRow?.sub ?? 0);
  }
  return { total: round2(total), count: rows.length };
}

async function fetchTnOrdersInRange(from: string, to: string): Promise<Record<string, unknown>[]> {
  const integration = await get(
    `SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`
  );
  if (!integration?.access_token) return [];
  const storeId = integration.store_id || integration.user_id;
  if (!storeId) return [];

  const minIso = `${from}T00:00:00-03:00`;
  const maxIso = `${to}T23:59:59-03:00`;
  const perPage = 200;
  let page = 1;
  const rawOrders: Record<string, unknown>[] = [];

  while (page <= 400) {
    const response = await axios.get(`https://api.tiendanube.com/v1/${storeId}/orders`, {
      headers: {
        Authentication: `bearer ${integration.access_token}`,
        'User-Agent': TN_USER_AGENT,
      },
      params: { page, per_page: perPage, created_at_min: minIso, created_at_max: maxIso },
      validateStatus: () => true,
    });
    if (response.status !== 200) break;
    const batch = Array.isArray(response.data) ? response.data : [];
    if (batch.length === 0) break;
    rawOrders.push(...batch);
    if (batch.length < perPage) break;
    page += 1;
  }
  return rawOrders;
}

export type ChannelSalesAgg = {
  sales: number;
  fees: number;
  orderCount: number;
  connected: boolean;
  note?: string;
  cogs: number;
  units: number;
  unitsWithFob: number;
  /** Desglose de `fees`. */
  saleFees?: number;
  shippingFees?: number;
  adsFees?: number;
};

export async function aggregateTiendaNubeInRange(
  from: string,
  to: string,
  fobInfo?: FobPriceListInfo,
  tnIndex?: TnProductIndex
): Promise<ChannelSalesAgg> {
  const empty = (connected: boolean, note?: string): ChannelSalesAgg => ({
    sales: 0,
    fees: 0,
    orderCount: 0,
    connected,
    note,
    cogs: 0,
    units: 0,
    unitsWithFob: 0,
  });

  const orders = await fetchTnOrdersInRange(from, to);
  if (orders.length === 0) {
    const integration = await get(`SELECT id FROM integrations WHERE platform = 'tiendanube' LIMIT 1`);
    return empty(!!integration);
  }

  const preset = resolveTnFeePreset();
  let sales = 0;
  let presetFees = 0;
  let shippingFees = 0;
  let linesTotal = 0;
  let linesWithFob = 0;
  const paidOrders: Array<{ total: number; createdAt: string }> = [];
  let orderCount = 0;
  let cogs = 0;
  let units = 0;
  let unitsWithFob = 0;

  for (const order of orders) {
    if (!isTnOrderPaid(order)) continue;
    const created = String(order.created_at ?? order.paid_at ?? '');
    if (!orderDateInRange(created, from, to)) continue;
    const total = Math.max(0, Number(order.total) || 0);
    if (total <= 0) continue;
    sales += total;
    presetFees += calcTnSaleFeeFromPreset(total, preset).total;
    paidOrders.push({ total, createdAt: created });
    // Lo que cuesta el envío a la tienda; si no viene, lo que pagó el cliente (se va al correo).
    shippingFees += Number(order.shipping_cost_owner) || Number(order.shipping_cost_customer) || 0;
    orderCount += 1;

    const lines = Array.isArray(order.products) ? order.products : [];
    for (const p of lines as Array<Record<string, unknown>>) {
      const qty = Math.max(0, Number(p?.quantity ?? p?.qty ?? 0) || 0);
      if (qty <= 0) continue;
      units += qty;
      if (!fobInfo) continue;
      const lineTotal = (Number(p?.price) || 0) * qty;
      linesTotal += lineTotal;
      const linked = resolveTnOrderLineProduct(tnIndex, p);
      const orderSku = String(p?.sku ?? p?.variant_sku ?? '').trim();
      const fob = fobForItem(
        fobInfo,
        linked?.productId ?? null,
        linked?.productSku || orderSku,
        linked?.variantSku || orderSku
      );
      if (fob == null) continue;
      unitsWithFob += qty;
      linesWithFob += lineTotal;
      cogs += fob * packMultiplier(packFromText(String(p?.name ?? '')), orderSku || linked?.productSku) * qty;
    }
  }

  let saleFees = presetFees;
  let note = `Comisiones estimadas (${preset.label})`;
  try {
    const mp = await fetchMercadoPagoMovements(from, to);
    const real = matchPaymentFees(paidOrders, mp.movements.filter((m) => m.movementType === 'cobro'));
    if (real) {
      saleFees = real.fees;
      note = `Comisiones reales de Mercado Pago en ${real.matched} de ${paidOrders.length} órdenes`;
      if (real.estimated > 0) note += '; el resto, con la tasa promedio';
    }
  } catch (error: unknown) {
    console.warn('[aggregateTiendaNubeInRange] Mercado Pago:', error instanceof Error ? error.message : error);
  }

  return {
    sales: round2(sales),
    fees: round2(saleFees + shippingFees),
    saleFees: round2(saleFees),
    shippingFees: round2(shippingFees),
    orderCount,
    connected: true,
    note,
    cogs: round2(cogsWithEstimate(cogs, linesWithFob, linesTotal)),
    units: Math.round(units),
    unitsWithFob: Math.round(unitsWithFob),
  };
}

async function multigetMlItems(
  accessToken: string,
  itemIds: string[]
): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  const unique = [...new Set(itemIds.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 20) {
    const chunk = unique.slice(i, i + 20);
    try {
      const res = await axios.get('https://api.mercadolibre.com/items', {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: { ids: chunk.join(',') },
        validateStatus: () => true,
      });
      if (res.status !== 200 || !Array.isArray(res.data)) continue;
      for (const entry of res.data) {
        const body = (entry as { body?: Record<string, unknown> })?.body;
        const id = String(body?.id ?? '');
        if (id && body) map.set(id, body);
      }
    } catch {
      /* omitir lote */
    }
  }
  return map;
}

export async function aggregateMercadoLibreInRange(
  from: string,
  to: string,
  fobInfo?: FobPriceListInfo,
  mlIndex?: MlProductIndex
): Promise<ChannelSalesAgg> {
  const mlToken = await getValidMLToken();
  if (!mlToken?.access_token || !mlToken?.user_id) {
    return {
      sales: 0,
      fees: 0,
      orderCount: 0,
      connected: false,
      cogs: 0,
      units: 0,
      unitsWithFob: 0,
    };
  }

  const feeCache = new Map<string, number>();
  const itemIds: string[] = [];
  type Line = { itemId: string; unitPrice: number; qty: number; saleFee: number | null; sku: string; title: string };
  const lines: Line[] = [];
  const shipments: MlShipmentRef[] = [];

  let offset = 0;
  const limit = 50;
  let orderCount = 0;

  while (offset < 5000) {
    const searchRes = await axios.get('https://api.mercadolibre.com/orders/search', {
      headers: { Authorization: `Bearer ${mlToken.access_token}` },
      params: {
        seller: mlToken.user_id,
        'order.status': 'paid',
        'order.date_created.from': `${from}T00:00:00.000-03:00`,
        'order.date_created.to': `${to}T23:59:59.999-03:00`,
        offset,
        limit,
        sort: 'date_desc',
      },
      validateStatus: () => true,
    });
    if (searchRes.status !== 200) break;
    const results = Array.isArray(searchRes.data?.results) ? searchRes.data.results : [];
    if (results.length === 0) break;

    for (const order of results) {
      const created = String(order?.date_created ?? order?.date_closed ?? '');
      if (!orderDateInRange(created, from, to)) continue;
      orderCount += 1;
      const shipmentId = String(order?.shipping?.id ?? '').trim();
      if (shipmentId) shipments.push({ id: shipmentId, date: created.slice(0, 10) });
      const items = Array.isArray(order?.order_items) ? order.order_items : [];
      for (const oi of items) {
        const itemId = String(oi?.item?.id ?? '');
        const qty = Math.max(0, Number(oi?.quantity) || 0);
        const unitPrice = Math.max(0, Number(oi?.unit_price) || 0);
        if (!itemId || qty <= 0 || unitPrice <= 0) continue;
        itemIds.push(itemId);
        lines.push({ itemId, unitPrice, qty, saleFee: saleFeeOfLine(oi), sku: String(oi?.item?.seller_sku ?? '').trim(), title: String(oi?.item?.title ?? '') });
      }
    }

    if (results.length < limit) break;
    offset += limit;
  }

  const [itemsMap, shipping, ads] = await Promise.all([
    multigetMlItems(mlToken.access_token, itemIds),
    sumMlSellerShipping(mlToken.access_token, shipments),
    sumMlProductAds(mlToken.access_token, from, to),
  ]);
  let sales = 0;
  let saleFees = 0;
  let salesWithFob = 0;
  let cogs = 0;
  let units = 0;
  let unitsWithFob = 0;

  for (const line of lines) {
    const subtotal = line.unitPrice * line.qty;
    sales += subtotal;
    units += line.qty;
    const item = itemsMap.get(line.itemId);
    if (line.saleFee != null) {
      saleFees += line.saleFee;
    } else if (item) {
      const listingFee = await fetchListingSaleFeeAmount(
        mlToken.access_token,
        item,
        line.unitPrice,
        feeCache
      );
      saleFees += listingFee * line.qty;
    }

    if (fobInfo) {
      const linked = mlIndex?.get(String(line.itemId).trim().toUpperCase());
      const sku = line.sku || linked?.sku || skuFromMlItem(item);
      // Primero el SKU vendido: una publicación puede juntar artículos distintos.
      const fob = fobForItem(fobInfo, null, sku, sku) ?? fobForItem(fobInfo, linked?.productId, linked?.sku, sku);
      if (fob != null) {
        unitsWithFob += line.qty;
        salesWithFob += subtotal;
        cogs += fob * packMultiplier(packFromText(line.title), sku) * line.qty;
      }
    }
  }

  const notes = ['Cargos reales de Mercado Libre, sin retenciones ni percepciones'];
  if (shipping.estimated > 0) notes.push(`${shipping.estimated} envíos estimados por promedio`);
  if (ads == null) notes.push('no se pudo leer la publicidad');

  return {
    sales: round2(sales),
    fees: round2(saleFees + shipping.total + (ads ?? 0)),
    saleFees: round2(saleFees),
    shippingFees: shipping.total,
    adsFees: ads ?? 0,
    orderCount,
    connected: true,
    note: notes.join(' · '),
    cogs: round2(cogsWithEstimate(cogs, salesWithFob, sales)),
    units: Math.round(units),
    unitsWithFob: Math.round(unitsWithFob),
  };
}

export type WholesaleOrdersInvoiceBreakdown = {
  invoicedCount: number;
  invoicedNet: number;
  uninvoicedCount: number;
  uninvoicedNet: number;
  totalCount: number;
  totalNet: number;
};

export type PeriodWholesaleOrderRow = {
  orderId: string;
  orderDate: string;
  customerName: string;
  orderStatus: string;
  paymentStatus: string;
  net: number;
  netWithIva: number;
  invoiced: boolean;
  invoiceLabel: string | null;
};

const WHOLESALE_STATUS_PLACEHOLDERS = WHOLESALE_STATUSES.map(() => '?').join(',');

function wholesalePeriodParams(from: string, to: string): unknown[] {
  return [from, to, ...WHOLESALE_STATUSES];
}

/**
 * Pedidos mayoristas del período (fecha del pedido), desglosados por factura AFIP.
 * Misma base que ventas mayoristas en el P&L: estados confirmados+, no archivados, neto de NC.
 */
export async function sumWholesaleOrdersInvoiceBreakdown(
  from: string,
  to: string
): Promise<WholesaleOrdersInvoiceBreakdown> {
  const row = (await get(
    `SELECT
       COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN 1 ELSE 0 END), 0) AS invoicedCount,
       COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN GREATEST(0, o.total - COALESCE(cn.cn_total, 0)) ELSE 0 END), 0) AS invoicedNet,
       COALESCE(SUM(CASE WHEN i.id IS NULL THEN 1 ELSE 0 END), 0) AS uninvoicedCount,
       COALESCE(SUM(CASE WHEN i.id IS NULL THEN GREATEST(0, o.total - COALESCE(cn.cn_total, 0)) ELSE 0 END), 0) AS uninvoicedNet,
       COUNT(*) AS totalCount,
       COALESCE(SUM(GREATEST(0, o.total - COALESCE(cn.cn_total, 0))), 0) AS totalNet
     FROM orders o
     LEFT JOIN (
       SELECT order_id, SUM(amount_credited) AS cn_total
       FROM credit_notes
       GROUP BY order_id
     ) cn ON cn.order_id = o.id
     LEFT JOIN invoices i ON i.order_id = o.id
     WHERE o.date >= ? AND o.date <= ?
       AND o.status IN (${WHOLESALE_STATUS_PLACEHOLDERS})
       AND (o.archived IS NULL OR o.archived = 0)`,
    wholesalePeriodParams(from, to)
  )) as {
    invoicedCount: number;
    invoicedNet: string | number;
    uninvoicedCount: number;
    uninvoicedNet: string | number;
    totalCount: number;
    totalNet: string | number;
  } | undefined;

  return {
    invoicedCount: Number(row?.invoicedCount ?? 0),
    invoicedNet: round2(Number(row?.invoicedNet ?? 0)),
    uninvoicedCount: Number(row?.uninvoicedCount ?? 0),
    uninvoicedNet: round2(Number(row?.uninvoicedNet ?? 0)),
    totalCount: Number(row?.totalCount ?? 0),
    totalNet: round2(Number(row?.totalNet ?? 0)),
  };
}

export async function listWholesaleOrdersInPeriod(
  from: string,
  to: string,
  limit = 500
): Promise<PeriodWholesaleOrderRow[]> {
  const rows = (await query(
    `SELECT
       o.id AS orderId,
       DATE_FORMAT(o.date, '%Y-%m-%d') AS orderDate,
       COALESCE(c.business_name, c.name, '') AS customerName,
       o.status AS orderStatus,
       COALESCE(o.payment_status, 'pendiente') AS paymentStatus,
       GREATEST(0, o.total - COALESCE(cn.cn_total, 0)) AS net,
       ROUND(GREATEST(0, o.total - COALESCE(cn.cn_total, 0)) * 1.21, 2) AS netWithIva,
       CASE WHEN i.id IS NOT NULL THEN 1 ELSE 0 END AS invoiced,
       CASE
         WHEN i.id IS NOT NULL THEN CONCAT(i.punto_venta, '-', LPAD(i.cbte_tipo, 2, '0'), '-', i.cbte_desde)
         ELSE NULL
       END AS invoiceLabel
     FROM orders o
     INNER JOIN customers c ON c.id = o.customer_id
     LEFT JOIN (
       SELECT order_id, SUM(amount_credited) AS cn_total
       FROM credit_notes
       GROUP BY order_id
     ) cn ON cn.order_id = o.id
     LEFT JOIN invoices i ON i.order_id = o.id
     WHERE o.date >= ? AND o.date <= ?
       AND o.status IN (${WHOLESALE_STATUS_PLACEHOLDERS})
       AND (o.archived IS NULL OR o.archived = 0)
     ORDER BY o.date DESC, o.id DESC
     LIMIT ?`,
    [...wholesalePeriodParams(from, to), Math.min(500, Math.max(1, limit))]
  )) as Array<{
    orderId: string;
    orderDate: string;
    customerName: string;
    orderStatus: string;
    paymentStatus: string;
    net: string | number;
    netWithIva: string | number;
    invoiced: number;
    invoiceLabel: string | null;
  }>;

  return rows.map((r) => ({
    orderId: r.orderId,
    orderDate: r.orderDate,
    customerName: r.customerName,
    orderStatus: r.orderStatus,
    paymentStatus: r.paymentStatus,
    net: round2(Number(r.net)),
    netWithIva: round2(Number(r.netWithIva)),
    invoiced: Number(r.invoiced) === 1,
    invoiceLabel: r.invoiceLabel,
  }));
}

export type CustomerDebtRow = {
  customerId: string;
  customerName: string;
  lastReceiptDate: string | null;
  balance: number;
};

/**
 * Lo que debe cada cliente según sus comprobantes (facturas − NC − recibos, estén o no asociados).
 * Es el mismo saldo que muestra Clientes.
 */
export async function listCustomerDebts(user: { id: string; role: string }): Promise<{
  items: CustomerDebtRow[];
  totalDebt: number;
  creditCount: number;
  totalCredit: number;
}> {
  const [balances, customers] = await Promise.all([
    fetchCarteraSaldoUnificadoMap('', user),
    query(
      `SELECT c.id, COALESCE(NULLIF(TRIM(c.business_name), ''), c.name, '') AS name,
              DATE_FORMAT(MAX(p.date), '%Y-%m-%d') AS lastReceiptDate
       FROM customers c
       LEFT JOIN payments p ON p.customer_id = c.id AND ${SQL_PAYMENT_EXCLUDE_COMMISSION_IMPORT}
       GROUP BY c.id, c.business_name, c.name`
    ) as Promise<Array<{ id: string; name: string; lastReceiptDate: string | null }>>,
  ]);

  const items: CustomerDebtRow[] = [];
  let creditCount = 0;
  let totalCredit = 0;
  for (const c of customers) {
    const balance = round2(balances.get(c.id) ?? 0);
    if (balance >= 1) {
      items.push({ customerId: c.id, customerName: c.name, lastReceiptDate: c.lastReceiptDate, balance });
    } else if (balance <= -1) {
      creditCount += 1;
      totalCredit += -balance;
    }
  }
  items.sort((a, b) => b.balance - a.balance);
  return {
    items,
    totalDebt: round2(items.reduce((s, r) => s + r.balance, 0)),
    creditCount,
    totalCredit: round2(totalCredit),
  };
}

export type PendingInvoiceRow = {
  orderId: string;
  orderDate: string;
  customerName: string;
  invoiceLabel: string;
  amountWithIva: number;
  orderStatus: string;
};

export async function listPendingInvoices(limit = 200): Promise<{
  items: PendingInvoiceRow[];
  totalPending: number;
}> {
  const rows = (await query(
    `SELECT
       o.id AS orderId,
       DATE_FORMAT(o.date, '%Y-%m-%d') AS orderDate,
       COALESCE(c.business_name, c.name, '') AS customerName,
       i.punto_venta AS puntoVenta,
       i.cbte_tipo AS cbteTipo,
       i.cbte_desde AS cbteDesde,
       o.status AS orderStatus,
       ROUND(GREATEST(0, o.total - COALESCE(cn.cn_total, 0)) * 1.21, 2) AS amountWithIva
     FROM orders o
     INNER JOIN customers c ON c.id = o.customer_id
     INNER JOIN invoices i ON i.order_id = o.id
     LEFT JOIN (
       SELECT order_id, SUM(amount_credited) AS cn_total
       FROM credit_notes
       GROUP BY order_id
     ) cn ON cn.order_id = o.id
     WHERE o.payment_status = 'pendiente'
       AND o.status NOT IN ('Cancelado', 'Borrador')
       AND (o.archived = 0 OR o.archived IS NULL)
     ORDER BY o.date ASC
     LIMIT ?`,
    [Math.min(500, Math.max(1, limit))]
  )) as Array<{
    orderId: string;
    orderDate: string;
    customerName: string;
    puntoVenta: number;
    cbteTipo: number;
    cbteDesde: number;
    orderStatus: string;
    amountWithIva: string | number;
  }>;

  const items: PendingInvoiceRow[] = rows.map((r) => ({
    orderId: r.orderId,
    orderDate: r.orderDate,
    customerName: r.customerName,
    invoiceLabel: `${r.puntoVenta}-${String(r.cbteTipo).padStart(2, '0')}-${r.cbteDesde}`,
    amountWithIva: round2(Number(r.amountWithIva)),
    orderStatus: r.orderStatus,
  }));

  const totalPending = round2(items.reduce((acc, r) => acc + r.amountWithIva, 0));
  return { items, totalPending };
}
