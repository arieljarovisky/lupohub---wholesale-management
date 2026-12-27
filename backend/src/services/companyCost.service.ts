import { query } from '../database/db';
import { resolveFobPriceList, type FobPriceListInfo } from '../utils/channelMarginUtils';
import { buildCatalogCostIndex, catalogFobUsd, importCostPercent, medianRatio } from '../utils/catalogCostMath';
import { todayInArgentina } from '../utils/metaAdsSpendMath';
import { getLupoBrasilCatalog } from './lupoBrasilCatalog.service';
import { getOfficialDollarRate } from './metaAdsSpend.service';

/**
 * Costo de cada artículo: FOB en USD de catalogo.lupo.ar + gastos de importación, al dólar oficial del cierre del período.
 * Lo que no está en el catálogo usa la lista FOB de LupoHub actualizada a los mismos valores.
 * Si el catálogo o el dólar no responden, queda la lista FOB más los gastos de importación.
 */
export async function loadCatalogCostList(to: string): Promise<FobPriceListInfo> {
  const fobList = await resolveFobPriceList();
  const percent = importCostPercent();
  const uplift = 1 + percent / 100;
  const withImport = (m: Map<string, number>) => new Map([...m].map(([k, v]) => [k, v * uplift] as const));
  const list: FobPriceListInfo = {
    id: fobList.id,
    name: `${fobList.name} + ${percent}%`,
    byProductId: withImport(fobList.byProductId),
    bySku: withImport(fobList.bySku),
  };
  try {
    const today = todayInArgentina();
    const [catalog, dollar] = await Promise.all([
      getLupoBrasilCatalog(),
      getOfficialDollarRate(to < today ? to : today),
    ]);
    const index = buildCatalogCostIndex(catalog.fobRows);
    if (index.byCode.size === 0) return list;
    const rate = dollar * uplift;

    const products = (await query(`SELECT id, sku FROM products`)) as Array<{ id: string; sku: string | null }>;
    const byProductId = new Map<string, number>();
    const pairs: Array<{ current: number; old: number }> = [];
    for (const p of products) {
      const usd = catalogFobUsd(index, p.sku);
      if (usd == null) continue;
      const ars = usd * rate;
      byProductId.set(String(p.id), ars);
      const old = list.byProductId.get(String(p.id));
      if (old) pairs.push({ current: ars, old });
    }
    const factor = medianRatio(pairs);
    for (const [id, price] of list.byProductId) if (!byProductId.has(id)) byProductId.set(id, price * factor);
    const bySku = new Map<string, number>();
    for (const [sku, price] of list.bySku) if (catalogFobUsd(index, sku) == null) bySku.set(sku, price * factor);

    return {
      id: list.id,
      name: `FOB de catalogo.lupo.ar + ${percent}%, dólar a $${Math.round(dollar).toLocaleString('es-AR')}`,
      byProductId,
      bySku,
      lookupSku: (sku) => {
        const usd = catalogFobUsd(index, sku);
        return usd == null ? null : usd * rate;
      },
    };
  } catch (error: unknown) {
    console.warn('[companyCost]', error instanceof Error ? error.message : error);
    return list;
  }
}
