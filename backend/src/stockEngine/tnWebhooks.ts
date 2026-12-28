/** Avisos (webhooks) que Tienda Nube manda al Hub cuando entra, se paga o se cancela una orden. */
import axios from 'axios';
import { get } from '../database/db';

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const EVENTS = ['order/created', 'order/paid', 'order/cancelled'] as const;

/** Registra los avisos que falten. Los que ya están no se tocan. */
export async function ensureTiendaNubeWebhooks(): Promise<void> {
  const backendUrl = (process.env.BACKEND_URL || process.env.API_URL || '').replace(/\/$/, '');
  if (!backendUrl.startsWith('https://')) {
    console.warn('[TN] Configure BACKEND_URL (HTTPS) en .env para activar descuento de stock automático por ventas.');
    return;
  }
  const i = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
  const storeId = i?.store_id || i?.user_id;
  if (!i?.access_token || !storeId) return;

  const url = `${backendUrl}/api/integrations/tiendanube/webhook`;
  const api = `https://api.tiendanube.com/v1/${storeId}/webhooks`;
  const headers = { Authentication: `bearer ${i.access_token}`, 'User-Agent': TN_USER_AGENT };
  const list = await axios.get(api, { headers, params: { per_page: 200 }, validateStatus: () => true });
  if (list.status !== 200 && list.status !== 404) throw new Error(`Tienda Nube respondió ${list.status}`);
  const have = new Set((Array.isArray(list.data) ? list.data : []).filter((w: any) => w?.url === url).map((w: any) => String(w.event)));
  for (const event of EVENTS) {
    if (have.has(event)) continue;
    try {
      await axios.post(api, { event, url }, { headers });
      console.log(`[TN] Webhook ${event} registrado:`, url);
    } catch (e: any) {
      const msg = e?.response?.data?.url?.[0] || e?.response?.data?.event?.[0] || e?.message;
      console.warn(`[TN] No se pudo registrar webhook ${event} (puede existir ya):`, msg);
    }
  }
}
