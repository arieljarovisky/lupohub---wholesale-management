/** Costo de mercadería a partir del FOB en USD de catalogo.lupo.ar. */

/** Gastos de importación sobre el FOB, en %. Se cambia con LUPOHUB_IMPORT_COST_PERCENT. */
export function importCostPercent(raw: string | undefined = process.env.LUPOHUB_IMPORT_COST_PERCENT): number {
  const n = Number(raw);
  return raw != null && raw.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : 15;
}

type Entry = { variant: string; usd: number };
export type CatalogCostIndex = { byCode: Map<string, number>; byModel: Map<string, Entry[]> };

/** 00523-088 → { model: '00523', variant: '88' } */
export function parseCatalogCode(code: unknown): { model: string; variant: string } | null {
  const m = /^(\d{4,5})-(\d{2,3})$/.exec(String(code ?? '').trim());
  if (!m) return null;
  return { model: m[1].padStart(5, '0'), variant: m[2].slice(-2) };
}

/**
 * Artículo (modelo de 5 dígitos + variante de 2) de un SKU de LupoHub, Mercado Libre o Tienda Nube.
 * Los de 13 dígitos son artículo + talle + color, y a veces llegan sin los ceros de adelante.
 */
export function articleOfSku(sku: unknown): { model: string; variant: string } | null {
  const raw = String(sku ?? '').trim().split(/[-\s]/)[0];
  if (!/^\d{4,13}$/.test(raw)) return null;
  let code: string;
  if (raw.length >= 10) code = raw.padStart(13, '0').slice(0, 7);
  else if (raw.length === 8 && raw.startsWith('0')) code = raw.slice(-7);
  else if (raw.length === 6 || raw.length === 7) code = raw.padStart(7, '0');
  else if (raw.length <= 5) return { model: raw.padStart(5, '0'), variant: '' };
  else return null;
  return { model: code.slice(0, 5), variant: code.slice(5) };
}

export function buildCatalogCostIndex(rows: Array<{ code: unknown; fobUsd: unknown }>): CatalogCostIndex {
  const byCode = new Map<string, number>();
  const byModel = new Map<string, Entry[]>();
  for (const r of rows) {
    const art = parseCatalogCode(r.code);
    const usd = Number(r.fobUsd);
    if (!art || !Number.isFinite(usd) || usd <= 0) continue;
    const key = art.model + art.variant;
    if (byCode.has(key)) continue;
    byCode.set(key, usd);
    byModel.set(art.model, [...(byModel.get(art.model) || []), { variant: art.variant, usd }]);
  }
  return { byCode, byModel };
}

/** Las variantes 87, 88 y 89 de Lupo son packs. */
const isPackVariant = (v: string) => /^8[789]$/.test(v);

/** FOB en USD de un SKU: el artículo exacto o, si no está, otra variante del mismo modelo (la más cara). */
export function catalogFobUsd(index: CatalogCostIndex, sku: unknown): number | null {
  const art = articleOfSku(sku);
  if (!art) return null;
  const exact = art.variant ? index.byCode.get(art.model + art.variant) : undefined;
  if (exact != null) return exact;
  const same = (index.byModel.get(art.model) || []).filter(
    (e) => isPackVariant(e.variant) === isPackVariant(art.variant)
  );
  return same.length > 0 ? Math.max(...same.map((e) => e.usd)) : null;
}

/** Unidades que ya trae el costo del artículo (88 = pack x2, 89 = pack x3). */
export function packOfSku(sku: unknown): number {
  const variant = articleOfSku(sku)?.variant;
  return variant === '88' ? 2 : variant === '89' ? 3 : 1;
}

/** Cuántas veces hay que contar el costo al vender una publicación «Pack xN». */
export function packMultiplier(titlePack: number | null, sku: unknown): number {
  return Math.max(1, (titlePack || 1) / packOfSku(sku));
}

/** Factor para llevar una lista FOB vieja en pesos a los valores del catálogo de hoy (mediana). */
export function medianRatio(pairs: Array<{ current: number; old: number }>): number {
  const r = pairs
    .filter((p) => p.current > 0 && p.old > 0)
    .map((p) => p.current / p.old)
    .sort((a, b) => a - b);
  return r.length > 0 ? r[Math.floor(r.length / 2)] : 1;
}

/** Costo total estimando lo que no tiene FOB con la misma proporción costo/venta del resto. */
export function cogsWithEstimate(cogs: number, salesWithFob: number, salesTotal: number): number {
  if (salesWithFob <= 0) return cogs;
  return cogs * Math.max(1, salesTotal / salesWithFob);
}

/** IVA a pagar por ventas con IVA incluido, descontando el IVA de los cargos (también con IVA). */
export function ivaToPay(salesWithIva: number, chargesWithIva: number): number {
  return Math.max(0, Math.round((((salesWithIva - chargesWithIva) * 21) / 121) * 100) / 100);
}

export type PaymentRow = { grossAmount: number; feeAmount: number; dateTime: string };

/**
 * Comisión real de cada orden buscando su cobro en Mercado Pago: mismo importe y hasta 4 días de diferencia.
 * Lo que no aparece se estima con la tasa promedio del resto. null si no se encontró ninguno.
 */
export function matchPaymentFees(
  orders: Array<{ total: number; createdAt: string }>,
  payments: PaymentRow[]
): { fees: number; matched: number; estimated: number } | null {
  const pool = new Map<number, PaymentRow[]>();
  const cents = (n: number) => Math.round(n * 100);
  for (const p of payments) pool.set(cents(p.grossAmount), [...(pool.get(cents(p.grossAmount)) || []), p]);
  let fees = 0;
  let matchedSales = 0;
  let matched = 0;
  let missingSales = 0;
  for (const o of orders) {
    const list = pool.get(cents(o.total)) || [];
    const t = Date.parse(o.createdAt);
    const i = list.findIndex((p) => Math.abs(Date.parse(p.dateTime) - t) < 4 * 86400000);
    if (i < 0) {
      missingSales += o.total;
      continue;
    }
    fees += list[i].feeAmount;
    matchedSales += o.total;
    matched += 1;
    list.splice(i, 1);
  }
  if (matched === 0 || matchedSales <= 0) return null;
  fees += (fees / matchedSales) * missingSales;
  return { fees: Math.round(fees * 100) / 100, matched, estimated: orders.length - matched };
}
