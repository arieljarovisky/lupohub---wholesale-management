/**
 * Para la exportación de inventario: publicaciones vinculadas de cada variante (TN / ML / packs)
 * y el stock que hoy muestra cada plataforma.
 *
 * - Vínculos: los mismos que usa el motor de stock (resolveTargets).
 * - Stock TN: listado paginado de productos (pocas llamadas).
 * - Stock ML: multiget de a 20 ítems; los que no vienen (IDs MLAU, etc.) se buscan uno por uno.
 * - Si una plataforma no responde, se usa el último stock enviado (stock_sync_targets.last_qty).
 */
import axios from 'axios';
import { get, query } from '../database/db';
import { resolveTargets, SyncTarget } from '../stockEngine/targets';
import { fetchMlItem, getMlAccessToken, mlItemIdCandidates, withMlRetry } from '../stockEngine/mlClient';
import { tnGetWithRetry } from '../utils/tiendanubeClient';
import { readTnVariantStock } from '../utils/tnVariantStock';
import { resolveMlStockForVariantLink } from '../utils/mlVariationMatch';

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const s = (v: unknown) => (v == null ? '' : String(v).trim());

export type ChannelLinkExport = {
  platform: 'tiendanube' | 'mercadolibre';
  label: string;
  productId: string;
  externalVariantId: string;
  pack: number;
  isBundle: boolean;
  /** Stock que muestra la plataforma (null = no se pudo leer). */
  stock: number | null;
  /** 'live' = leído ahora de la plataforma; 'last_sent' = último stock que mandó LupoHub. */
  stockSource: 'live' | 'last_sent' | null;
  error: string | null;
};

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

/** productId TN → (variantId TN → stock). Producto ausente del mapa = no existe en TN. */
async function fetchTnStocks(): Promise<Map<string, Map<string, number | null>> | null> {
  const integration = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
  const storeId = s(integration?.store_id || integration?.user_id);
  if (!integration?.access_token || !storeId) return null;
  const headers = { Authentication: `bearer ${integration.access_token}`, 'User-Agent': TN_USER_AGENT };
  const out = new Map<string, Map<string, number | null>>();
  for (let page = 1; page <= 200; page++) {
    const r = await tnGetWithRetry<any>(axios, `https://api.tiendanube.com/v1/${storeId}/products`, {
      headers,
      params: { per_page: 200, page, fields: 'id,variants' },
      validateStatus: () => true,
    });
    // TN responde 404 cuando la página ya no tiene productos.
    if (r.status === 404) break;
    if (r.status !== 200) throw new Error(`Tienda Nube respondió ${r.status}`);
    const list: any[] = Array.isArray(r.data) ? r.data : [];
    for (const p of list) {
      const vm = new Map<string, number | null>();
      for (const v of Array.isArray(p?.variants) ? p.variants : []) vm.set(s(v.id), readTnVariantStock(v));
      out.set(s(p.id), vm);
    }
    if (list.length < 200) break;
  }
  return out;
}

/** itemId (como está guardado en LupoHub) → ítem de ML. Ausente = no se encontró. */
async function fetchMlItems(rawIds: string[]): Promise<Map<string, any> | null> {
  const token = await getMlAccessToken();
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token.access_token}` };
  const out = new Map<string, any>();
  const byCandidate = new Map<string, string>();
  for (const raw of rawIds) {
    const c = mlItemIdCandidates(raw)[0];
    if (c && /^ML[A-Z]\d+$/.test(c)) byCandidate.set(c, raw);
  }
  const ids = Array.from(byCandidate.keys());
  for (let i = 0; i < ids.length; i += 20) {
    const batch = ids.slice(i, i + 20);
    try {
      const r = await withMlRetry(() =>
        axios.get(`https://api.mercadolibre.com/items`, {
          headers,
          params: { ids: batch.join(','), include_attributes: 'all' },
        })
      );
      for (const w of Array.isArray(r.data) ? r.data : []) {
        if (w?.code === 200 && w.body?.id) {
          const raw = byCandidate.get(s(w.body.id));
          if (raw) out.set(raw, w.body);
        }
      }
    } catch (e: any) {
      console.warn('[exportInventory] ML multiget:', e?.message || e);
    }
  }
  // Lo que no vino por multiget (MLAU, prefijos raros, errores): de a uno.
  const missing = rawIds.filter((id) => !out.has(id));
  await mapWithConcurrency(missing, 4, async (raw) => {
    try {
      const f = await fetchMlItem(raw, token);
      if (f.ok) out.set(raw, f.item);
    } catch {
      /* queda sin dato */
    }
  });
  return out;
}

/** Devuelve, por variant_id, sus publicaciones vinculadas con el stock de cada plataforma. */
export async function loadChannelLinksForExport(variantIds: string[]): Promise<Map<string, ChannelLinkExport[]>> {
  const targetsByVariant = new Map<string, SyncTarget[]>();
  await mapWithConcurrency(variantIds, 10, async (id) => {
    try {
      targetsByVariant.set(id, await resolveTargets(id));
    } catch (e: any) {
      console.warn(`[exportInventory] targets ${id}:`, e?.message || e);
      targetsByVariant.set(id, []);
    }
  });

  const lastSent = new Map<string, number | null>();
  const sentRows = (await query(`SELECT variant_id, target_key, last_qty FROM stock_sync_targets`).catch(() => [])) as any[];
  for (const r of sentRows) lastSent.set(`${r.variant_id}|${r.target_key}`, r.last_qty == null ? null : Number(r.last_qty));

  const all = Array.from(targetsByVariant.values()).flat();
  const needTn = all.some((t) => t.platform === 'tiendanube');
  const mlIds = Array.from(new Set(all.filter((t) => t.platform === 'mercadolibre').map((t) => t.productId)));

  const [tn, ml] = await Promise.all([
    needTn
      ? fetchTnStocks().catch((e) => {
          console.warn('[exportInventory] TN:', e?.message || e);
          return null;
        })
      : Promise.resolve(null),
    mlIds.length
      ? fetchMlItems(mlIds).catch((e) => {
          console.warn('[exportInventory] ML:', e?.message || e);
          return null;
        })
      : Promise.resolve(null),
  ]);

  const out = new Map<string, ChannelLinkExport[]>();
  for (const [variantId, targets] of targetsByVariant) {
    const links: ChannelLinkExport[] = [];
    for (const t of targets) {
      let stock: number | null = null;
      let error: string | null = null;
      let source: ChannelLinkExport['stockSource'] = null;

      if (t.platform === 'tiendanube') {
        if (tn) {
          const prod = tn.get(t.productId);
          if (!prod) error = 'Producto no existe en Tienda Nube';
          else if (!prod.has(t.externalVariantId)) error = 'Variante no existe en Tienda Nube';
          else {
            stock = prod.get(t.externalVariantId) ?? null;
            source = 'live';
          }
        }
      } else if (ml) {
        const item = ml.get(t.productId);
        if (!item) error = 'Publicación no encontrada en Mercado Libre';
        else {
          const h = t.hints ?? {};
          const v = resolveMlStockForVariantLink(item, {
            variationId: t.externalVariantId || undefined,
            sku: s(h.sku) || undefined,
            color: s(h.color) || undefined,
            size: s(h.size) || undefined,
          });
          if (v == null) error = 'Variación no encontrada en Mercado Libre';
          else {
            stock = v;
            source = 'live';
          }
        }
      }

      if (source == null && !error) {
        const last = lastSent.get(`${variantId}|${t.key}`);
        if (last != null) {
          stock = last;
          source = 'last_sent';
        }
      }

      links.push({
        platform: t.platform,
        label: t.label,
        productId: t.productId,
        externalVariantId: t.externalVariantId,
        pack: t.pack,
        isBundle: !!t.bundleId,
        stock,
        stockSource: source,
        error,
      });
    }
    out.set(variantId, links);
  }
  return out;
}
