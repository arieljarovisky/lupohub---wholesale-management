import { request } from './httpClient';

export type SyncVariant = {
  variantId: string;
  productId?: string;
  productName: string;
  /** Código del artículo (padre); se usa para abrirlo en Inventario. */
  productSku?: string;
  sku: string;
  color: string;
  size: string;
  stock: number;
};

export type WholesaleOrderRef = {
  orderId: string;
  customer: string | null;
  date: string | null;
  status: string | null;
  notes: string | null;
  /** out = salió en el pedido; back = volvió; none = el movimiento está ligado al pedido pero la cantidad es 0. */
  direction: 'out' | 'back' | 'none';
};

export type ArticleHistory = {
  title: string;
  scope: 'variant' | 'article';
  truncated: boolean;
  movements: Array<{
    id: string;
    what: string;
    type: string;
    change: number;
    stockBefore: number;
    stockAfter: number;
    reference: string;
    actor: string;
    date: string;
    variant: SyncVariant | null;
    wholesale: WholesaleOrderRef | null;
  }>;
  orders: Array<{
    orderId: string;
    customer: string | null;
    date: string | null;
    status: string | null;
    notes: string | null;
    unitsOut: number;
    unitsBack: number;
  }>;
};

/** Lo que se muestra antes de guardar el producto de una venta sin identificar. */
export type LinePreview = {
  /** Otras ventas pendientes de la misma publicación y variante. */
  others: Array<{ lineId: number; orderNumber: string | null; quantity: number; date: string | null }>;
  /** Otros productos que ya están vinculados a esa publicación. */
  linkedTo: string[];
};

export type StockSyncOverview = {
  connections: { mercadolibre: boolean; tiendanube: boolean };
  worker: { alive: boolean };
  queue: { pending: number; failing: number; bulk: number; oldestSeconds: number };
  fullResync: { enabled: boolean; lastAt: string | null };
  ordersCheck: { lastAt: string | null; errors: string[] };
  failing: Array<{
    variant: SyncVariant;
    attempts: number;
    nextTryAt: string;
    /** stale = vínculo viejo: apunta a algo que ya no existe, pero el producto tiene otra publicación que anda bien. */
    targets: Array<{ label: string; error: string; stale?: boolean }>;
    error: string;
  }>;
  unmatched: Array<{
    lineId: number;
    platform: 'tiendanube' | 'mercadolibre';
    platformName: string;
    orderId: string;
    orderNumber: string | null;
    buyer: string | null;
    title: string;
    reason: string;
    sku: string;
    quantity: number;
    date: string;
  }>;
  alerts: Array<{
    id: string;
    kind: string;
    message: string;
    reference: string | null;
    date: string;
    variant: SyncVariant | null;
  }>;
  recent: Array<{
    id: string;
    what: string;
    type: string;
    change: number;
    stockAfter: number;
    reference: string;
    /** Quién hizo el ajuste, si el movimiento es manual. */
    actor?: string;
    date: string;
    variant: SyncVariant | null;
    wholesale?: WholesaleOrderRef | null;
  }>;
};

type Msg = { message: string };

export type RemoteOption = {
  id: string;
  label: string;
  sku: string;
  stock: number | null;
  suggested: boolean;
  usedBy: string[];
};

export type VariantLink = {
  key: string;
  platform: 'mercadolibre' | 'tiendanube';
  label: string;
  productId: string;
  externalVariantId: string;
  isBundle: boolean;
  ok: boolean | null;
  error: string | null;
  canFix: boolean;
  remoteTitle: string | null;
  remoteError: string | null;
  options: RemoteOption[];
};

/** Ventas Full que se habían descontado del stock propio. */
export type FullRecoveryItem = {
  variant: SyncVariant;
  /** El stock se cargó a mano o por planilla después de estas ventas. */
  recounted: boolean;
  units: number;
  oversold: number;
  sales: number;
};
export type FullRecovery = {
  scan: { running: boolean; total: number; done: number; failed: number; finishedAt: string | null };
  items: FullRecoveryItem[];
};

export const stockSyncApi = {
  overview: () => request<StockSyncOverview>('/stock-sync/overview'),
  searchVariants: (q: string) =>
    request<{ items: SyncVariant[] }>(`/stock-sync/variants?q=${encodeURIComponent(q)}`).then((r) => r.items),
  history: (params: { variantId?: string; productId?: string }) => {
    const q = new URLSearchParams();
    if (params.variantId) q.set('variantId', params.variantId);
    if (params.productId) q.set('productId', params.productId);
    return request<ArticleHistory>(`/stock-sync/history?${q.toString()}`);
  },
  resyncAll: () => request<Msg & { queued: number }>('/stock-sync/resync-all', 'POST', {}),
  retryAll: () => request<Msg>('/stock-sync/retry-all', 'POST', {}),
  retryOne: (variantId: string) => request<Msg>(`/stock-sync/retry/${encodeURIComponent(variantId)}`, 'POST', {}),
  previewLine: (lineId: number, variantId: string) =>
    request<LinePreview>(`/stock-sync/unmatched/${lineId}/preview?variantId=${encodeURIComponent(variantId)}`, 'GET'),
  resolveLine: (
    lineId: number,
    variantId: string,
    pack: number,
    remember: boolean,
    opts: { alsoLineIds?: number[]; replaceLink?: boolean } = {}
  ) => request<Msg & { ok: boolean }>(`/stock-sync/unmatched/${lineId}/resolve`, 'POST', { variantId, pack, remember, ...opts }),
  dismissLine: (lineId: number) => request<Msg>(`/stock-sync/unmatched/${lineId}/dismiss`, 'POST', {}),
  dismissAlert: (id: string) => request<{ ok: boolean }>(`/stock-sync/alerts/${encodeURIComponent(id)}/dismiss`, 'POST', {}),
  dismissAllAlerts: () => request<{ ok: boolean }>('/stock-sync/alerts/dismiss-all', 'POST', {}),
  checkOrders: () => request<Msg>('/stock-sync/check-orders', 'POST', {}, undefined, 120000),
  links: (variantId: string) =>
    request<{ links: VariantLink[] }>(`/stock-sync/links/${encodeURIComponent(variantId)}`, 'GET', undefined, undefined, 60000).then((r) => r.links),
  fixLink: (variantId: string, key: string, externalVariantId: string) =>
    request<Msg>(`/stock-sync/links/${encodeURIComponent(variantId)}/fix`, 'POST', { key, externalVariantId }),
  cleanupStaleLinks: () => request<Msg & { removed: number }>('/stock-sync/links/cleanup-stale', 'POST', {}, undefined, 120000),
  removeLink: (variantId: string, key: string) =>
    request<Msg>(`/stock-sync/links/${encodeURIComponent(variantId)}/remove`, 'POST', { key }),
  fullRecovery: () => request<FullRecovery>('/stock-sync/full-recovery', 'GET', undefined, undefined, 60000),
  scanFullRecovery: () => request<{ ok: boolean }>('/stock-sync/full-recovery/scan', 'POST', {}, undefined, 60000),
  applyFullRecovery: (items: FullRecoveryItem[]) =>
    request<Msg>(
      '/stock-sync/full-recovery/apply',
      'POST',
      { items: items.map((i) => ({ variantId: i.variant.variantId, recounted: i.recounted, units: i.units })) },
      undefined,
      120000
    ),
  reprocessOrder: (platform: 'tiendanube' | 'mercadolibre', orderId: string) =>
    request<Msg & { state: string }>('/stock-sync/reprocess-order', 'POST', { platform, orderId }, undefined, 60000),
};
