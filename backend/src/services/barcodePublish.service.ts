/**
 * Envía el EAN (barcode) de cada variante a sus publicaciones de Tienda Nube y Mercado Libre.
 *
 * Usa los mismos vínculos que la sincronización de stock (resolveTargets), pero solo las publicaciones
 * de a 1 unidad: un pack x2 o un pack multicolor es otro producto y no lleva el EAN de la unidad.
 * Antes de escribir se lee lo que hay: si ya tiene ese EAN no se toca.
 */
import axios from 'axios';
import { get, query } from '../database/db';
import { tnGetWithRetry, tnPutWithRetry } from '../utils/tiendanubeClient';
import { enrichMlItemVariationsForMatch, matchMlVariationForVariantLink } from '../utils/mlVariationMatch';
import { fetchMlItem, getMlAccessToken, mlErrorMessage, withMlRetry } from '../stockEngine/mlClient';
import { resolveTargets, type SyncTarget } from '../stockEngine/targets';

export type BarcodePushStatus = 'updated' | 'unchanged' | 'skipped' | 'error';

export type BarcodePushResult = {
  platform: 'tiendanube' | 'mercadolibre';
  label: string;
  status: BarcodePushStatus;
  message?: string;
};

export type VariantBarcodePublish = {
  variantId: string;
  sku: string;
  barcode: string;
  results: BarcodePushResult[];
};

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');

type TnAuth = { token: string; storeId: string } | null;

async function tnAuth(): Promise<TnAuth> {
  const row = await get(`SELECT access_token, store_id, user_id FROM integrations WHERE platform = 'tiendanube'`);
  const storeId = row?.store_id || row?.user_id;
  if (!row?.access_token || !storeId) return null;
  return { token: String(row.access_token), storeId: String(storeId) };
}

async function pushTn(auth: TnAuth, target: SyncTarget, ean: string): Promise<BarcodePushResult> {
  const base = { platform: 'tiendanube' as const, label: target.label };
  if (!auth) return { ...base, status: 'error', message: 'Tienda Nube no está conectada.' };
  const url = `https://api.tiendanube.com/v1/${auth.storeId}/products/${encodeURIComponent(target.productId)}/variants/${encodeURIComponent(target.externalVariantId)}`;
  const headers = {
    Authentication: `bearer ${auth.token}`,
    'Content-Type': 'application/json',
    'User-Agent': TN_USER_AGENT,
  };
  try {
    const got = await tnGetWithRetry<any>(axios, url, { headers, validateStatus: () => true });
    if (got.status === 404) return { ...base, status: 'error', message: 'La variante ya no existe en Tienda Nube.' };
    if (got.status !== 200) return { ...base, status: 'error', message: `Tienda Nube respondió ${got.status}` };
    if (digits(got.data?.barcode) === ean) return { ...base, status: 'unchanged' };
    await tnPutWithRetry(axios, url, { barcode: ean }, { headers }, { maxRetries: 3 });
    return { ...base, status: 'updated' };
  } catch (e: any) {
    const msg = e?.response?.data?.description || e?.response?.data?.message || e?.message || 'Error desconocido';
    return { ...base, status: 'error', message: `Tienda Nube: ${String(msg).slice(0, 300)}` };
  }
}

function gtinOf(attributes: unknown): string {
  const list = Array.isArray(attributes) ? attributes : [];
  const found = list.find((a: any) => String(a?.id || '').toUpperCase() === 'GTIN');
  return digits(found?.value_name);
}

/** Si la publicación tenía "no tiene código" (EMPTY_GTIN_REASON), ML rechaza cargar el GTIN sin limpiarlo. */
function gtinAttributes(ean: string, clearEmptyReason: boolean) {
  const attrs: Array<Record<string, unknown>> = [{ id: 'GTIN', value_name: ean }];
  if (clearEmptyReason) attrs.push({ id: 'EMPTY_GTIN_REASON', value_id: '-1', value_name: null });
  return attrs;
}

async function pushMl(
  token: { access_token: string; user_id: string } | null,
  target: SyncTarget,
  ean: string
): Promise<BarcodePushResult> {
  const base = { platform: 'mercadolibre' as const, label: target.label };
  if (!token) return { ...base, status: 'error', message: 'Mercado Libre no está conectado o venció el acceso.' };
  const headers = { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' };
  try {
    const fetched = await fetchMlItem(target.productId, token, target.externalVariantId || undefined);
    if (!fetched.ok) return { ...base, status: 'error', message: `Publicación ${target.productId}: ${fetched.message}` };
    const { itemId } = fetched;
    let item = fetched.item;
    if (item.status === 'closed') return { ...base, status: 'skipped', message: 'Publicación finalizada' };
    if (item.catalog_listing) {
      return { ...base, status: 'skipped', message: 'Publicación de catálogo: el código lo define Mercado Libre' };
    }

    let variations: any[] = Array.isArray(item.variations) ? item.variations : [];
    const put = async (url: string, attrsFor: (clear: boolean) => unknown) => {
      try {
        await withMlRetry(() => axios.put(url, { attributes: attrsFor(false) }, { headers }));
      } catch (e: any) {
        const status = e?.response?.status;
        if (!(status >= 400 && status < 500)) throw e;
        await withMlRetry(() => axios.put(url, { attributes: attrsFor(true) }, { headers }));
      }
    };

    if (variations.length === 0) {
      if (gtinOf(item.attributes) === ean) return { ...base, status: 'unchanged' };
      await put(`https://api.mercadolibre.com/items/${itemId}`, (clear) => gtinAttributes(ean, clear));
      return { ...base, status: 'updated' };
    }

    let variation: any = null;
    if (target.externalVariantId) {
      variation = variations.find((v) => String(v?.id) === String(target.externalVariantId)) ?? null;
    }
    if (!variation && variations.length === 1 && !target.externalVariantId) variation = variations[0];
    if (!variation) {
      item = await enrichMlItemVariationsForMatch(item, token.access_token, (url, cfg) =>
        withMlRetry(() => axios.get(url, cfg))
      );
      variations = Array.isArray(item.variations) ? item.variations : [];
      variation = matchMlVariationForVariantLink(variations, {
        variationId: target.externalVariantId || undefined,
        sku: target.hints?.sku ?? undefined,
        color: target.hints?.color ?? undefined,
        size: target.hints?.size ?? undefined,
      });
    }
    if (!variation?.id) {
      return { ...base, status: 'error', message: `No encuentro la variación en ${itemId}. Revisá el vínculo.` };
    }

    let current = gtinOf(variation.attributes);
    if (!current && !Array.isArray(variation.attributes)) {
      const one = await withMlRetry(() =>
        axios.get(`https://api.mercadolibre.com/items/${itemId}/variations/${variation.id}?include_attributes=all`, {
          headers,
          validateStatus: (s) => s < 500 && s !== 429,
        })
      );
      if (one.status === 200) current = gtinOf(one.data?.attributes);
    }
    if (current === ean) return { ...base, status: 'unchanged' };

    await put(`https://api.mercadolibre.com/items/${itemId}/variations/${variation.id}`, (clear) =>
      gtinAttributes(ean, clear)
    );
    return { ...base, status: 'updated' };
  } catch (e: any) {
    return { ...base, status: 'error', message: `Mercado Libre: ${mlErrorMessage(e)}` };
  }
}

/** EAN de una variante → todas sus publicaciones de a 1 unidad. */
export async function publishVariantBarcode(
  variantId: string,
  ctx?: { tn?: TnAuth; ml?: { access_token: string; user_id: string } | null }
): Promise<VariantBarcodePublish | null> {
  const row = await get(`SELECT id, sku, barcode FROM product_variants WHERE id = ?`, [variantId]);
  if (!row) return null;
  const ean = digits(row.barcode);
  const out: VariantBarcodePublish = { variantId, sku: String(row.sku || ''), barcode: ean, results: [] };
  if (!ean) return out;

  const targets = (await resolveTargets(variantId)).filter((t) => !t.bundleId && t.pack === 1);
  if (targets.length === 0) return out;

  const tn = ctx?.tn !== undefined ? ctx.tn : targets.some((t) => t.platform === 'tiendanube') ? await tnAuth() : null;
  const ml =
    ctx?.ml !== undefined ? ctx.ml : targets.some((t) => t.platform === 'mercadolibre') ? await getMlAccessToken() : null;

  for (const t of targets) {
    out.results.push(t.platform === 'tiendanube' ? await pushTn(tn, t, ean) : await pushMl(ml, t, ean));
  }
  return out;
}

/**
 * Lote de variantes con EAN. Sin variantIds recorre todo el catálogo por tandas (cursor = último id).
 */
export async function publishBarcodesBatch(opts: {
  variantIds?: string[];
  after?: string;
  limit?: number;
}): Promise<{ items: VariantBarcodePublish[]; next: string | null; total: number }> {
  const limit = Math.min(25, Math.max(1, Math.floor(Number(opts.limit) || 10)));
  let ids: string[];
  let next: string | null = null;
  let total = 0;

  if (opts.variantIds?.length) {
    ids = [...new Set(opts.variantIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, limit);
    total = ids.length;
  } else {
    const after = String(opts.after || '');
    const countRow = await get(
      `SELECT COUNT(*) AS n FROM product_variants WHERE barcode IS NOT NULL AND barcode <> ''`
    );
    total = Number(countRow?.n) || 0;
    const rows = (await query(
      `SELECT id FROM product_variants
       WHERE barcode IS NOT NULL AND barcode <> '' AND id > ?
       ORDER BY id LIMIT ?`,
      [after, limit + 1]
    )) as any[];
    ids = rows.slice(0, limit).map((r) => String(r.id));
    next = rows.length > limit ? ids[ids.length - 1] : null;
  }

  const ctx = { tn: await tnAuth(), ml: await getMlAccessToken() };
  const items: VariantBarcodePublish[] = [];
  for (const id of ids) {
    const r = await publishVariantBarcode(id, ctx);
    if (r) items.push(r);
  }
  return { items, next, total };
}
