/** Los costos de Product Ads que informa la API vienen sin IVA; el resto de los cargos lo incluye. */
export const ML_ADS_IVA = 1.21;

type Obj = Record<string, unknown>;

function amount(v: unknown): number | null {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Cargo por venta real de una línea (`sale_fee` es por unidad). null si ML no lo informa. */
export function saleFeeOfLine(orderItem: Obj): number | null {
  const fee = amount(orderItem.sale_fee);
  return fee == null ? null : fee * Math.max(0, Number(orderItem.quantity) || 0);
}

/** Lo que pagó el vendedor por el envío, según /shipments/{id}/costs. null si no viene el dato. */
export function sellerShippingCost(costs: unknown): number | null {
  const senders = (costs as Obj | null)?.senders;
  if (!Array.isArray(senders)) return null;
  return senders.reduce((s: number, x: Obj) => s + (amount(x?.cost) ?? 0), 0);
}

/** Total de envíos: lo leído más un promedio para los que todavía no se pudieron leer. */
export function totalWithEstimate(known: number[], missing: number): number {
  const sum = known.reduce((s, x) => s + x, 0);
  const avg = known.length > 0 ? sum / known.length : 0;
  return Math.round((sum + avg * missing) * 100) / 100;
}
