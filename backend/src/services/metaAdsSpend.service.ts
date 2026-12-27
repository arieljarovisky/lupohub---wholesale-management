import axios from 'axios';
import { getMetaAdsConfig } from './adsIntegrations.service';
import { convertDailySpendToArs, type DailySpend, type DollarQuote } from '../utils/metaAdsSpendMath';

const GRAPH_VERSION = 'v21.0';
const QUOTES_URL = 'https://api.argentinadatos.com/v1/cotizaciones/dolares/oficial';
const QUOTES_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 15000;

let quotesCache: { at: number; quotes: DollarQuote[] } | null = null;

async function getOfficialDollarQuotes(): Promise<DollarQuote[]> {
  if (quotesCache && Date.now() - quotesCache.at < QUOTES_TTL_MS) return quotesCache.quotes;
  const res = await axios.get(QUOTES_URL, { timeout: TIMEOUT_MS });
  const quotes = (Array.isArray(res.data) ? res.data : []) as DollarQuote[];
  if (quotes.length === 0) throw new Error('No se pudo leer la cotización del dólar');
  quotesCache = { at: Date.now(), quotes };
  return quotes;
}

/** Dólar oficial (venta) de una fecha, o el último anterior si ese día no cotizó. */
export async function getOfficialDollarRate(date: string): Promise<number> {
  return convertDailySpendToArs([{ date, spend: 1 }], await getOfficialDollarQuotes());
}

export type MetaAdsSpend = { currency: string; spend: number; spendArs: number };

/** Lo gastado en la cuenta publicitaria de Meta entre from y to, en su moneda y en pesos. */
export async function fetchMetaAdsSpendArs(from: string, to: string): Promise<MetaAdsSpend> {
  const config = await getMetaAdsConfig();
  if (!config) throw new Error('Meta Ads no está configurado');

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/act_${config.accountId}/insights`;
  const days: DailySpend[] = [];
  let currency = '';
  let after: string | undefined;
  do {
    const res = await axios.get(url, {
      params: {
        access_token: config.accessToken,
        level: 'account',
        fields: 'spend,account_currency',
        time_increment: 1,
        time_range: JSON.stringify({ since: from, until: to }),
        limit: 500,
        ...(after ? { after } : {}),
      },
      validateStatus: () => true,
      timeout: TIMEOUT_MS,
    });
    if (res.status !== 200) {
      throw new Error(res.data?.error?.message || `Meta respondió ${res.status}`);
    }
    for (const row of Array.isArray(res.data?.data) ? res.data.data : []) {
      currency = currency || String(row.account_currency || '');
      days.push({ date: String(row.date_start || ''), spend: Number(row.spend) || 0 });
    }
    after = res.data?.paging?.next ? res.data?.paging?.cursors?.after : undefined;
  } while (after);

  const spend = Math.round(days.reduce((s, d) => s + d.spend, 0) * 100) / 100;
  if (spend === 0) return { currency: currency || 'USD', spend: 0, spendArs: 0 };
  if (currency === 'ARS') return { currency, spend, spendArs: spend };
  if (currency !== 'USD') throw new Error(`Moneda de Meta no contemplada: ${currency || 'sin dato'}`);
  return { currency, spend, spendArs: convertDailySpendToArs(days, await getOfficialDollarQuotes()) };
}
