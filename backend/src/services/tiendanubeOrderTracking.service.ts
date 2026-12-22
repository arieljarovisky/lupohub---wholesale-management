import axios from 'axios';
import { execute, get } from '../database/db';

/**
 * Carga código + link de seguimiento de UrbanCity en la orden de Tienda Nube (Fulfillment Orders API),
 * para que el cliente lo vea en "Seguimiento" de su pedido / mail de TN.
 * Requiere el scope write_fulfillment_orders en la app de Tienda Nube.
 */
const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const TN_FO_API = process.env.TN_FULFILLMENT_API_VERSION || '2025-03';
const NOTIFY_CUSTOMER = String(process.env.TN_TRACKING_NOTIFY_CUSTOMER ?? 'true').toLowerCase() !== 'false';

export type TnTrackingSyncResult =
  | { ok: true; skipped?: boolean; updated: number }
  | { ok: false; error: string };

let tableReady = false;
async function ensureSyncTable(): Promise<void> {
  if (tableReady) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS tiendanube_tracking_sync (
      external_order_id VARCHAR(64) PRIMARY KEY,
      tracking_code VARCHAR(128) NOT NULL,
      tracking_url TEXT NULL,
      synced_at DATETIME NULL,
      last_error TEXT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  tableReady = true;
}

function tnHeaders(accessToken: string) {
  return {
    Authentication: `bearer ${accessToken}`,
    'User-Agent': TN_USER_AGENT,
    'Content-Type': 'application/json',
  };
}

function tnError(res: { status: number; data: any; statusText?: string }): string {
  const d = res.data;
  const detail = d?.description || d?.message || d?.error || (typeof d === 'string' ? d : JSON.stringify(d || {}));
  return `${res.status} ${String(detail || res.statusText || '').slice(0, 400)}`;
}

/**
 * Envía el seguimiento a todos los fulfillment orders abiertos de la orden.
 * Idempotente: si ya se sincronizó el mismo código + url no vuelve a llamar a TN (salvo force).
 */
export async function pushTrackingToTiendaNubeOrder(params: {
  orderId: string;
  trackingCode: string;
  trackingUrl?: string | null;
  force?: boolean;
}): Promise<TnTrackingSyncResult> {
  const orderId = String(params.orderId || '').trim();
  const code = String(params.trackingCode || '').trim();
  const url = String(params.trackingUrl || '').trim() || null;
  if (!orderId || !code) return { ok: false, error: 'Falta orderId o código de seguimiento' };

  await ensureSyncTable();
  if (!params.force) {
    const prev = await get(
      `SELECT tracking_code, tracking_url, synced_at FROM tiendanube_tracking_sync WHERE external_order_id = ?`,
      [orderId]
    );
    if (prev?.synced_at && prev.tracking_code === code && (prev.tracking_url || null) === url) {
      return { ok: true, skipped: true, updated: 0 };
    }
  }

  const saveResult = async (error: string | null) => {
    await execute(
      `INSERT INTO tiendanube_tracking_sync (external_order_id, tracking_code, tracking_url, synced_at, last_error)
       VALUES (?, ?, ?, ${error ? 'NULL' : 'NOW()'}, ?)
       ON DUPLICATE KEY UPDATE tracking_code = VALUES(tracking_code), tracking_url = VALUES(tracking_url),
         synced_at = VALUES(synced_at), last_error = VALUES(last_error)`,
      [orderId, code, url, error]
    );
  };

  try {
    const integration = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
    const storeId = String(integration?.store_id || integration?.user_id || '');
    if (!integration?.access_token || !storeId) {
      const error = 'No hay integración con Tienda Nube';
      await saveResult(error);
      return { ok: false, error };
    }
    const base = `https://api.tiendanube.com/${TN_FO_API}/${storeId}/orders/${encodeURIComponent(orderId)}/fulfillment-orders`;
    const headers = tnHeaders(integration.access_token);

    const listRes = await axios.get(base, { headers, validateStatus: () => true, timeout: 20000 });
    if (listRes.status !== 200) {
      const error = `No se pudieron leer los envíos de la orden en TN (${tnError(listRes)})`;
      await saveResult(error);
      return { ok: false, error };
    }
    const payload = listRes.data?.results ?? listRes.data?.fulfillment_orders ?? listRes.data;
    const fos: any[] = Array.isArray(payload) ? payload : [];
    const open = fos.filter((fo) => String(fo?.status || '').toUpperCase() !== 'DELIVERED');
    if (open.length === 0) {
      const error = fos.length ? 'La orden ya figura entregada en TN' : 'La orden no tiene fulfillment orders en TN';
      await saveResult(error);
      return { ok: false, error };
    }

    const tracking_info: Record<string, any> = { code, notify_customer: NOTIFY_CUSTOMER };
    if (url) tracking_info.url = url;

    let updated = 0;
    const errors: string[] = [];
    for (const fo of open) {
      const foUrl = `${base}/${encodeURIComponent(String(fo.id))}`;
      let r = await axios.patch(foUrl, { tracking_info }, { headers, validateStatus: () => true, timeout: 20000 });
      // Algunas tiendas exigen avanzar el estado junto con el tracking: lo pasamos a PACKED (no notifica envío).
      const st = String(fo?.status || '').toUpperCase();
      if ((r.status < 200 || r.status >= 300) && (st === 'UNPACKED' || st === 'IN_PREPARATION' || !st)) {
        r = await axios.patch(foUrl, { status: 'PACKED', tracking_info }, { headers, validateStatus: () => true, timeout: 20000 });
      }
      if (r.status >= 200 && r.status < 300) updated++;
      else errors.push(`FO ${fo.id}: ${tnError(r)}`);
    }

    if (updated === 0) {
      const error = `Tienda Nube rechazó el seguimiento: ${errors.join(' | ')}`;
      await saveResult(error);
      return { ok: false, error };
    }
    await saveResult(errors.length ? errors.join(' | ') : null);
    return { ok: true, updated };
  } catch (e: any) {
    const error = e?.message || String(e);
    try { await saveResult(error); } catch { /* noop */ }
    return { ok: false, error };
  }
}

/** Versión que nunca lanza ni bloquea la respuesta: loguea el resultado. */
export function pushTrackingToTiendaNubeOrderInBackground(params: {
  orderId: string;
  trackingCode: string;
  trackingUrl?: string | null;
}): void {
  pushTrackingToTiendaNubeOrder(params)
    .then((r) => {
      if (!r.ok) console.warn(`[TN tracking] Orden ${params.orderId} (${params.trackingCode}): ${r.error}`);
      else if (!r.skipped) console.log(`[TN tracking] Orden ${params.orderId}: seguimiento ${params.trackingCode} cargado en TN.`);
    })
    .catch((e) => console.warn('[TN tracking] Error inesperado:', e?.message || e));
}
