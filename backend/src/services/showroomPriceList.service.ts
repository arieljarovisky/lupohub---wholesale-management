import axios from 'axios';
import { getTiendaNubeIntegration } from './tiendanubeCategoryImages.service';
import { query as dbQuery } from '../database/db';

const TN_USER_AGENT = process.env.TIENDA_NUBE_USER_AGENT || 'LupoHub (support@lupo.ar)';
const TN_BASE = 'https://api.tiendanube.com/v1';
const CACHE_TTL_MS = 3 * 60 * 1000;

export type ShowroomPriceItem = {
  id: string;
  productId: number;
  name: string;
  articleCode: string;
  barcode: string | null;
  brand: string | null;
  image: string | null;
  /** Unidades sumadas de todas las variantes del artículo. */
  stock: number | null;
  /** Cuántas variantes (talle/color) quedaron dentro de esta fila. */
  variantCount: number;
  /** SKUs, EAN y nombres para buscar una variante sin listarla aparte. */
  searchText: string;
  /** Precio de venta con el descuento de transferencia de Pago Nube (0% si no hay). */
  priceTransfer: number | null;
  /** Si las variantes no comparten el mismo precio de transferencia. */
  priceTransferMax: number | null;
  /** Precio de venta con tarjeta en 1 pago (sin interés de cuotas). */
  priceCard: number | null;
  /** Si las variantes no comparten el mismo precio de tarjeta. */
  priceCardMax: number | null;
  /** Precio tachado de la ficha, si es mayor al de venta. */
  compareAtPrice: number | null;
  url: string | null;
  /** Talle/color de cada variante con su stock, para la consulta por escaneo. */
  variants?: ShowroomVariantStock[];
  /** Variante exacta que coincidió con el código escaneado (solo en la consulta). */
  matchedVariant?: ShowroomVariantStock | null;
};

export type ShowroomVariantStock = {
  /** Id de la variante en el inventario propio (solo en la consulta por código). */
  variantId?: string | null;
  /** Id de la variante en Tienda Nube, para cruzarla con el inventario. */
  tnVariantId?: string | null;
  sku: string;
  barcode: string | null;
  label: string;
  stock: number | null;
  priceTransfer: number | null;
  priceCard: number | null;
};

export type ShowroomPriceList = {
  generatedAt: string;
  productCount: number;
  transferDiscountPercent: number;
  cardDiscountPercent: number;
  items: ShowroomPriceItem[];
};

type CacheEntry = { at: number; data: ShowroomPriceList };

let cache: CacheEntry | null = null;
let inflight: Promise<ShowroomPriceList> | null = null;

function lang(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const v = obj.es ?? obj.pt ?? obj.en ?? Object.values(obj)[0];
    return v != null ? String(v) : '';
  }
  return String(value);
}

function parseMoney(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(String(raw).replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

export function applyPaymentDiscount(price: number | null, percent: number): number | null {
  if (price == null) return null;
  const pct = Number.isFinite(percent) && percent > 0 && percent < 100 ? percent : 0;
  if (!pct) return price;
  return Math.round(price * (1 - pct / 100) * 100) / 100;
}

/** Precio que cobra la tienda hoy, y el tachado si existe. */
export function resolveVariantPrices(variant: {
  price?: unknown;
  promotional_price?: unknown;
  compare_at_price?: unknown;
} | null | undefined): { selling: number | null; compareAt: number | null } {
  if (!variant) return { selling: null, compareAt: null };
  const list = parseMoney(variant.price);
  const promo = parseMoney(variant.promotional_price);
  const compare = parseMoney(variant.compare_at_price);
  const selling = promo ?? list;
  let compareAt: number | null = null;
  if (compare != null && selling != null && compare > selling + 0.009) compareAt = compare;
  else if (promo != null && list != null && list > promo + 0.009) compareAt = list;
  return { selling, compareAt };
}

function sleepTn() {
  const ms = Math.max(0, parseInt(process.env.TN_RATE_LIMIT_DELAY_MS || '350', 10));
  return new Promise((r) => setTimeout(r, ms));
}

function tnHeaders(accessToken: string) {
  return {
    Authentication: `bearer ${accessToken}`,
    'User-Agent': TN_USER_AGENT,
  };
}

function imageUrl(product: any): string | null {
  const images = Array.isArray(product?.images) ? [...product.images] : [];
  images.sort((a: any, b: any) => (a?.position ?? 0) - (b?.position ?? 0));
  for (const img of images) {
    let src = String(img?.src || img?.url || '').trim();
    if (src.startsWith('//')) src = `https:${src}`;
    if (src.startsWith('http')) return src;
  }
  return null;
}

function productUrl(product: any, storeBase: string): string | null {
  const canon = typeof product?.canonical_url === 'string' ? product.canonical_url.trim() : '';
  if (canon.startsWith('http')) return canon;
  const handle = lang(product?.handle).trim();
  if (storeBase && handle) return `${storeBase.replace(/\/$/, '')}/productos/${encodeURIComponent(handle)}/`;
  return null;
}

/** Código de artículo Lupo/Trifil, sin talle, color ni sufijo de pack. */
export function articleCodeFromSku(sku: string): string {
  let raw = String(sku || '').trim();
  if (!raw) return '';
  raw = raw.replace(/-surt-x\d+$/i, '').replace(/-x\d+$/i, '');
  const parts = raw.split('-').filter(Boolean);
  if (parts.length >= 3) return parts[0].toUpperCase();
  const letter = raw.match(/^([A-Za-z]+)(\d+)$/);
  if (letter) {
    const num = letter[2];
    const articleNum = num.length >= 13 ? num.slice(0, 7) : num.length === 10 ? num.slice(0, 7) : num.length > 9 ? num.slice(0, -6) : num;
    return `${letter[1]}${articleNum}`.toUpperCase();
  }
  const digits = raw.replace(/\D/g, '');
  if (!digits) return raw;
  if (digits.length >= 13 || digits.length === 10) return digits.slice(0, 7);
  if (digits.length > 9) return digits.slice(0, -6);
  return digits;
}

function packSizeOf(sku: string, productName: string): string {
  const fromSku = sku.match(/-x(\d+)$/i);
  if (fromSku) return fromSku[1];
  const fromName = productName.match(/pack\s*x\s*(\d+)/i);
  if (fromName) return fromName[1];
  return '1';
}

function sameMoney(a: number | null, b: number | null): boolean {
  if (a == null || b == null) return a == null && b == null;
  return Math.abs(a - b) < 0.009;
}

export function readPaymentDiscount(html: string, methodId: string): number {
  const marker = `id="info-payment-method-${methodId}"`;
  const start = html.indexOf(marker);
  if (start < 0) return 0;
  const slice = html.slice(start, start + 5000);
  const match = slice.match(/data-payment-discount=["']([\d.]+)["']/);
  if (!match) return 0;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 0 && n < 100 ? n : 0;
}

async function fetchPublishedProducts(storeId: string, accessToken: string): Promise<any[]> {
  const headers = tnHeaders(accessToken);
  const all: any[] = [];
  let page = 1;
  while (page <= 500) {
    const res = await axios.get(`${TN_BASE}/${storeId}/products`, {
      headers,
      params: { page, per_page: 200, published: true },
      validateStatus: () => true,
      timeout: 60000,
    });
    if (res.status !== 200) {
      const detail =
        res.data?.description || res.data?.message || res.data?.error || `HTTP ${res.status}`;
      if (page === 1) {
        throw new Error(`No se pudieron leer los productos de Tienda Nube (${detail})`);
      }
      break;
    }
    const chunk = Array.isArray(res.data) ? res.data : [];
    all.push(...chunk);
    if (chunk.length < 200) break;
    page += 1;
    await sleepTn();
  }
  return all;
}

async function fetchStoreBase(storeId: string, accessToken: string): Promise<string> {
  try {
    const res = await axios.get(`${TN_BASE}/${storeId}/store`, {
      headers: tnHeaders(accessToken),
      validateStatus: () => true,
      timeout: 15000,
    });
    if (res.status !== 200 || !res.data) return '';
    const withProtocol = String(res.data.url_with_protocol || '').trim();
    if (withProtocol.startsWith('http')) return withProtocol.replace(/\/$/, '');
    const domain = String(res.data.original_domain || '').trim();
    if (domain) return `https://${domain.replace(/^https?:\/\//, '')}`;
  } catch {
    /* la lista igual se arma sin descuentos de medio de pago */
  }
  return '';
}

async function fetchPaymentDiscounts(pageUrl: string): Promise<{ transfer: number; card: number }> {
  if (!pageUrl) return { transfer: 0, card: 0 };
  try {
    const res = await axios.get(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        Accept: 'text/html',
      },
      timeout: 12000,
      validateStatus: () => true,
      responseType: 'text',
      transformResponse: [(data) => data],
    });
    if (res.status !== 200 || typeof res.data !== 'string') return { transfer: 0, card: 0 };
    return {
      transfer: readPaymentDiscount(res.data, 'wire_transfer'),
      card: readPaymentDiscount(res.data, 'credit_card'),
    };
  } catch {
    return { transfer: 0, card: 0 };
  }
}

type PriceGroup = {
  id: string;
  productId: number;
  pack: string;
  names: Map<string, number>;
  articleCode: string;
  brand: string | null;
  image: string | null;
  url: string | null;
  stock: number;
  stockKnown: boolean;
  transfer: number[];
  card: number[];
  compareAt: number[];
  skus: string[];
  barcodes: string[];
  variantCount: number;
  variants: ShowroomVariantStock[];
};

function commonPrefix(values: string[]): string {
  if (!values.length) return '';
  let prefix = values[0];
  for (const value of values.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < value.length && prefix[i] === value[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  return prefix;
}

function preferredName(names: Map<string, number>): string {
  const unique = [...names.keys()];
  if (unique.length === 1) return unique[0];
  const prefix = commonPrefix(unique).replace(/[\s·\-/|,]+$/g, '').trim();
  if (prefix.length >= 4) return prefix;
  const ranked = [...names.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
  return ranked[0]?.[0] || 'Sin nombre';
}

function span(values: number[]): { min: number | null; max: number | null } {
  if (!values.length) return { min: null, max: null };
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { min, max: sameMoney(min, max) ? null : max };
}

/**
 * Una fila por artículo (y por pack, si el mismo artículo se vende suelto y en pack).
 * Talles y colores del mismo precio quedan juntos.
 */
/** EAN del inventario propio, indexados por variante de Tienda Nube y por SKU. */
export type LocalBarcodes = {
  byTnVariant: Map<string, string>;
  bySku: Map<string, string>;
};

export function mapShowroomItems(
  products: any[],
  storeBase: string,
  discounts: { transfer: number; card: number },
  localBarcodes?: LocalBarcodes
): ShowroomPriceItem[] {
  const groups = new Map<string, PriceGroup>();

  for (const product of products) {
    if (product?.published === false) continue;
    const productId = Number(product?.id);
    if (!Number.isFinite(productId)) continue;
    const productName = lang(product?.name).replace(/\s+/g, ' ').trim() || `Producto ${productId}`;
    const brandRaw = lang(product?.brand).replace(/\s+/g, ' ').trim();
    const brand = brandRaw || null;
    const image = imageUrl(product);
    const url = productUrl(product, storeBase);
    const variants = (Array.isArray(product?.variants) ? product.variants : []).filter(
      (variant: any) => variant?.visible !== false && variant?.id != null
    );
    if (!variants.length) continue;

    for (const variant of variants) {
      const sku = String(variant?.sku || '').trim();
      const articleCode = articleCodeFromSku(sku);
      const pack = packSizeOf(sku, productName);
      const key = articleCode ? `${articleCode}|x${pack}` : `product:${productId}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          id: articleCode ? key : `product:${productId}`,
          productId,
          pack,
          names: new Map(),
          articleCode: articleCode || sku,
          brand,
          image,
          url,
          stock: 0,
          stockKnown: false,
          transfer: [],
          card: [],
          compareAt: [],
          skus: [],
          barcodes: [],
          variantCount: 0,
          variants: [],
        };
        groups.set(key, group);
      }

      group.names.set(productName, (group.names.get(productName) || 0) + 1);
      group.variantCount += 1;
      if (!group.brand && brand) group.brand = brand;
      if (!group.image && image) group.image = image;
      if (!group.url && url) group.url = url;
      if (sku && !group.skus.includes(sku)) group.skus.push(sku);

      // El EAN sale del inventario, no de Tienda Nube.
      const barcodeRaw = localBarcodes
        ? localBarcodes.byTnVariant.get(String(variant.id)) || (sku ? localBarcodes.bySku.get(normalizeCode(sku)) : '') || ''
        : String(variant?.barcode || '').trim();
      if (barcodeRaw && barcodeRaw !== sku && !group.barcodes.includes(barcodeRaw)) {
        group.barcodes.push(barcodeRaw);
      }

      const stockRaw = variant?.stock;
      let variantStock: number | null = null;
      if (stockRaw != null && stockRaw !== '' && Number.isFinite(Number(stockRaw))) {
        group.stockKnown = true;
        variantStock = Math.max(0, Math.trunc(Number(stockRaw)));
        group.stock += variantStock;
      }

      const { selling, compareAt } = resolveVariantPrices(variant);
      const transfer = applyPaymentDiscount(selling, discounts.transfer);
      const card = applyPaymentDiscount(selling, discounts.card);
      const values = Array.isArray(variant?.values) ? variant.values : [];
      const label = values.map((v: unknown) => lang(v).trim()).filter(Boolean).join(' · ');
      group.variants.push({
        tnVariantId: String(variant.id),
        sku,
        barcode: barcodeRaw || null,
        label: label || sku || 'Única',
        stock: variantStock,
        priceTransfer: transfer,
        priceCard: card,
      });
      if (transfer != null) group.transfer.push(transfer);
      if (card != null) group.card.push(card);
      if (compareAt != null) group.compareAt.push(compareAt);
    }
  }

  const items: ShowroomPriceItem[] = [];
  for (const group of groups.values()) {
    const transfer = span(group.transfer);
    const card = span(group.card);
    const compare = span(group.compareAt);
    const sellingTop = Math.max(transfer.max ?? transfer.min ?? 0, card.max ?? card.min ?? 0);
    const compareAtPrice =
      compare.min != null && compare.max == null && compare.min > sellingTop + 0.009 ? compare.min : null;
    let name = preferredName(group.names);
    if (group.pack !== '1' && !new RegExp(`pack\\s*x\\s*${group.pack}\\b`, 'i').test(name)) {
      name = `${name} · Pack x${group.pack}`;
    }
    const searchText = [group.articleCode, name, ...group.names.keys(), ...group.skus, ...group.barcodes].join(' ');

    items.push({
      id: group.id,
      productId: group.productId,
      name,
      articleCode: group.articleCode,
      barcode: group.barcodes.length === 1 ? group.barcodes[0] : null,
      brand: group.brand,
      image: group.image,
      stock: group.stockKnown ? group.stock : null,
      variantCount: group.variantCount,
      searchText,
      priceTransfer: transfer.min,
      priceTransferMax: transfer.max,
      priceCard: card.min,
      priceCardMax: card.max,
      compareAtPrice,
      url: group.url,
      variants: group.variants,
    });
  }

  items.sort((a, b) => {
    const codeA = a.articleCode || '\uffff';
    const codeB = b.articleCode || '\uffff';
    const byCode = codeA.localeCompare(codeB, 'es', { numeric: true, sensitivity: 'base' });
    if (byCode !== 0) return byCode;
    return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
  });
  return items;
}

async function fetchLocalBarcodes(): Promise<LocalBarcodes> {
  const rows = (await dbQuery(
    `SELECT pv.barcode, pv.sku, pv.external_sku, pv.tienda_nube_variant_id
     FROM product_variants pv
     WHERE pv.barcode IS NOT NULL AND TRIM(pv.barcode) <> ''`
  )) as any[];
  const byTnVariant = new Map<string, string>();
  const bySku = new Map<string, string>();
  for (const row of rows || []) {
    const barcode = String(row.barcode || '').trim();
    if (!barcode) continue;
    const tnId = row.tienda_nube_variant_id != null ? String(row.tienda_nube_variant_id).trim() : '';
    if (tnId && !byTnVariant.has(tnId)) byTnVariant.set(tnId, barcode);
    for (const raw of [row.sku, row.external_sku]) {
      const key = normalizeCode(String(raw || ''));
      if (key && !bySku.has(key)) bySku.set(key, barcode);
    }
  }
  return { byTnVariant, bySku };
}

async function compute(): Promise<ShowroomPriceList> {
  const { accessToken, storeId } = await getTiendaNubeIntegration();
  const [products, storeBase] = await Promise.all([
    fetchPublishedProducts(storeId, accessToken),
    fetchStoreBase(storeId, accessToken),
  ]);

  const sample = products.find((product) => productUrl(product, storeBase));
  const discounts = await fetchPaymentDiscounts(sample ? productUrl(sample, storeBase) || '' : '');
  const localBarcodes = await fetchLocalBarcodes();
  const items = mapShowroomItems(products, storeBase, discounts, localBarcodes);

  return {
    generatedAt: new Date().toISOString(),
    productCount: items.length,
    transferDiscountPercent: discounts.transfer,
    cardDiscountPercent: discounts.card,
    items,
  };
}

export async function buildShowroomPriceList(opts?: { refresh?: boolean }): Promise<ShowroomPriceList> {
  if (opts?.refresh) cache = null;
  if (!opts?.refresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.data;
  if (!opts?.refresh && inflight) return inflight;

  let run!: Promise<ShowroomPriceList>;
  run = compute()
    .then((data) => {
      cache = { at: Date.now(), data };
      return data;
    })
    .finally(() => {
      if (inflight === run) inflight = null;
    });

  inflight = run;
  return run;
}

function normalizeCode(value: string): string {
  return value.toLowerCase().replace(/[\s-]/g, '');
}

function eanCandidates(raw: string): string[] {
  const digits = String(raw || '').replace(/\D/g, '');
  const out = new Set<string>();
  if (digits) out.add(digits);
  if (digits.length === 13 && digits.startsWith('0')) out.add(digits.slice(1));
  if (digits.length === 12) out.add(`0${digits}`);
  return [...out];
}

export type LocalVariant = {
  variantId: string;
  productId: string;
  productName: string;
  productSku: string;
  sku: string;
  barcode: string | null;
  tnVariantId: string | null;
  label: string;
  stock: number;
};

const LOCAL_VARIANT_SELECT = `
  SELECT pv.id AS variant_id, pc.product_id, p.name AS product_name, p.sku AS product_sku,
         pv.sku, pv.barcode, pv.tienda_nube_variant_id, c.name AS color_name, s.size_code,
         COALESCE(st.stock, 0) AS stock
  FROM product_variants pv
  JOIN product_colors pc ON pc.id = pv.product_color_id
  JOIN products p ON p.id = pc.product_id
  LEFT JOIN colors c ON c.id = pc.color_id
  LEFT JOIN sizes s ON s.id = pv.size_id
  LEFT JOIN stocks st ON st.variant_id = pv.id`;

function toLocalVariant(row: any): LocalVariant {
  return {
    variantId: String(row.variant_id),
    productId: String(row.product_id),
    productName: String(row.product_name || '').trim(),
    productSku: String(row.product_sku || '').trim(),
    sku: String(row.sku || '').trim(),
    barcode: row.barcode ? String(row.barcode).trim() : null,
    tnVariantId: row.tienda_nube_variant_id != null ? String(row.tienda_nube_variant_id).trim() || null : null,
    label: [row.color_name, row.size_code].map((v) => String(v || '').trim()).filter(Boolean).join(' · '),
    stock: Math.max(0, Math.trunc(Number(row.stock) || 0)),
  };
}

export async function findLocalVariantById(variantId: string): Promise<LocalVariant | null> {
  const rows = (await dbQuery(`${LOCAL_VARIANT_SELECT} WHERE pv.id = ? LIMIT 1`, [variantId])) as any[];
  return rows?.[0] ? toLocalVariant(rows[0]) : null;
}

/** Fila y variante de Tienda Nube que corresponden a una variante del inventario. */
function matchTnVariant(
  list: ShowroomPriceList,
  local: LocalVariant
): { item: ShowroomPriceItem; variant: ShowroomVariantStock } | null {
  const localSku = normalizeCode(local.sku);
  for (const item of list.items) {
    const variant = (item.variants || []).find(
      (v) =>
        (local.tnVariantId && v.tnVariantId === local.tnVariantId) ||
        (localSku && v.sku && normalizeCode(v.sku) === localSku)
    );
    if (variant) return { item, variant };
  }
  return null;
}

/** Precios de Tienda Nube (transferencia y tarjeta) de una variante del inventario. */
export async function tnPricesForLocalVariant(
  local: LocalVariant
): Promise<{ priceTransfer: number | null; priceCard: number | null; name: string | null }> {
  const list = await buildShowroomPriceList();
  const hit = matchTnVariant(list, local);
  return {
    priceTransfer: hit?.variant.priceTransfer ?? null,
    priceCard: hit?.variant.priceCard ?? null,
    name: hit?.item.name ?? null,
  };
}

/** Busca el EAN escaneado en el inventario propio. */
async function findLocalVariantByEan(code: string): Promise<LocalVariant | null> {
  const codes = eanCandidates(code);
  if (!codes.length) return null;
  const rows = (await dbQuery(
    `${LOCAL_VARIANT_SELECT} WHERE pv.barcode IN (${codes.map(() => '?').join(',')}) LIMIT 1`,
    codes
  )) as any[];
  return rows?.[0] ? toLocalVariant(rows[0]) : null;
}

async function localSiblings(productId: string): Promise<LocalVariant[]> {
  const rows = (await dbQuery(
    `${LOCAL_VARIANT_SELECT} WHERE pc.product_id = ? AND COALESCE(pv.inventory_hidden, 0) = 0
     ORDER BY c.name, s.size_code`,
    [productId]
  )) as any[];
  return (rows || []).map(toLocalVariant);
}

/**
 * Busca un producto por EAN (en el inventario propio), SKU o código de artículo, y le pone
 * los precios de Tienda Nube. El stock que se muestra es el del inventario.
 */
export async function lookupShowroomPriceByCode(
  code: string,
  opts?: { variantId?: string }
): Promise<ShowroomPriceItem | null> {
  const list = await buildShowroomPriceList();
  const query = normalizeCode(code);
  if (!query && !opts?.variantId) return null;

  const local = opts?.variantId ? await findLocalVariantById(opts.variantId) : await findLocalVariantByEan(code);
  if (opts?.variantId && !local) return null;
  if (local) {
    const hit = matchTnVariant(list, local);
    const item = hit?.item;
    const tnVariant = hit?.variant;

    const siblings = await localSiblings(local.productId);
    const priceByTn = new Map((item?.variants || []).map((v) => [v.tnVariantId || '', v]));
    const toStock = (v: LocalVariant): ShowroomVariantStock => {
      const tn = v.tnVariantId ? priceByTn.get(v.tnVariantId) : undefined;
      return {
        variantId: v.variantId,
        tnVariantId: v.tnVariantId,
        sku: v.sku,
        barcode: v.barcode,
        label: v.label || v.sku || 'Única',
        stock: v.stock,
        priceTransfer: tn?.priceTransfer ?? null,
        priceCard: tn?.priceCard ?? null,
      };
    };
    const variants = siblings.length ? siblings.map(toStock) : [toStock(local)];
    const matchedVariant: ShowroomVariantStock = {
      ...toStock(local),
      priceTransfer: tnVariant?.priceTransfer ?? null,
      priceCard: tnVariant?.priceCard ?? null,
    };
    const totalStock = variants.reduce((sum, v) => sum + (v.stock || 0), 0);

    if (item) {
      return {
        ...item,
        barcode: local.barcode,
        // Precio exacto de la variante escaneada, si Tienda Nube la tiene.
        priceTransfer: tnVariant?.priceTransfer ?? item.priceTransfer,
        priceTransferMax: tnVariant?.priceTransfer != null ? null : item.priceTransferMax,
        priceCard: tnVariant?.priceCard ?? item.priceCard,
        priceCardMax: tnVariant?.priceCard != null ? null : item.priceCardMax,
        stock: totalStock,
        variantCount: variants.length,
        variants,
        matchedVariant,
      };
    }

    // Está en el inventario pero no publicado en Tienda Nube: sin precio, con stock.
    return {
      id: `local:${local.variantId}`,
      productId: 0,
      name: local.productName || local.sku,
      articleCode: articleCodeFromSku(local.sku) || local.productSku || local.sku,
      barcode: local.barcode,
      brand: null,
      image: null,
      stock: totalStock,
      variantCount: variants.length,
      searchText: '',
      priceTransfer: null,
      priceTransferMax: null,
      priceCard: null,
      priceCardMax: null,
      compareAtPrice: null,
      url: null,
      variants,
      matchedVariant,
    };
  }

  // Primero la variante exacta (EAN o SKU escaneado), para mostrar el stock de ese talle/color.
  for (const item of list.items) {
    const variant = (item.variants || []).find(
      (v) => (v.barcode && normalizeCode(v.barcode) === query) || (v.sku && normalizeCode(v.sku) === query)
    );
    if (variant) return { ...item, matchedVariant: variant };
  }

  for (const item of list.items) {
    if (item.barcode && normalizeCode(item.barcode) === query) return item;
    if (normalizeCode(item.articleCode) === query) return item;
    const haystack = normalizeCode(item.searchText);
    if (haystack.includes(query)) return item;
  }
  return null;
}
