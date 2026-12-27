import axios from 'axios';
import {
  buildCatalogMatcher,
  CatalogMatcher,
  LUPO_CATALOG_SOURCES,
  matchCurrentCatalog
} from '../data/lupoCurrentCatalog';

/**
 * Artículos vigentes en Lupo Brasil, leídos de la API de catalogo.lupo.ar.
 * Lo que no está en esa lista se considera discontinuado y no se sugiere pedir.
 * Si la API no responde, se usa la última respuesta buena y, si nunca hubo una,
 * la lista fija de data/lupoCurrentCatalog.ts.
 */

const DEFAULT_URL = 'https://catalogo.lupo.ar/api/v1/brasil/products?origin=brasil';
const CACHE_MS = 60 * 60 * 1000;
const RETRY_AFTER_ERROR_MS = 5 * 60 * 1000;

export type LupoCatalogSource = {
  match: CatalogMatcher;
  sources: string[];
  origin: 'api' | 'static';
  generatedAt: string | null;
  articles: number;
  /** FOB en USD por código, para calcular el costo. */
  fobRows: Array<{ code: string; fobUsd: number }>;
};

type ApiProduct = { code?: unknown; catalog?: unknown; fobUsd?: unknown };
type ApiResponse = {
  generatedAt?: unknown;
  catalogs?: Array<{ catalog?: unknown; count?: unknown }>;
  products?: ApiProduct[];
};

const STATIC_SOURCE: LupoCatalogSource = {
  match: matchCurrentCatalog,
  sources: [...LUPO_CATALOG_SOURCES],
  origin: 'static',
  generatedAt: null,
  articles: 0,
  fobRows: []
};

let cached: LupoCatalogSource | null = null;
let cachedAt = 0;
let lastErrorAt = 0;
let inflight: Promise<LupoCatalogSource> | null = null;

async function fetchFromApi(): Promise<LupoCatalogSource> {
  const apiKey = String(process.env.CATALOGO_LUPO_API_KEY || '').trim();
  if (!apiKey) throw new Error('Falta CATALOGO_LUPO_API_KEY');
  const url = String(process.env.CATALOGO_LUPO_BRASIL_URL || '').trim() || DEFAULT_URL;

  const res = await axios.get<ApiResponse>(url, {
    headers: { 'x-api-key': apiKey, Accept: 'application/json' },
    timeout: 20000
  });
  const products = Array.isArray(res.data?.products) ? res.data.products : [];
  const rows = products
    .map((p) => ({ code: String(p.code ?? '').trim(), catalog: String(p.catalog ?? '').trim() || 'Brasil' }))
    .filter((r) => r.code);
  if (!rows.length) throw new Error('La API del catálogo no devolvió productos');

  const catalogs = Array.isArray(res.data?.catalogs) ? res.data.catalogs : [];
  const sources = catalogs.map((c) => String(c.catalog ?? '').trim()).filter(Boolean);

  return {
    match: buildCatalogMatcher(rows),
    sources: sources.length ? sources : Array.from(new Set(rows.map((r) => r.catalog))),
    origin: 'api',
    generatedAt: typeof res.data?.generatedAt === 'string' ? res.data.generatedAt : null,
    articles: new Set(rows.map((r) => r.code)).size,
    fobRows: products
      .filter((p) => p.fobUsd != null && Number(p.fobUsd) > 0)
      .map((p) => ({ code: String(p.code ?? '').trim(), fobUsd: Number(p.fobUsd) }))
  };
}

export async function getLupoBrasilCatalog(options: { force?: boolean } = {}): Promise<LupoCatalogSource> {
  const now = Date.now();
  if (!options.force && cached && now - cachedAt < CACHE_MS) return cached;
  if (!options.force && lastErrorAt && now - lastErrorAt < RETRY_AFTER_ERROR_MS) return cached ?? STATIC_SOURCE;
  if (inflight) return inflight;

  inflight = fetchFromApi()
    .then((src) => {
      cached = src;
      cachedAt = Date.now();
      lastErrorAt = 0;
      return src;
    })
    .catch((err) => {
      lastErrorAt = Date.now();
      console.warn('[lupo-brasil-catalog] No se pudo leer la API del catálogo:', (err as Error)?.message || err);
      return cached ?? STATIC_SOURCE;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
