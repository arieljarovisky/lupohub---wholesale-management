import { Request, Response } from 'express';
import axios from 'axios';
import { PDFDocument } from 'pdf-lib';
import { execute, get, query } from '../database/db';
import { recordUrbanCityLabelsPrinted, requestUserName } from '../services/tnLabelPrints.service';
import { pushTrackingToTiendaNubeOrderInBackground } from '../services/tiendanubeOrderTracking.service';

/**
 * Cambios por moto con UrbanCity (https://urbancity.app/api-reference/introduccion)
 * generados desde una venta de Tienda Nube. Requiere la variable URBANCITY_API_KEY.
 */
const UC_BASE = (process.env.URBANCITY_BASE_URL || 'https://urbancity.app/api/v1').replace(/\/$/, '');
const ucKey = () => process.env.URBANCITY_API_KEY || '';

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pendiente',
  in_transit: 'En camino',
  delivered: 'Entregado',
  failed: 'No se pudo entregar',
  cancelled: 'Cancelado',
};

let tableReady = false;
async function ensureTable(): Promise<void> {
  if (tableReady) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS urbancity_exchanges (
      id INT AUTO_INCREMENT PRIMARY KEY,
      external_order_id VARCHAR(40) NOT NULL,
      order_number VARCHAR(40) NULL,
      tracking_code VARCHAR(40) NULL,
      tracking_url TEXT NULL,
      pdf_url TEXT NULL,
      status VARCHAR(30) NULL,
      recipient_name VARCHAR(120) NULL,
      recipient_phone VARCHAR(30) NULL,
      recipient_address VARCHAR(255) NULL,
      recipient_city VARCHAR(120) NULL,
      recipient_reference VARCHAR(255) NULL,
      notes TEXT NULL,
      amount_to_charge DECIMAL(12,2) NULL,
      ship_date DATE NULL,
      created_by VARCHAR(120) NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_uc_order (external_order_id),
      UNIQUE KEY uq_uc_code (tracking_code)
    )
  `);
  tableReady = true;
}

async function ucFetch(path: string, init: { method?: string; body?: string } = {}): Promise<{ ok: boolean; status: number; j: any }> {
  const r = await axios.request({
    url: UC_BASE + path,
    method: (init.method || 'GET') as any,
    data: init.body ? JSON.parse(init.body) : undefined,
    headers: { Authorization: `Bearer ${ucKey()}`, 'Content-Type': 'application/json' },
    timeout: 20000,
    validateStatus: () => true,
  });
  const j: any = r.data && typeof r.data === 'object' ? r.data : {};
  return { ok: r.status >= 200 && r.status < 300 && j?.success !== false, status: r.status, j };
}

function ucError(r: { status: number; j: any }): string {
  const e = r.j?.error || {};
  const map: Record<string, string> = {
    UNAUTHORIZED: 'La API Key de UrbanCity no es válida.',
    API_KEY_EXPIRED: 'La API Key de UrbanCity venció.',
    API_KEY_REVOKED: 'La API Key de UrbanCity fue revocada.',
    INVALID_LOCALITY: 'La localidad no está en la cobertura de UrbanCity.',
    INVALID_PHONE: 'El teléfono no es válido (8 a 15 dígitos).',
    MISSING_AMOUNT: 'Falta el monto a cobrar.',
    DUPLICATE_EXTERNAL_ID: 'Ya existe un envío con ese identificador.',
    SHIPMENT_NOT_CANCELLABLE: 'El envío ya está en camino y no se puede cancelar.',
    SHIPMENT_NOT_FOUND: 'No existe ese envío en UrbanCity.',
    RATE_LIMIT_EXCEEDED: 'UrbanCity limitó las consultas por ahora (20 por minuto / 300 por día). Probá en un rato.',
  };
  return map[e.code] || e.message || `Error de UrbanCity (${r.status})`;
}

let shipmentsCache: { t: number; v: any[] } | null = null;
/** Pendientes de cualquier fecha más todo lo de los últimos días. Se guarda dos minutos: la API permite 300 consultas por día. */
export async function getUrbanCityShipments(): Promise<any[]> {
  if (shipmentsCache && Date.now() - shipmentsCache.t < 120_000) return shipmentsCache.v;
  const byCode = new Map<string, any>();
  const from = new Date(Date.now() - 2 * 24 * 3600_000).toISOString().slice(0, 10);
  for (const filter of ['status=pending', `from_date=${from}`]) {
    for (let page = 1; page <= 5; page += 1) {
      const r = await ucFetch(`/shipments?${filter}&limit=100&page=${page}`);
      if (!r.ok || !Array.isArray(r.j?.data?.shipments)) throw new Error(ucError(r));
      for (const s of r.j.data.shipments) byCode.set(String(s.tracking_code), s);
      if (!r.j.data.pagination?.has_next) break;
    }
  }
  shipmentsCache = { t: Date.now(), v: [...byCode.values()] };
  return shipmentsCache.v;
}

let locCache: { t: number; v: string[] } = { t: 0, v: [] };
export const getUrbanCityLocalities = async (_req: Request, res: Response) => {
  if (!ucKey()) return res.status(503).json({ message: 'UrbanCity no está conectado: falta URBANCITY_API_KEY en el servidor.' });
  try {
    if (!locCache.v.length || Date.now() - locCache.t > 24 * 3600_000) {
      const r = await ucFetch('/localities');
      if (!r.ok) return res.status(502).json({ message: ucError(r) });
      locCache = { t: Date.now(), v: (r.j?.data?.localities || []).map(String) };
    }
    return res.json({ localities: locCache.v });
  } catch (e: any) {
    return res.status(502).json({ message: 'No se pudo conectar con UrbanCity: ' + (e?.message || e) });
  }
};

export const listUrbanCityExchanges = async (req: Request, res: Response) => {
  const orderId = String(req.params.orderId || '').trim();
  try {
    await ensureTable();
    const rows = await query(`SELECT * FROM urbancity_exchanges WHERE external_order_id = ? ORDER BY id DESC`, [orderId]);
    return res.json({ configured: !!ucKey(), exchanges: rows.map((r: any) => ({ ...r, statusLabel: STATUS_LABEL[r.status] || r.status })) });
  } catch (e: any) {
    console.error('listUrbanCityExchanges:', e);
    return res.status(500).json({ message: 'No se pudieron leer los cambios.' });
  }
};

/** Cantidad de cambios por orden (para marcar las ventas que ya tienen uno). */
export const countUrbanCityExchanges = async (req: Request, res: Response) => {
  const ids = String(req.query.orderIds || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
  if (!ids.length) return res.json({ counts: {} });
  try {
    await ensureTable();
    const rows = await query(
      `SELECT external_order_id, COUNT(*) AS n FROM urbancity_exchanges WHERE external_order_id IN (${ids.map(() => '?').join(',')}) GROUP BY external_order_id`,
      ids
    );
    const counts: Record<string, number> = {};
    for (const r of rows as any[]) counts[String(r.external_order_id)] = Number(r.n) || 0;
    return res.json({ counts });
  } catch (e: any) {
    return res.json({ counts: {} });
  }
};

export const createUrbanCityExchange = async (req: Request, res: Response) => {
  const orderId = String(req.params.orderId || '').trim();
  const b: any = req.body || {};
  if (!orderId) return res.status(400).json({ message: 'ID de orden inválido' });
  if (!ucKey()) return res.status(503).json({ message: 'UrbanCity no está conectado: falta URBANCITY_API_KEY en el servidor.' });
  const name = String(b.recipientName || '').trim().slice(0, 120);
  const phone = String(b.recipientPhone || '').replace(/\D/g, '').replace(/^54(9)?/, '').slice(-15);
  const address = String(b.recipientAddress || '').trim().slice(0, 255);
  const city = String(b.recipientCity || '').trim().slice(0, 120);
  const reference = String(b.recipientReference || '').trim().slice(0, 255);
  const notes = String(b.notes || '').trim().slice(0, 500);
  const amount = Math.max(0, Number(String(b.amountToCharge ?? '').replace(/[^\d.]/g, '')) || 0);
  const shipDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.shipDate || '')) ? String(b.shipDate) : undefined;
  const missing = [!name && 'nombre', phone.length < 8 && 'teléfono', !address && 'dirección', !city && 'localidad'].filter(Boolean);
  if (missing.length) return res.status(400).json({ message: 'Falta: ' + missing.join(', ') });
  try {
    await ensureTable();
    const prev = await get(`SELECT COUNT(*) AS n FROM urbancity_exchanges WHERE external_order_id = ?`, [orderId]);
    const externalId = `lupohub-tn-${orderId}-cambio-${(Number(prev?.n) || 0) + 1}`;
    const orderNumber = String(b.orderNumber || '').trim() || null;
    const payload: any = {
      recipient_name: name,
      recipient_phone: phone,
      recipient_address: address,
      recipient_city: city,
      ...(reference ? { recipient_reference: reference } : {}),
      shipment_type: 'CAMBIO',
      payment_type: amount > 0 ? 'COBRAR' : 'PAGADO',
      ...(amount > 0 ? { amount_to_charge: amount } : {}),
      ...(shipDate ? { ship_date: shipDate } : {}),
      notes: [`Cambio pedido TN #${orderNumber || orderId}`, notes].filter(Boolean).join(': ').slice(0, 500),
      external_id: externalId,
    };
    const r = await ucFetch('/shipments', { method: 'POST', body: JSON.stringify(payload) });
    if (!r.ok) return res.status(r.status === 401 ? 502 : 400).json({ message: ucError(r), field: r.j?.error?.field });
    shipmentsCache = null;
    const sh = r.j?.data?.shipment || r.j?.data || {};
    const user = (req as any).user;
    await execute(
      `INSERT INTO urbancity_exchanges (external_order_id, order_number, tracking_code, tracking_url, pdf_url, status, recipient_name, recipient_phone, recipient_address, recipient_city, recipient_reference, notes, amount_to_charge, ship_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orderId, orderNumber, sh.tracking_code || null, sh.tracking_url || null, sh.pdf_url || null, sh.status || 'pending', name, phone, address, city, reference || null, notes || null, amount || null, shipDate || null, String(user?.name || user?.email || user?.id || '') || null]
    );
    return res.json({ ok: true, trackingCode: sh.tracking_code, trackingUrl: sh.tracking_url, pdfUrl: sh.pdf_url, status: sh.status || 'pending' });
  } catch (e: any) {
    console.error('createUrbanCityExchange:', e);
    return res.status(502).json({ message: 'No se pudo crear el envío: ' + (e?.message || e) });
  }
};

export const getUrbanCityShipment = async (req: Request, res: Response) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ message: 'Código inválido' });
  if (!ucKey()) return res.status(503).json({ message: 'UrbanCity no está conectado.' });
  try {
    const r = await ucFetch('/shipments/' + encodeURIComponent(code));
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).json({ message: ucError(r) });
    const sh = r.j?.data?.shipment || r.j?.data || {};
    await ensureTable();
    if (sh.status) await execute(`UPDATE urbancity_exchanges SET status = ? WHERE tracking_code = ?`, [sh.status, code]);
    const events = (sh.tracking_events || sh.events || []).map((e: any) => ({ ...e, statusLabel: STATUS_LABEL[e.status] || e.status }));
    return res.json({ shipment: { ...sh, statusLabel: STATUS_LABEL[sh.status] || sh.status, events } });
  } catch (e: any) {
    return res.status(502).json({ message: 'No se pudo consultar UrbanCity: ' + (e?.message || e) });
  }
};

export const getUrbanCityShipmentPdf = async (req: Request, res: Response) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!code || !ucKey()) return res.status(400).json({ message: 'Código inválido o UrbanCity no conectado' });
  try {
    await ensureTable();
    const row = await get(`SELECT pdf_url FROM urbancity_exchanges WHERE tracking_code = ?`, [code]);
    const url = row?.pdf_url && /^https?:/.test(row.pdf_url) ? row.pdf_url : `${UC_BASE}/shipments/${encodeURIComponent(code)}/pdf`;
    const r = await axios.get(url, { headers: { Authorization: `Bearer ${ucKey()}` }, responseType: 'arraybuffer', timeout: 30000, validateStatus: () => true });
    if (r.status < 200 || r.status >= 300) return res.status(502).json({ message: `No se pudo bajar la etiqueta (${r.status})` });
    const buf = Buffer.from(r.data);
    try {
      await ensureSalesTable();
      await recordUrbanCityLabelsPrinted([code], requestUserName(req));
    } catch (e: any) {
      console.error('recordUrbanCityLabelsPrinted:', e?.message || e);
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="etiqueta-${code}.pdf"`);
    return res.send(buf);
  } catch (e: any) {
    return res.status(502).json({ message: 'No se pudo bajar la etiqueta: ' + (e?.message || e) });
  }
};

export const cancelUrbanCityShipment = async (req: Request, res: Response) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!code || !ucKey()) return res.status(400).json({ message: 'Código inválido o UrbanCity no conectado' });
  try {
    const r = await ucFetch('/shipments/' + encodeURIComponent(code), { method: 'DELETE' });
    if (!r.ok) return res.status(400).json({ message: ucError(r) });
    shipmentsCache = null;
    await ensureTable();
    await execute(`UPDATE urbancity_exchanges SET status = 'cancelled' WHERE tracking_code = ?`, [code]);
    return res.json({ ok: true });
  } catch (e: any) {
    return res.status(502).json({ message: 'No se pudo cancelar: ' + (e?.message || e) });
  }
};

// ===== Etiquetas de ventas Express/Turbo: envío VENTA en UrbanCity (reemplaza la etiqueta propia de Lupo Hub) =====
let salesReady = false;
async function ensureSalesTable(): Promise<void> {
  if (salesReady) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS urbancity_sales (
      external_order_id VARCHAR(40) NOT NULL PRIMARY KEY,
      order_number VARCHAR(40) NULL,
      tracking_code VARCHAR(40) NULL,
      tracking_url TEXT NULL,
      pdf_url TEXT NULL,
      status VARCHAR(30) NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  salesReady = true;
}

const normLoc = (s: string) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
async function localities(): Promise<string[]> {
  if (!locCache.v.length || Date.now() - locCache.t > 24 * 3600_000) {
    const r = await ucFetch('/localities');
    if (r.ok) locCache = { t: Date.now(), v: (r.j?.data?.localities || []).map(String) };
  }
  return locCache.v;
}
async function matchLocality(cands: string[]): Promise<string | null> {
  const locs = await localities();
  const map = new Map(locs.map((l) => [normLoc(l), l]));
  for (const c of cands) {
    const k = normLoc(c);
    if (!k) continue;
    if (/CAPITAL FEDERAL|CIUDAD AUTONOMA|^CABA$|C\.A\.B\.A/.test(k) && map.has('CABA')) return map.get('CABA')!;
    if (map.has(k)) return map.get(k)!;
  }
  return null;
}

export async function getUrbanCitySaleRows(ids: string[]): Promise<Map<string, any>> {
  if (!ids.length) return new Map();
  await ensureSalesTable();
  const rows = (await query(`SELECT * FROM urbancity_sales WHERE external_order_id IN (${ids.map(() => '?').join(',')})`, ids)) as any[];
  return new Map(rows.map((r) => [String(r.external_order_id), r]));
}

export async function getUrbanCityExchangeRows(codes: string[]): Promise<Map<string, any>> {
  if (!codes.length) return new Map();
  await ensureTable();
  const rows = (await query(`SELECT tracking_code, order_number FROM urbancity_exchanges WHERE tracking_code IN (${codes.map(() => '?').join(',')})`, codes)) as any[];
  return new Map(rows.map((r) => [String(r.tracking_code), r]));
}

/** Mapa orderId -> envío UrbanCity de la venta (para mostrar el código). */
export const listUrbanCitySales = async (req: Request, res: Response) => {
  const ids = String(req.query.orderIds || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 200);
  if (!ids.length) return res.json({ sales: {} });
  try {
    await ensureSalesTable();
    const rows = await query(`SELECT * FROM urbancity_sales WHERE external_order_id IN (${ids.map(() => '?').join(',')})`, ids);
    const sales: Record<string, any> = {};
    for (const r of rows as any[]) sales[String(r.external_order_id)] = { ...r, statusLabel: STATUS_LABEL[r.status] || r.status };
    return res.json({ sales });
  } catch {
    return res.json({ sales: {} });
  }
};

/** Crea (o devuelve si ya existe) el envío VENTA de una orden Express/Turbo de Tienda Nube. */
export const ensureUrbanCitySale = async (req: Request, res: Response) => {
  const orderId = String(req.params.orderId || '').trim();
  const b: any = req.body || {};
  if (!orderId) return res.status(400).json({ message: 'ID de orden inválido' });
  if (!ucKey()) return res.status(503).json({ message: 'UrbanCity no está conectado: falta URBANCITY_API_KEY en el servidor.' });
  try {
    await ensureSalesTable();
    const existing = await get(`SELECT * FROM urbancity_sales WHERE external_order_id = ?`, [orderId]);
    if (existing?.tracking_code && existing.status !== 'cancelled') {
      pushTrackingToTiendaNubeOrderInBackground({ orderId, trackingCode: existing.tracking_code, trackingUrl: existing.tracking_url });
      return res.json({ ok: true, created: false, trackingCode: existing.tracking_code, trackingUrl: existing.tracking_url, status: existing.status });
    }
    const externalId = `lupohub-tn-${orderId}` + (existing?.status === 'cancelled' ? `-r${Date.now() % 100000}` : '');

    const city = b.recipientCity ? await matchLocality([b.recipientCity]) : await matchLocality([b.locality, b.city, b.province]);
    if (!city) {
      const locs = await localities();
      const q = normLoc(b.recipientCity || b.locality || b.city || '').slice(0, 4);
      const sim = q ? locs.filter((l) => normLoc(l).includes(q)).slice(0, 8) : [];
      return res.status(400).json({ code: 'LOCALITY', message: `No reconozco la localidad "${[b.recipientCity || b.locality, b.city].filter(Boolean).join(', ')}" en la cobertura de UrbanCity.${sim.length ? ' Parecidas: ' + sim.join(', ') + '.' : ''}` });
    }
    const phone = String(b.recipientPhone || '').replace(/\D/g, '').replace(/^54(9)?/, '').slice(-15);
    const address = String(b.recipientAddress || '').trim().slice(0, 255);
    const name = String(b.recipientName || '').trim().slice(0, 120);
    if (!name || !address || phone.length < 8) return res.status(400).json({ message: `Faltan datos del destinatario (${[!name && 'nombre', !address && 'dirección', phone.length < 8 && 'teléfono'].filter(Boolean).join(', ')}).` });
    const amount = Math.max(0, Number(b.amountToCharge) || 0);
    const payload: any = {
      recipient_name: name,
      recipient_phone: phone,
      recipient_address: address,
      recipient_city: city,
      ...(b.recipientReference ? { recipient_reference: String(b.recipientReference).slice(0, 255) } : {}),
      shipment_type: 'VENTA',
      payment_type: amount > 0 ? 'COBRAR' : 'PAGADO',
      ...(amount > 0 ? { amount_to_charge: amount } : {}),
      notes: String(b.notes || `Pedido TN #${b.orderNumber || orderId}`).slice(0, 500),
      external_id: externalId,
    };
    shipmentsCache = null;
    let r = await ucFetch('/shipments', { method: 'POST', body: JSON.stringify(payload) });
    let sh: any = r.ok ? (r.j?.data?.shipment || r.j?.data || {}) : null;
    if (!r.ok && r.j?.error?.code === 'DUPLICATE_EXTERNAL_ID') {
      const l = await ucFetch('/shipments?external_id=' + encodeURIComponent(externalId));
      sh = l.j?.data?.shipments?.[0] || null;
      if (sh?.tracking_code) {
        const d = await ucFetch('/shipments/' + encodeURIComponent(sh.tracking_code));
        if (d.ok) sh = d.j?.data?.shipment || d.j?.data || sh;
      }
    }
    if (!sh?.tracking_code) return res.status(400).json({ message: ucError(r), field: r.j?.error?.field });
    await execute(
      `INSERT INTO urbancity_sales (external_order_id, order_number, tracking_code, tracking_url, pdf_url, status) VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE order_number = VALUES(order_number), tracking_code = VALUES(tracking_code), tracking_url = VALUES(tracking_url), pdf_url = VALUES(pdf_url), status = VALUES(status), created_at = NOW()`,
      [orderId, String(b.orderNumber || '') || null, sh.tracking_code, sh.tracking_url || null, sh.pdf_url || null, sh.status || 'pending']
    );
    pushTrackingToTiendaNubeOrderInBackground({ orderId, trackingCode: sh.tracking_code, trackingUrl: sh.tracking_url || null });
    return res.json({ ok: true, created: true, trackingCode: sh.tracking_code, trackingUrl: sh.tracking_url, status: sh.status || 'pending' });
  } catch (e: any) {
    console.error('ensureUrbanCitySale:', e);
    return res.status(502).json({ message: 'No se pudo crear el envío en UrbanCity: ' + (e?.message || e) });
  }
};

/** Agrega a `out` las etiquetas de UrbanCity de esos códigos y registra como impresas las que entraron. */
export async function appendUrbanCityLabels(out: PDFDocument, codes: string[], user: string | null): Promise<{ printed: string[]; errors: string[] }> {
  await ensureSalesTable();
  await ensureTable();
  const errors: string[] = [];
  const printed: string[] = [];
  for (const code of codes) {
    const row = (await get(`SELECT pdf_url FROM urbancity_sales WHERE tracking_code = ?`, [code])) || (await get(`SELECT pdf_url FROM urbancity_exchanges WHERE tracking_code = ?`, [code]));
    const url = row?.pdf_url && /^https?:/.test(row.pdf_url) ? row.pdf_url : `${UC_BASE}/shipments/${encodeURIComponent(code)}/pdf`;
    try {
      const r = await axios.get(url, { headers: { Authorization: `Bearer ${ucKey()}` }, responseType: 'arraybuffer', timeout: 30000, validateStatus: () => true });
      if (r.status < 200 || r.status >= 300) throw new Error('HTTP ' + r.status);
      const src = await PDFDocument.load(r.data);
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
      printed.push(code);
    } catch (e: any) {
      errors.push(`${code}: ${e?.message || e}`);
    }
  }
  try {
    await recordUrbanCityLabelsPrinted(printed, user);
  } catch (e: any) {
    // Las etiquetas ya están: no dejar de imprimir por no poder registrar la marca.
    console.error('recordUrbanCityLabelsPrinted:', e?.message || e);
  }
  return { printed, errors };
}

/** Junta las etiquetas PDF de UrbanCity de varios códigos en un solo PDF. */
export const getUrbanCityLabelsPdf = async (req: Request, res: Response) => {
  const codes = (Array.isArray((req.body as any)?.codes) ? (req.body as any).codes : []).map((c: any) => String(c).trim().toUpperCase()).filter(Boolean).slice(0, 60);
  if (!codes.length || !ucKey()) return res.status(400).json({ message: 'Sin códigos o UrbanCity no conectado' });
  try {
    const out = await PDFDocument.create();
    const { errors } = await appendUrbanCityLabels(out, codes, requestUserName(req));
    if (!out.getPageCount()) return res.status(502).json({ message: 'No se pudo bajar ninguna etiqueta. ' + errors.join(' · ') });
    const bytes = await out.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="etiquetas-urbancity.pdf"');
    if (errors.length) res.setHeader('X-Label-Errors', encodeURIComponent(errors.join(' | ')).slice(0, 1500));
    return res.send(Buffer.from(bytes));
  } catch (e: any) {
    return res.status(502).json({ message: 'No se pudieron armar las etiquetas: ' + (e?.message || e) });
  }
};
