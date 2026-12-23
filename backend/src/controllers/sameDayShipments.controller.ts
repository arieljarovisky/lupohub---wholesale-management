import { Request, Response } from 'express';
import axios from 'axios';
import { PDFDocument } from 'pdf-lib';
import { get } from '../database/db';
import { getValidMLToken, mapTiendaNubeOrder } from './integrations.controller';
import { appendUrbanCityLabels, getUrbanCityShipments, getUrbanCityExchangeRows, getUrbanCitySaleRows } from './urbancityExchange.controller';
import { getTnLabelPrints, requestUserName, setTnLabelPrinted } from '../services/tnLabelPrints.service';
import { buildTnItems, isLate, mlBelongsToToday, mlLabelState, mlLogisticType, mlShipState, parseUcExternalId, sortSameDay, tnIsSameDay, type SameDayItem } from '../services/sameDayShipments.logic';

const ML_API = 'https://api.mercadolibre.com';
const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const ML_DAYS = 7;
const TN_DAYS = 30;
const ML_CONCURRENCY = 8;
const ML_LABELS_PER_REQUEST = 20;
const MAX_LABELS = 60;

type ChannelResult = { ok: boolean; error?: string; warning?: string; note?: string; items: SameDayItem[] };

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600_000).toISOString();

async function runPool<T>(list: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) await fn(list[next++]);
    })
  );
}

/** Envíos que ya no van a volver a la lista (no Flex, cancelados o despachados otro día): no se vuelven a consultar. */
const mlDoneShipments = new Set<string>();

async function loadMercadoLibre(now: Date): Promise<ChannelResult> {
  const token = await getValidMLToken();
  if (!token) return { ok: false, error: 'Mercado Libre no está conectado.', items: [] };
  const headers = { Authorization: `Bearer ${token.access_token}` };

  const orders: any[] = [];
  let truncated = false;
  for (let offset = 0; ; offset += 50) {
    const r = await axios.get(`${ML_API}/orders/search`, {
      headers,
      timeout: 15000,
      params: { seller: token.user_id, 'order.status': 'paid', 'order.date_created.from': daysAgo(ML_DAYS), sort: 'date_desc', limit: 50, offset },
    });
    const batch = r.data?.results || [];
    orders.push(...batch);
    if (batch.length < 50) break;
    if (offset >= 2000) { truncated = true; break; }
  }

  let failed = 0;
  const byShipment = new Map<string, any[]>();
  const candidates = orders.filter((o) => {
    const tags: string[] = o.tags || [];
    // Los entregados solo interesan si pueden haber salido hoy.
    if (tags.includes('delivered') && new Date(o.date_created).getTime() < now.getTime() - 3 * 24 * 3600_000) return false;
    return !tags.includes('no_shipping');
  });
  const seen = new Set<string>();
  await runPool(candidates, ML_CONCURRENCY, async (o) => {
    if (seen.has(String(o.id))) return;
    seen.add(String(o.id));
    let shipmentId = o.shipping?.id;
    if (!shipmentId) {
      try {
        shipmentId = (await axios.get(`${ML_API}/orders/${o.id}`, { headers, timeout: 15000 })).data?.shipping?.id;
      } catch {
        failed += 1;
      }
    }
    if (!shipmentId) return;
    const key = String(shipmentId);
    byShipment.set(key, [...(byShipment.get(key) || []), o]);
  });

  if (mlDoneShipments.size > 20000) mlDoneShipments.clear();
  const items: SameDayItem[] = [];
  await runPool([...byShipment.keys()].filter((id) => !mlDoneShipments.has(id)), ML_CONCURRENCY, async (id) => {
    let shipment: any;
    try {
      shipment = (await axios.get(`${ML_API}/shipments/${id}`, { headers: { ...headers, 'x-format-new': 'true' }, timeout: 15000 })).data;
    } catch {
      failed += 1;
      return;
    }
    const group = byShipment.get(id)!;
    const createdAt = group.map((o) => String(o.date_created)).sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
    const shipState = mlShipState(shipment);
    if (!shipState || !mlBelongsToToday(shipment, createdAt, now)) {
      // Sin tipo de logística todavía puede resultar Flex: ese no se descarta.
      if (mlLogisticType(shipment)) mlDoneShipments.add(id);
      return;
    }
    // Si ya salió, la etiqueta se imprimió.
    const labelState = mlLabelState(shipment) ?? 'printed';
    items.push({
      channel: 'ML',
      service: 'Flex',
      id,
      number: String(group[0].pack_id || group[0].id),
      customer: String(shipment.destination?.receiver_name || shipment.receiver_address?.receiver_name || group[0].buyer?.nickname || 'Sin nombre'),
      createdAt,
      units: group.reduce((n, o) => n + (o.order_items || []).reduce((s: number, i: any) => s + (Number(i.quantity) || 0), 0), 0),
      late: shipState === 'pending' && isLate(createdAt, now),
      shipState,
      labelState,
      labelDetail: labelState === 'unconfirmed' ? [shipment.status, shipment.substatus].filter(Boolean).join(' / ') : null,
    });
  });

  const warning = [
    failed ? `No se pudieron consultar ${failed} envío(s): puede faltar alguno.` : '',
    truncated ? 'Hay demasiadas ventas en el período: puede faltar alguna de las más viejas.' : '',
  ].filter(Boolean).join(' ');
  return { ok: true, warning: warning || undefined, items: sortSameDay(items) };
}

async function loadTiendaNube(now: Date): Promise<ChannelResult> {
  const integration = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
  const storeId = integration?.store_id || integration?.user_id;
  if (!integration?.access_token || !storeId) return { ok: false, error: 'Tienda Nube no está conectada.', items: [] };

  const byId = new Map<string, any>();
  for (let page = 1; ; page += 1) {
    const r = await axios.get(`https://api.tiendanube.com/v1/${storeId}/orders`, {
      headers: { Authentication: `bearer ${integration.access_token}`, 'User-Agent': TN_USER_AGENT },
      params: { page, per_page: 100, status: 'open', created_at_min: daysAgo(TN_DAYS) },
      timeout: 20000,
      // Tienda Nube responde 404 cuando no hay órdenes o se pasa de la última página.
      validateStatus: (s) => (s >= 200 && s < 300) || s === 404,
    });
    const batch = r.status === 404 || !Array.isArray(r.data) ? [] : r.data;
    for (const o of batch) byId.set(String(o.id), mapTiendaNubeOrder(o));
    if (batch.length < 100) break;
  }

  const orders = [...byId.values()];
  let warning: string | undefined;
  let ucShipments: any[] | null = [];
  if (process.env.URBANCITY_API_KEY) {
    try {
      ucShipments = await getUrbanCityShipments();
    } catch (e: any) {
      console.error('[envíos del día] UrbanCity:', e?.message || e);
      ucShipments = null;
      warning = 'No se pudo consultar UrbanCity: faltan pedidos y cambios que ya tienen etiqueta.';
    }
  }
  const refs = (ucShipments || []).map((s) => ({ code: String(s.tracking_code), ref: parseUcExternalId(s.external_id) }));
  const exchangeCodes = refs.filter((x) => x.ref?.exchange).map((x) => x.code);
  const orderIds = Array.from(new Set([
    ...orders.filter(tnIsSameDay).map((o) => String(o.id)),
    ...refs.filter((x) => x.ref && !x.ref.exchange).map((x) => x.ref!.orderId),
  ]));
  const [prints, sales, exchanges] = await Promise.all([
    getTnLabelPrints([...orderIds, ...exchangeCodes]),
    getUrbanCitySaleRows(orderIds),
    getUrbanCityExchangeRows(exchangeCodes),
  ]);
  const { items, unlinked } = buildTnItems({ orders, ucShipments, sales, exchanges, prints, now });
  const note = unlinked ? `Además hay ${unlinked} envío(s) pendiente(s) en UrbanCity que no se crearon desde LupoHub y no están en la lista.` : undefined;
  return { ok: true, warning, note, items };
}

const guarded = async (name: string, load: Promise<ChannelResult>): Promise<ChannelResult> => {
  try {
    return await load;
  } catch (e: any) {
    console.error(`[envíos del día] ${name}:`, e?.response?.data || e?.message || e);
    return { ok: false, error: `No se pudo consultar ${name}.`, items: [] };
  }
};

export const getSameDayShipments = async (_req: Request, res: Response) => {
  const now = new Date();
  const [mercadoLibre, tiendaNube] = await Promise.all([
    guarded('Mercado Libre', loadMercadoLibre(now)),
    guarded('Tienda Nube', loadTiendaNube(now)),
  ]);
  return res.json({ mercadoLibre, tiendaNube, urbanCityConfigured: !!process.env.URBANCITY_API_KEY, maxLabels: MAX_LABELS, mlDays: ML_DAYS, tnDays: TN_DAYS });
};

/** Corrección manual: la impresión de Tienda Nube no se puede detectar fuera de LupoHub. */
export const setTiendaNubeLabelPrinted = async (req: Request, res: Response) => {
  const orderId = String(req.params.orderId || '').trim();
  const printed = (req.body as any)?.printed;
  // Ventas: id de la orden. Cambios: código de UrbanCity.
  const isExchange = /^UC-[A-Z0-9-]+$/i.test(orderId);
  if ((!isExchange && !/^\d+$/.test(orderId)) || typeof printed !== 'boolean') return res.status(400).json({ message: 'Datos inválidos' });
  try {
    if (isExchange) {
      await setTnLabelPrinted(orderId.toUpperCase(), orderId.toUpperCase(), printed, requestUserName(req));
      return res.json({ ok: true });
    }
    const sale = (await getUrbanCitySaleRows([orderId])).get(orderId);
    const code = sale?.tracking_code && sale.status !== 'cancelled' ? String(sale.tracking_code) : null;
    await setTnLabelPrinted(orderId, code, printed, requestUserName(req));
    return res.json({ ok: true });
  } catch (e: any) {
    console.error('setTiendaNubeLabelPrinted:', e);
    return res.status(500).json({ message: 'No se pudo guardar el estado de la etiqueta.' });
  }
};

/**
 * Un solo PDF con etiquetas de los dos canales. Lo que falla no frena al resto:
 * se devuelve qué se pudo imprimir y qué no.
 */
export const printSameDayLabels = async (req: Request, res: Response) => {
  const list = (v: any): string[] => Array.from(new Set<string>((Array.isArray(v) ? v : []).map((x: any) => String(x).trim()).filter(Boolean)));
  const shipmentIds = list((req.body as any)?.shipmentIds).filter((v) => /^\d+$/.test(v));
  const codes = list((req.body as any)?.codes).map((c) => c.toUpperCase());
  const requested = shipmentIds.length + codes.length;
  if (!requested) return res.status(400).json({ message: 'No hay etiquetas para imprimir.' });
  if (requested > MAX_LABELS) return res.status(400).json({ message: `Se pueden imprimir hasta ${MAX_LABELS} etiquetas por vez.` });
  try {
    const out = await PDFDocument.create();
    const errors: string[] = [];
    const printedShipmentIds: string[] = [];

    const token = shipmentIds.length ? await getValidMLToken() : null;
    if (shipmentIds.length && !token) errors.push('Mercado Libre no está conectado.');
    for (let i = 0; token && i < shipmentIds.length; i += ML_LABELS_PER_REQUEST) {
      const chunk = shipmentIds.slice(i, i + ML_LABELS_PER_REQUEST);
      try {
        const r = await axios.get(`${ML_API}/shipment_labels`, {
          headers: { Authorization: `Bearer ${token.access_token}` },
          params: { shipment_ids: chunk.join(','), response_type: 'pdf' },
          responseType: 'arraybuffer',
          timeout: 30000,
        });
        const src = await PDFDocument.load(Buffer.from(r.data));
        (await out.copyPages(src, src.getPageIndices())).forEach((p: any) => out.addPage(p));
        printedShipmentIds.push(...chunk);
      } catch (e: any) {
        console.error('printSameDayLabels ML:', e?.response?.status, e?.message || e);
        errors.push(`Mercado Libre no entregó ${chunk.length} etiqueta(s). Actualizá la lista: puede que alguna ya haya salido o se haya cancelado.`);
      }
    }

    if (codes.length) {
      if (!process.env.URBANCITY_API_KEY) errors.push('UrbanCity no está conectado.');
      else errors.push(...(await appendUrbanCityLabels(out, codes, requestUserName(req))).errors.map((e) => `UrbanCity ${e}`));
    }

    if (!out.getPageCount()) return res.status(502).json({ message: errors.join('\n') || 'No se pudo generar ninguna etiqueta.' });
    return res.json({ pdfBase64: Buffer.from(await out.save()).toString('base64'), printedShipmentIds, errors });
  } catch (e: any) {
    console.error('printSameDayLabels:', e?.message || e);
    return res.status(502).json({ message: 'No se pudieron generar las etiquetas.' });
  }
};
