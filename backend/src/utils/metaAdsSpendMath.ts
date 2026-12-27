export type DailySpend = { date: string; spend: number };
export type DollarQuote = { fecha: string; venta: number };

/** Gasto fijo que se reemplaza por lo gastado de verdad en Meta: el que se llama «Pauta». */
export function isMetaAdsFixedExpense(category: string, description: string | null | undefined): boolean {
  return category === 'marketing' && /^pauta\b/i.test(String(description || '').trim());
}

/** Fecha de hoy en Argentina (YYYY-MM-DD). */
export function todayInArgentina(now: Date = new Date()): string {
  return new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Recorta [from, to] a la vigencia del gasto y a hoy. null si no queda ningún día. */
export function clampSpendRange(
  from: string,
  to: string,
  startsFrom: string | null | undefined,
  endsAt: string | null | undefined,
  today: string
): { from: string; to: string } | null {
  const start = startsFrom && startsFrom > from ? startsFrom : from;
  let end = endsAt && endsAt < to ? endsAt : to;
  if (end > today) end = today;
  return start <= end ? { from: start, to: end } : null;
}

/**
 * Pasa a pesos cada día con el dólar oficial (venta) de ese día.
 * Fines de semana y feriados usan la última cotización anterior.
 */
export function convertDailySpendToArs(days: DailySpend[], quotes: DollarQuote[]): number {
  const sorted = quotes
    .filter((q) => q.fecha && Number(q.venta) > 0)
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
  let total = 0;
  for (const day of days) {
    if (!(day.spend > 0)) continue;
    let rate = 0;
    for (const q of sorted) {
      if (q.fecha > day.date) break;
      rate = Number(q.venta);
    }
    if (rate <= 0) throw new Error(`Sin cotización del dólar para ${day.date}`);
    total += day.spend * rate;
  }
  return Math.round(total * 100) / 100;
}
