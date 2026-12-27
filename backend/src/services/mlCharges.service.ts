import axios from 'axios';
import { execute, query } from '../database/db';
import { ML_ADS_IVA, sellerShippingCost, totalWithEstimate } from '../utils/mlChargesMath';

const API = 'https://api.mercadolibre.com';
const CONCURRENCY = 10;
/** Tope de tiempo por resumen: lo que falte se estima y se completa en la próxima carga. */
const SHIPPING_BUDGET_MS = 20000;
/** Un envío reciente todavía puede cambiar de costo: hasta entonces no se guarda como definitivo. */
const SETTLED_AFTER_DAYS = 10;

export type MlShipmentRef = { id: string; date: string };

async function readSavedCosts(ids: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = (await query(
      `SELECT shipment_id, seller_cost FROM ml_shipment_costs WHERE shipment_id IN (${chunk.map(() => '?').join(',')})`,
      chunk
    )) as Array<{ shipment_id: string; seller_cost: string | number }>;
    for (const r of rows) map.set(String(r.shipment_id), Number(r.seller_cost) || 0);
  }
  return map;
}

export async function sumMlSellerShipping(
  token: string,
  shipments: MlShipmentRef[]
): Promise<{ total: number; estimated: number }> {
  const byId = new Map(shipments.map((s) => [s.id, s]));
  const costs = await readSavedCosts([...byId.keys()]);
  const pending = [...byId.values()].filter((s) => !costs.has(s.id));
  const settledBefore = new Date(Date.now() - SETTLED_AFTER_DAYS * 86400000).toISOString().slice(0, 10);
  const deadline = Date.now() + SHIPPING_BUDGET_MS;

  const worker = async () => {
    for (let s = pending.shift(); s && Date.now() < deadline; s = pending.shift()) {
      try {
        const res = await axios.get(`${API}/shipments/${encodeURIComponent(s.id)}/costs`, {
          headers: { Authorization: `Bearer ${token}`, 'x-format-new': 'true' },
          validateStatus: () => true,
          timeout: 10000,
        });
        const cost = res.status === 200 ? sellerShippingCost(res.data) : null;
        if (cost == null) continue;
        costs.set(s.id, cost);
        if (s.date < settledBefore) {
          await execute(
            `INSERT INTO ml_shipment_costs (shipment_id, seller_cost) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE seller_cost = VALUES(seller_cost)`,
            [s.id, cost]
          );
        }
      } catch (error: unknown) {
        console.warn('[mlCharges] envío', s.id, error instanceof Error ? error.message : error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const estimated = byId.size - costs.size;
  return { total: totalWithEstimate([...costs.values()], estimated), estimated };
}

/** Inversión en Product Ads del período, con IVA. null si Mercado Libre no la informa. */
export async function sumMlProductAds(token: string, from: string, to: string): Promise<number | null> {
  try {
    const adv = await axios.get(`${API}/advertising/advertisers`, {
      headers: { Authorization: `Bearer ${token}`, 'Api-Version': '1' },
      params: { product_id: 'PADS' },
      validateStatus: () => true,
      timeout: 15000,
    });
    if (adv.status !== 200 || !Array.isArray(adv.data?.advertisers)) return null;

    let cost = 0;
    for (const a of adv.data.advertisers) {
      if (!a.site_id || a.advertiser_id == null) continue;
      const url = `${API}/marketplace/advertising/${encodeURIComponent(a.site_id)}/advertisers/${encodeURIComponent(String(a.advertiser_id))}/product_ads/campaigns/search`;
      for (let offset = 0; offset < 5000; offset += 50) {
        const res = await axios.get(url, {
          headers: { Authorization: `Bearer ${token}`, 'api-version': '2' },
          params: { date_from: from, date_to: to, metrics: 'cost', limit: 50, offset },
          validateStatus: () => true,
          timeout: 15000,
        });
        if (res.status !== 200) return null;
        const rows = Array.isArray(res.data?.results) ? res.data.results : [];
        for (const c of rows) cost += Number(c?.metrics?.cost) || 0;
        if (rows.length < 50) break;
      }
    }
    return Math.round(cost * ML_ADS_IVA * 100) / 100;
  } catch (error: unknown) {
    console.warn('[mlCharges] Product Ads', error instanceof Error ? error.message : error);
    return null;
  }
}
