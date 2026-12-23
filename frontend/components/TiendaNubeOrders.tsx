import React, { useState, useEffect, useRef } from 'react';
import { RefreshCw, Package, User, MapPin, Truck, ChevronLeft, ChevronRight, Loader2, Calendar, Search, X, Clock, CheckCircle, XCircle, ChevronDown, FileText, Download, Tag, Repeat } from 'lucide-react';
import { TiendaNubeLogo } from './ChannelLogos';
import { api } from '../services/api';
import { getRemitente } from '../services/apiIntegration';
import { openExternalInvoicePdf } from '../utils/externalInvoicePdf';
import { buildTiendaNubeExpressLabelHtml, buildTiendaNubeExpressLabelInnerHtml, buildTiendaNubeExpressLabelsBulkHtml, EXPRESS_LABEL_CSS } from '../utils/tiendaNubeExpressLabelHtml';
import { formatDateAr, formatDateTimeAr, todayYmdArgentina, ymdArgentina } from '../utils/formatDate';
import UrbanCityExchangeModal from './UrbanCityExchangeModal';

const EXPRESS_TRACKING_STATUS_OPTIONS = [
  { value: 'pending', label: 'Pendiente' },
  { value: 'preparing', label: 'En preparación' },
  { value: 'shipped', label: 'En camino' },
  { value: 'delivered', label: 'Entregado' },
  { value: 'cancelled', label: 'Cancelado' },
] as const;

type ExpressTrackingStatus = typeof EXPRESS_TRACKING_STATUS_OPTIONS[number]['value'];

const expressTrackingStatusLabel = (status?: string | null): string =>
  EXPRESS_TRACKING_STATUS_OPTIONS.find((o) => o.value === status)?.label || status || '—';

interface TiendaNubeOrder {
  id: number;
  number: number;
  status: string;
  paymentStatus: string;
  paymentStatusRaw?: string | null;
  isPaid?: boolean;
  hasPartialRefund?: boolean;
  originalTotal?: number;
  billableTotal?: number;
  shippingStatus: string;
  shippingMethod?: string;
  hasExpressShipping?: boolean;
  trackingCode?: string | null;
  trackingAssignedAt?: string | null;
  trackingStatus?: ExpressTrackingStatus | string | null;
  trackingStatusUpdatedAt?: string | null;
  total: string;
  currency: string;
  customer: {
    name: string;
    email: string;
    phone: string;
  };
  products: {
    id: number;
    variantId: number;
    name: string;
    sku: string;
    quantity: number;
    price: string;
  }[];
  shippingAddress: {
    address: string;
    city: string;
    province: string;
    zipcode: string;
    number?: string;
    floor?: string;
    apartment?: string;
    locality?: string;
    country?: string;
    betweenStreets?: string;
  } | null;
  createdAt: string;
  updatedAt: string;
  invoiced?: boolean;
  invoice?: {
    id: string;
    cae: string;
    cbteTipo: number;
    cbteDesde: number;
    createdAt?: string;
  };
}

const TiendaNubeOrders: React.FC = () => {
  const todayIso = todayYmdArgentina();
  const [orders, setOrders] = useState<TiendaNubeOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [filterStatus, setFilterStatus] = useState<string>('');
  const [showAllOrders, setShowAllOrders] = useState(true); // por defecto: todos los pedidos
  const [onlyUnpaid, setOnlyUnpaid] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedOrder, setExpandedOrder] = useState<number | null>(null);
  const [dateFrom, setDateFrom] = useState<string>(todayIso);
  const [dateTo, setDateTo] = useState<string>(todayIso);
  const [selectedOrderIds, setSelectedOrderIds] = useState<number[]>([]);
  const [bulkInvoicing, setBulkInvoicing] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{
    processed: number;
    total: number;
    chunksDone: number;
    chunksTotal: number;
  } | null>(null);
  const [selectingAllFiltered, setSelectingAllFiltered] = useState(false);
  const [bulkCbteTipo, setBulkCbteTipo] = useState<'auto' | 'A' | 'B' | 'C'>('auto');
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);
  const [assigningTrackingOrderId, setAssigningTrackingOrderId] = useState<number | null>(null);
  const [bulkLabelsGenerating, setBulkLabelsGenerating] = useState(false);
  const [bulkLabelsProgress, setBulkLabelsProgress] = useState<{ done: number; total: number } | null>(null);
  const [updatingTrackingStatusOrderId, setUpdatingTrackingStatusOrderId] = useState<number | null>(null);
  const [trackingStatusDrafts, setTrackingStatusDrafts] = useState<Record<number, ExpressTrackingStatus>>({});
  const [exchangeOrder, setExchangeOrder] = useState<TiendaNubeOrder | null>(null);
  const [exchangeCounts, setExchangeCounts] = useState<Record<string, number>>({});
  const [ucSales, setUcSales] = useState<Record<string, any>>({});
  const perPage = 15;

  // Estos filtros se resuelven en el navegador: hay que traer todas las páginas del rango
  // y paginar el resultado ya filtrado; si no, solo se busca dentro de la página actual.
  const search = searchTerm.trim().toLowerCase();
  const loadAll = !!search || onlyUnpaid || !showAllOrders;
  const fetchSeq = useRef(0);

  const fetchOrders = async () => {
    const seq = ++fetchSeq.current;
    setLoading(true);
    try {
      const params: any = {};
      if (filterStatus) params.status = filterStatus;
      if (dateFrom) params.created_at_min = dateFrom;
      if (dateTo) params.created_at_max = dateTo;

      let nextOrders: TiendaNubeOrder[];
      let nextTotal: number;
      if (loadAll) {
        const perPageFetch = 100;
        const byId = new Map<number, TiendaNubeOrder>();
        let expected = 0;
        for (let p = 1; ; p += 1) {
          const res = await api.getTiendaNubeOrders({ ...params, page: p, per_page: perPageFetch });
          if (seq !== fetchSeq.current) return;
          const batch = (res.orders || []) as TiendaNubeOrder[];
          batch.forEach((o) => byId.set(o.id, o));
          if (p === 1) expected = Number(res.total) || 0;
          if (p * perPageFetch >= expected) break;
          if (batch.length === 0) {
            window.alert('No se pudieron cargar todas las órdenes del período. Los resultados pueden estar incompletos; probá Actualizar.');
            break;
          }
        }
        nextOrders = Array.from(byId.values());
        nextTotal = nextOrders.length;
      } else {
        const res = await api.getTiendaNubeOrders({ ...params, page, per_page: perPage });
        if (seq !== fetchSeq.current) return;
        nextOrders = res.orders;
        nextTotal = Number(res.total) || 0;
      }

      setOrders(nextOrders);
      setTotal(nextTotal);
      const ids = new Set(nextOrders.map((o) => o.id));
      setSelectedOrderIds(prev => prev.filter(id => ids.has(id)));
    } catch (error) {
      console.error('Error fetching TN orders:', error);
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  };

  // Con todo cargado, cambiar de página o de texto buscado no requiere volver a pedir datos.
  const serverPage = loadAll ? 0 : page;
  useEffect(() => {
    fetchOrders();
  }, [serverPage, loadAll, filterStatus, dateFrom, dateTo]);

  const statusConfig: Record<string, { label: string; color: string; bg: string; icon: any }> = {
    open: { label: 'Abierta', color: 'text-blue-400', bg: 'bg-blue-500/10 border-blue-500/30', icon: Clock },
    closed: { label: 'Cerrada', color: 'text-green-400', bg: 'bg-green-500/10 border-green-500/30', icon: CheckCircle },
    cancelled: { label: 'Cancelada', color: 'text-red-400', bg: 'bg-red-500/10 border-red-500/30', icon: XCircle },
  };

  const paymentStatusConfig: Record<string, { label: string; color: string; bg: string }> = {
    paid: { label: 'Pagado', color: 'text-green-400', bg: 'bg-green-500/10 border-green-500/30' },
    partially_refunded: { label: 'Reemb. parcial', color: 'text-amber-400', bg: 'bg-amber-500/10 border-amber-500/30' },
    pending: { label: 'Pendiente', color: 'text-yellow-400', bg: 'bg-yellow-500/10 border-yellow-500/30' },
    refunded: { label: 'Reembolsado', color: 'text-red-400', bg: 'bg-red-500/10 border-red-500/30' },
    voided: { label: 'Anulado', color: 'text-slate-400', bg: 'bg-slate-500/10 border-slate-500/30' },
  };

  const shippingStatusConfig: Record<string, { label: string; color: string; bg: string }> = {
    unfulfilled: { label: 'Sin despachar', color: 'text-orange-300', bg: 'bg-orange-500/10 border-orange-500/30' },
    unshipped: { label: 'Sin enviar', color: 'text-orange-300', bg: 'bg-orange-500/10 border-orange-500/30' },
    unpacked: { label: 'En preparación', color: 'text-purple-200', bg: 'bg-purple-600/40 border-purple-500/40' },
    packed: { label: 'Empaquetado', color: 'text-cyan-300', bg: 'bg-cyan-500/10 border-cyan-500/30' },
    shipped: { label: 'Enviado', color: 'text-blue-300', bg: 'bg-blue-500/10 border-blue-500/30' },
    delivered: { label: 'Entregado', color: 'text-green-300', bg: 'bg-green-500/10 border-green-500/30' },
    in_preparation: { label: 'En preparación', color: 'text-purple-200', bg: 'bg-purple-600/40 border-purple-500/40' },
    ready_to_ship: { label: 'Listo para enviar', color: 'text-cyan-300', bg: 'bg-cyan-500/10 border-cyan-500/30' },
  };

  const badgeBase = 'inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-semibold border whitespace-nowrap';

  const totalUnitsForOrder = (order: TiendaNubeOrder): number =>
    (order.products || []).reduce((acc, p) => acc + Math.max(0, Number(p.quantity) || 0), 0);

  const resolveShippingStatus = (raw: string) => {
    const key = raw.toLowerCase().trim().replace(/\s+/g, '_');
    if (shippingStatusConfig[key]) return shippingStatusConfig[key];
    const label = raw.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return { label, color: 'text-slate-300', bg: 'bg-slate-700/40 border-slate-600/40' };
  };

  const shouldShowShippingMethod = (order: TiendaNubeOrder, isExpress: boolean): boolean => {
    const method = (order.shippingMethod || '').trim();
    if (!method) return false;
    if (order.trackingCode && method === order.trackingCode) return false;
    if (/^[A-Z]{2,}\d/.test(method)) return true;
    if (isExpress && /\bexpress\b/i.test(method)) return false;
    return method.length > 3;
  };

  const formatDate = (dateStr: string) => ({
    date: formatDateAr(dateStr, { day: '2-digit', month: 'short' }),
    time: formatDateAr(dateStr, { hour: '2-digit', minute: '2-digit' }),
    full: formatDateAr(dateStr, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  });

  const formatCurrency = (value: string) => {
    return parseFloat(value).toLocaleString('es-AR', { minimumFractionDigits: 2 });
  };

  const filteredOrders = orders.filter(order => {
    if (onlyUnpaid && (order.isPaid === true || order.paymentStatus === 'paid')) return false;
    if (!showAllOrders && !(order.isPaid === true && order.shippingStatus !== 'shipped' && order.shippingStatus !== 'delivered')) return false;
    if (!search) return true;
    return (
      order.number.toString().includes(search) ||
      order.customer.name.toLowerCase().includes(search) ||
      order.customer.email.toLowerCase().includes(search) ||
      order.products.some(p => p.name.toLowerCase().includes(search) || p.sku?.toLowerCase().includes(search))
    );
  });

  const resultTotal = loadAll ? filteredOrders.length : total;
  const totalPages = Math.ceil(resultTotal / perPage);
  const visibleOrders = loadAll ? filteredOrders.slice((page - 1) * perPage, page * perPage) : filteredOrders;

  useEffect(() => {
    if (!loading && totalPages > 0 && page > totalPages) setPage(totalPages);
  }, [loading, page, totalPages]);

  const visibleIdsKey = loading ? '' : visibleOrders.map((o) => o.id).join(',');
  useEffect(() => {
    if (!visibleIdsKey) return;
    const ids = visibleIdsKey.split(',');
    api.getUrbanCityExchangeCounts(ids).then((r) => setExchangeCounts((c) => ({ ...c, ...(r.counts || {}) }))).catch(() => {});
    api.getUrbanCitySales(ids).then((r) => setUcSales((c) => ({ ...c, ...(r.sales || {}) }))).catch(() => {});
  }, [visibleIdsKey]);

  const stats = {
    total: filteredOrders.length,
    paid: filteredOrders.filter(o => o.isPaid === true || o.paymentStatus === 'paid').length,
    pending: filteredOrders.filter(o => !(o.isPaid === true || o.paymentStatus === 'paid')).length,
    porDespachar: filteredOrders.filter(o => (o.isPaid === true || o.paymentStatus === 'paid') && o.shippingStatus !== 'shipped' && o.shippingStatus !== 'delivered').length
  };

  const setQuickDate = (days: number) => {
    const to = new Date();
    const from = new Date();
    from.setDate(from.getDate() - days);
    setDateFrom(ymdArgentina(from));
    setDateTo(ymdArgentina(to));
    setPage(1);
  };

  const clearDateFilter = () => {
    setDateFrom('');
    setDateTo('');
    setPage(1);
  };
  const clearAllFilters = () => {
    setSearchTerm('');
    setOnlyUnpaid(false);
    setShowAllOrders(true);
    setFilterStatus('');
    const today = todayYmdArgentina();
    setDateFrom(today);
    setDateTo(today);
    setPage(1);
  };

  const toggleOrderSelection = (orderId: number) => {
    setSelectedOrderIds(prev => prev.includes(orderId) ? prev.filter(id => id !== orderId) : [...prev, orderId]);
  };

  const selectAllVisiblePaid = () => {
    const paidIds = visibleOrders
      .filter(o => (o.isPaid === true || o.paymentStatus === 'paid') && !o.invoiced)
      .map(o => o.id);
    setSelectedOrderIds(prev => Array.from(new Set([...prev, ...paidIds])));
  };

  const clearSelection = () => setSelectedOrderIds([]);

  const hasExpressShipping = (order: TiendaNubeOrder): boolean => {
    if (order.hasExpressShipping === true) return true;
    const blob = `${order.shippingMethod || ''} ${order.shippingStatus || ''}`.toLowerCase();
    return /\bexpress\b|\bturbo\b|\bexpr[eé]s\b|\bflash\b|\bsame\s*day\b|\benv[ií]o\s+en\s+el\s+d[ií]a\b|\br[aá]pido\b|\br[aá]pida\b/.test(blob);
  };

  const ensureExpressTrackingCode = async (order: TiendaNubeOrder): Promise<string> => {
    if (order.trackingCode) return order.trackingCode;
    const res = await api.assignTiendaNubeExpressTracking(order.id, order.number);
    const code = res.trackingCode;
    setOrders(prev => prev.map(o => o.id === order.id ? {
      ...o,
      trackingCode: code,
      trackingAssignedAt: res.createdAt || new Date().toISOString(),
      trackingStatus: (res.trackingStatus as ExpressTrackingStatus) || 'preparing',
    } : o));
    return code;
  };

  const getTrackingStatusDraft = (order: TiendaNubeOrder): ExpressTrackingStatus =>
    trackingStatusDrafts[order.id] || (order.trackingStatus as ExpressTrackingStatus) || 'preparing';

  const handleUpdateTrackingStatus = async (order: TiendaNubeOrder) => {
    const status = getTrackingStatusDraft(order);
    setUpdatingTrackingStatusOrderId(order.id);
    try {
      if (!order.trackingCode) {
        await ensureExpressTrackingCode(order);
      }
      const res = await api.updateTiendaNubeExpressTrackingStatus(order.id, status);
      setOrders(prev => prev.map(o => o.id === order.id ? {
        ...o,
        trackingCode: res.trackingCode || o.trackingCode,
        trackingStatus: res.trackingStatus as ExpressTrackingStatus,
        trackingStatusUpdatedAt: res.trackingStatusUpdatedAt || new Date().toISOString(),
      } : o));
      setTrackingStatusDrafts(prev => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
    } catch (error: any) {
      window.alert(error?.message || 'No se pudo actualizar el estado de seguimiento');
    } finally {
      setUpdatingTrackingStatusOrderId(null);
    }
  };

  const openPrintWindow = (html: string, blockedMessage: string) => {
    const w = window.open('', '_blank');
    if (!w) {
      window.alert(blockedMessage);
      return;
    }
    w.document.write(html);
    w.document.close();
  };

  const buildTiendaNubeReceiptHtml = (order: TiendaNubeOrder, trackingCode?: string | null): string => {
    const remitente = getRemitente();
    const empresa = (remitente.businessName || 'Multimedias SA').toString();
    const empresaCuit = (remitente.cuit || '').toString();
    const empresaDir = [remitente.address, remitente.city].filter(Boolean).join(', ');
    const customerName = (order.customer?.name || 'Cliente').toString().trim();
    const customerEmail = (order.customer?.email || '').toString().trim();
    const customerPhone = (order.customer?.phone || '').toString().trim();
    const createdAtStr = formatDateAr(order.createdAt, { day: '2-digit', month: '2-digit', year: 'numeric' }) || String(order.createdAt);
    const nowStr = formatDateAr(new Date(), { day: '2-digit', month: '2-digit', year: 'numeric' });
    const shipping = order.shippingAddress;
    const line1 = shipping
      ? [shipping.address, shipping.number].filter(Boolean).join(' ').trim()
      : '';
    const line2Parts = shipping
      ? [shipping.floor ? `Piso ${shipping.floor}` : '', shipping.apartment ? `Dto ${shipping.apartment}` : ''].filter(Boolean)
      : [];
    const line2 = line2Parts.join(' - ');
    const line3 = shipping
      ? [shipping.locality, shipping.city, shipping.province].filter(Boolean).join(', ').trim()
      : '';
    const line4 = shipping
      ? [shipping.zipcode ? `CP ${shipping.zipcode}` : '', shipping.country || ''].filter(Boolean).join(', ')
      : '';
    const between = shipping?.betweenStreets ? `Entre calles: ${shipping.betweenStreets}` : '';
    const address = [line1, line2, line3, line4, between].filter(Boolean).join('<br/>') || 'Sin dirección de envío';
    const totalUnits = (order.products || []).reduce((acc, p) => acc + (Number(p.quantity) || 0), 0);

    const productRows = (order.products || []).map((p) => {
      const qty = Number(p.quantity) || 0;
      return `<tr>
        <td>${(p.name || '').toString().trim() || '—'}</td>
        <td>${(p.sku || '').toString().trim() || '—'}</td>
        <td class="c">${qty}</td>
      </tr>`;
    }).join('');

    const isExpress = hasExpressShipping(order);
    const trackingBlock = trackingCode
      ? `<div class="card" style="margin-top:10px;border-color:#0e7490;">
        <div><strong>Envío express</strong> — Código de seguimiento:</div>
        <div style="font-size:18px;font-weight:900;font-family:monospace;letter-spacing:0.1em;margin-top:4px;">${trackingCode}</div>
      </div>`
      : '';

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Recibo TN #${order.number}</title>
  <style>
    @page { size: A4; margin: 16mm; }
    body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; }
    .sheet { max-width: 190mm; margin: 0 auto; }
    h1 { margin: 0 0 4px; font-size: 20px; }
    .muted { color: #555; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
    .card { border: 1px solid #222; border-radius: 6px; padding: 10px; min-height: 70px; }
    table { width: 100%; border-collapse: collapse; margin-top: 14px; }
    th, td { border-bottom: 1px solid #ddd; padding: 8px; text-align: left; }
    th { border-top: 1px solid #222; border-bottom: 1px solid #222; font-size: 11px; }
    .c { text-align: center; }
    .signatures { margin-top: 34px; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
    .sig { border-top: 1px solid #333; padding-top: 6px; text-align: center; min-height: 56px; }
    .print-actions { margin-top: 18px; }
    @media print { .print-actions { display: none; } }
    ${EXPRESS_LABEL_CSS}
  </style>
</head>
<body>
  <div class="sheet">
    <h1>Recibo de Entrega</h1>
    <div class="muted">Comprobante interno para firma del cliente</div>
    <div class="row">
      <div class="card">
        <div><strong>Empresa:</strong> ${empresa}</div>
        ${empresaCuit ? `<div><strong>CUIT:</strong> ${empresaCuit}</div>` : ''}
        ${empresaDir ? `<div><strong>Domicilio:</strong> ${empresaDir}</div>` : ''}
        <div><strong>Fecha de emisión:</strong> ${nowStr}</div>
      </div>
      <div class="card">
        <div><strong>Pedido Tienda Nube:</strong> #${order.number}</div>
        <div><strong>ID:</strong> ${order.id}</div>
        <div><strong>Fecha pedido:</strong> ${createdAtStr}</div>
        <div><strong>Total unidades:</strong> ${totalUnits}</div>
        ${isExpress ? '<div><strong>Tipo envío:</strong> Express</div>' : ''}
      </div>
    </div>
    ${trackingBlock}
    <div class="row">
      <div class="card">
        <div><strong>Cliente:</strong> ${customerName}</div>
        ${customerEmail ? `<div><strong>Email:</strong> ${customerEmail}</div>` : ''}
        ${customerPhone ? `<div><strong>Tel:</strong> ${customerPhone}</div>` : ''}
      </div>
      <div class="card">
        <div><strong>Dirección de entrega:</strong></div>
        <div>${address}</div>
      </div>
    </div>
    <table>
      <thead>
        <tr>
          <th>Producto</th>
          <th>SKU</th>
          <th class="c">Cantidad</th>
        </tr>
      </thead>
      <tbody>
        ${productRows || `<tr><td colspan="3" class="c">Sin productos</td></tr>`}
      </tbody>
    </table>
    <div class="signatures">
      <div class="sig">
        Firma cliente<br/>
        Aclaración / DNI
      </div>
      <div class="sig">
        Firma quien entrega<br/>
        Aclaración
      </div>
    </div>
    <div class="print-actions">
      <button onclick="window.print()" style="padding:10px 14px;background:#1f2937;color:#fff;border:none;border-radius:6px;font-weight:700;cursor:pointer;">Descargar PDF / Imprimir</button>
      <button onclick="window.close()" style="padding:10px 14px;margin-left:8px;background:#94a3b8;color:#fff;border:none;border-radius:6px;cursor:pointer;">Cerrar</button>
    </div>
    ${isExpress && trackingCode ? `
    <div class="express-label-page">
      <h2 style="margin:0 0 8px;font-size:16px;">Etiqueta de envío express</h2>
      ${buildTiendaNubeExpressLabelInnerHtml(order, trackingCode, remitente)}
    </div>` : ''}
  </div>
</body>
</html>`;
  };

  const openReceiptForSignature = async (order: TiendaNubeOrder) => {
    try {
      let trackingCode: string | null = order.trackingCode || null;
      if (hasExpressShipping(order)) {
        setAssigningTrackingOrderId(order.id);
        trackingCode = await ensureExpressTrackingCode(order);
      }
      const html = buildTiendaNubeReceiptHtml(order, trackingCode);
      openPrintWindow(html, 'El navegador bloqueó la ventana del recibo. Permití popups para este sitio e intentá de nuevo.');
    } catch (error: any) {
      window.alert(error?.message || 'No se pudo generar el recibo');
    } finally {
      setAssigningTrackingOrderId(null);
    }
  };

  /** Crea (o reutiliza) el envío VENTA en UrbanCity para una orden Express/Turbo y devuelve su código. */
  const ensureUrbanCitySale = async (order: TiendaNubeOrder, interactive: boolean): Promise<{ code: string; created: boolean }> => {
    const cached = ucSales[String(order.id)];
    if (cached?.tracking_code && cached.status !== 'cancelled') return { code: cached.tracking_code, created: false };
    const a = order.shippingAddress;
    const paid = order.isPaid === true || order.paymentStatus === 'paid';
    let amountToCharge = 0;
    if (!paid && interactive) {
      if (!window.confirm(`El pedido #${order.number} figura sin pagar. ¿Generar la etiqueta igual cobrando $${formatCurrency(String(order.total))} al entregar?`)) throw new Error('Cancelado');
      amountToCharge = Number(order.total) || 0;
    } else if (!paid) {
      throw new Error('figura sin pagar (generala de a una para cobrar al entregar)');
    }
    const body: Record<string, any> = {
      orderNumber: String(order.number),
      recipientName: order.customer?.name || '',
      recipientPhone: order.customer?.phone || '',
      recipientAddress: a ? [[a.address, a.number].filter(Boolean).join(' '), [a.floor, a.apartment].filter(Boolean).join(' ')].filter(Boolean).join(' ') : '',
      recipientReference: a ? [a.betweenStreets ? 'Entre ' + a.betweenStreets : '', a.locality, a.zipcode ? 'CP ' + a.zipcode : ''].filter(Boolean).join(' · ') : '',
      locality: a?.locality || '', city: a?.city || '', province: a?.province || '',
      notes: `Pedido TN #${order.number} · ${totalUnitsForOrder(order)} u.`,
      amountToCharge,
    };
    let res: any;
    try {
      res = await api.ensureUrbanCitySale(order.id, body);
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (interactive && /localidad/i.test(msg)) {
        const loc = window.prompt(msg + '\n\nEscribí la localidad tal como figura en la cobertura de UrbanCity (ej: CABA, BOULOGNE):', '');
        if (!loc) throw new Error('Cancelado');
        res = await api.ensureUrbanCitySale(order.id, { ...body, recipientCity: loc });
      } else throw err;
    }
    setUcSales((c) => ({ ...c, [String(order.id)]: { tracking_code: res.trackingCode, tracking_url: res.trackingUrl, status: res.status || 'pending' } }));
    return { code: res.trackingCode, created: !!res.created };
  };

  const openLabelBlob = async (win: Window | null, codes: string[]) => {
    const blob = await api.getUrbanCityLabelsPdf(codes);
    const url = URL.createObjectURL(blob);
    if (win && !win.closed) win.location.href = url;
    else if (!window.open(url, '_blank')) window.alert('El navegador bloqueó la ventana de la etiqueta. Permití popups para este sitio e intentá de nuevo.');
  };

  const openExpressLabel = async (order: TiendaNubeOrder, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!hasExpressShipping(order)) {
      window.alert('Este pedido no tiene envío express.');
      return;
    }
    const win = window.open('', '_blank');
    if (win) win.document.write('<p style="font-family:sans-serif;padding:20px">Generando etiqueta de UrbanCity…</p>');
    setAssigningTrackingOrderId(order.id);
    try {
      const { code } = await ensureUrbanCitySale(order, true);
      await openLabelBlob(win, [code]);
    } catch (error: any) {
      if (/no est[aá] conectado/i.test(String(error?.message || ''))) {
        // Sin API Key de UrbanCity: seguimos con la etiqueta propia de Lupo Hub.
        try {
          const trackingCode = await ensureExpressTrackingCode(order);
          const html = buildTiendaNubeExpressLabelHtml(order, trackingCode, getRemitente());
          if (win && !win.closed) { win.document.open(); win.document.write(html); win.document.close(); }
          else openPrintWindow(html, 'El navegador bloqueó la ventana de la etiqueta. Permití popups para este sitio e intentá de nuevo.');
        } catch (e2: any) {
          if (win && !win.closed) win.close();
          window.alert(e2?.message || 'No se pudo generar la etiqueta express');
        }
        return;
      }
      if (win && !win.closed) win.close();
      if (error?.message !== 'Cancelado') window.alert(error?.message || 'No se pudo generar la etiqueta de UrbanCity');
    } finally {
      setAssigningTrackingOrderId(null);
    }
  };

  const resolveSelectedOrders = async (): Promise<TiendaNubeOrder[]> => {
    const byId = new Map<number, TiendaNubeOrder>(orders.map((o) => [o.id, o]));
    const missing = selectedOrderIds.filter((id) => !byId.has(id));
    if (missing.length === 0) {
      return selectedOrderIds.map((id) => byId.get(id)).filter(Boolean) as TiendaNubeOrder[];
    }

    let currentPage = 1;
    const perPageFetch = 100;
    while (missing.some((id) => !byId.has(id)) && currentPage <= 100) {
      const params: Record<string, unknown> = { page: currentPage, per_page: perPageFetch };
      if (!showAllOrders) params.only_paid_pending_shipment = true;
      if (filterStatus) params.status = filterStatus;
      if (dateFrom) params.created_at_min = dateFrom;
      if (dateTo) params.created_at_max = dateTo;
      const res = await api.getTiendaNubeOrders(params);
      for (const o of res.orders || []) byId.set(o.id, o as TiendaNubeOrder);
      if (!res.orders || res.orders.length < perPageFetch) break;
      currentPage += 1;
    }

    return selectedOrderIds.map((id) => byId.get(id)).filter(Boolean) as TiendaNubeOrder[];
  };

  const openBulkExpressLabels = async () => {
    if (selectedOrderIds.length === 0) {
      window.alert('Seleccioná al menos una orden.');
      return;
    }
    setBulkLabelsGenerating(true);
    setBulkLabelsProgress(null);
    try {
      const selectedOrders = await resolveSelectedOrders();
      const expressOrders = selectedOrders.filter(hasExpressShipping);
      const skipped = selectedOrders.length - expressOrders.length;

      if (expressOrders.length === 0) {
        window.alert('Ninguna de las órdenes seleccionadas tiene envío express.');
        return;
      }

      let ucOn = true;
      try { await api.getUrbanCityLocalities(); } catch (err: any) { if (/no est[aá] conectado/i.test(String(err?.message || ''))) ucOn = false; }
      if (!ucOn) {
        // Sin API Key de UrbanCity: etiquetas propias de Lupo Hub, como antes.
        const remitente = getRemitente();
        const labelItems: Array<{ order: TiendaNubeOrder; trackingCode: string }> = [];
        for (let i = 0; i < expressOrders.length; i += 1) {
          setBulkLabelsProgress({ done: i, total: expressOrders.length });
          try { labelItems.push({ order: expressOrders[i], trackingCode: await ensureExpressTrackingCode(expressOrders[i]) }); } catch { /* sigue */ }
        }
        if (labelItems.length) openPrintWindow(buildTiendaNubeExpressLabelsBulkHtml(labelItems, remitente), 'El navegador bloqueó la ventana de etiquetas. Permití popups para este sitio e intentá de nuevo.');
        return;
      }
      const win = window.open('', '_blank');
      if (win) win.document.write('<p style="font-family:sans-serif;padding:20px">Generando etiquetas de UrbanCity…</p>');
      const codes: string[] = [];
      const errors: string[] = [];
      let createdCount = 0;
      for (let i = 0; i < expressOrders.length; i += 1) {
        const order = expressOrders[i];
        setBulkLabelsProgress({ done: i, total: expressOrders.length });
        try {
          // UrbanCity permite 20 pedidos por minuto: espaciamos las altas nuevas.
          if (createdCount > 0 && !ucSales[String(order.id)]?.tracking_code) await new Promise((r) => setTimeout(r, 3200));
          const r = await ensureUrbanCitySale(order, false);
          if (r.created) createdCount += 1;
          codes.push(r.code);
        } catch (error: any) {
          errors.push(`#${order.number}: ${error?.message || 'error'}`);
        }
      }
      setBulkLabelsProgress({ done: expressOrders.length, total: expressOrders.length });

      if (codes.length === 0) {
        if (win && !win.closed) win.close();
        window.alert('No se pudo generar ninguna etiqueta.\n\n' + errors.join('\n'));
        return;
      }
      await openLabelBlob(win, codes);

      if (errors.length > 0 || skipped > 0) {
        const parts: string[] = [`Se generaron ${codes.length} etiqueta(s) de UrbanCity en un solo PDF.`];
        if (skipped > 0) parts.push(`${skipped} orden(es) sin express omitida(s).`);
        if (errors.length > 0) parts.push(`Errores:\n${errors.join('\n')}`);
        window.alert(parts.join('\n\n'));
      }
    } catch (error: any) {
      window.alert(error?.message || 'No se pudieron generar las etiquetas express');
    } finally {
      setBulkLabelsGenerating(false);
      setBulkLabelsProgress(null);
    }
  };

  const handleDownloadInvoice = async (order: TiendaNubeOrder, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const invoiceId = order.invoice?.id;
    if (!invoiceId) {
      window.alert('Este pedido aún no tiene factura emitida en LupoHub.');
      return;
    }
    setDownloadingInvoiceId(invoiceId);
    try {
      await openExternalInvoicePdf(invoiceId);
    } catch (error: any) {
      window.alert(error?.message || 'No se pudo abrir la factura');
    } finally {
      setDownloadingInvoiceId(null);
    }
  };

  const selectAllFilteredPaid = async () => {
    if (loadAll) {
      const ids = filteredOrders
        .filter(o => (o.isPaid === true || o.paymentStatus === 'paid') && !o.invoiced)
        .map(o => o.id);
      setSelectedOrderIds(ids);
      window.alert(`Se seleccionaron ${ids.length} ventas pagadas del filtro actual.`);
      return;
    }
    setSelectingAllFiltered(true);
    try {
      const perPageFetch = 100;
      let currentPage = 1;
      const allPaidIds: number[] = [];

      while (true) {
        const params: any = { page: currentPage, per_page: perPageFetch };
        if (!showAllOrders) params.only_paid_pending_shipment = true;
        if (filterStatus) params.status = filterStatus;
        if (dateFrom) params.created_at_min = dateFrom;
        if (dateTo) params.created_at_max = dateTo;

        const res = await api.getTiendaNubeOrders(params);
        const batch = (res.orders || [])
          .filter((o: any) => (o.isPaid === true || o.paymentStatus === 'paid') && !o.invoiced)
          .map((o: any) => Number(o.id))
          .filter((id: number) => Number.isFinite(id));
        allPaidIds.push(...batch);

        if (!res.orders || res.orders.length < perPageFetch) break;
        currentPage += 1;
        if (currentPage > 500) break;
      }

      const unique = Array.from(new Set(allPaidIds));
      setSelectedOrderIds(unique);
      window.alert(`Se seleccionaron ${unique.length} ventas pagadas del filtro actual.`);
    } catch (error: any) {
      window.alert(error?.message || 'No se pudieron seleccionar todas las ventas pagadas');
    } finally {
      setSelectingAllFiltered(false);
    }
  };

  const handleBulkInvoice = async () => {
    if (selectedOrderIds.length === 0) {
      window.alert('Seleccioná al menos una orden para facturar.');
      return;
    }
    if (!window.confirm(`¿Facturar masivamente ${selectedOrderIds.length} orden(es) de Tienda Nube?`)) return;
    setBulkInvoicing(true);
    setBulkProgress(null);
    try {
      const cbteTipo = bulkCbteTipo === 'A' ? 1 : bulkCbteTipo === 'B' ? 6 : bulkCbteTipo === 'C' ? 11 : undefined;
      const ids = Array.from(new Set(selectedOrderIds));
      const chunkSize = 100;
      const chunksTotal = Math.ceil(ids.length / chunkSize);
      const summary = { invoiced: 0, alreadyInvoiced: 0, skippedUnpaid: 0, errors: 0 };
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        const chunkIndex = Math.floor(i / chunkSize) + 1;
        setBulkProgress({
          processed: i,
          total: ids.length,
          chunksDone: chunkIndex - 1,
          chunksTotal
        });
        const res = await api.invoiceTiendaNubeOrdersBulk({ orderIds: chunk, cbteTipo });
        summary.invoiced += Number(res.summary?.invoiced || 0);
        summary.alreadyInvoiced += Number(res.summary?.alreadyInvoiced || 0);
        summary.skippedUnpaid += Number(res.summary?.skippedUnpaid || 0);
        summary.errors += Number(res.summary?.errors || 0);
        setBulkProgress({
          processed: Math.min(i + chunk.length, ids.length),
          total: ids.length,
          chunksDone: chunkIndex,
          chunksTotal
        });
      }
      window.alert(
        `Facturación masiva finalizada.\n\n` +
        `Facturadas: ${summary.invoiced}\n` +
        `Ya facturadas: ${summary.alreadyInvoiced}\n` +
        `No pagadas (omitidas): ${summary.skippedUnpaid}\n` +
        `Errores: ${summary.errors}`
      );
      fetchOrders();
    } catch (error: any) {
      window.alert(error?.message || 'No se pudo completar la facturación masiva');
    } finally {
      setBulkInvoicing(false);
      setBulkProgress(null);
    }
  };

  const hasDateFilter = dateFrom || dateTo;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4">
        <div className="flex items-center gap-4">
          <TiendaNubeLogo size={56} />
          <div>
            <h2 className="text-2xl font-black text-white">Ventas Tienda Nube</h2>
            <p className="text-slate-400 text-sm">Gestiona tus órdenes de e-commerce</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={bulkCbteTipo}
            onChange={(e) => setBulkCbteTipo(e.target.value as 'auto' | 'A' | 'B' | 'C')}
            className="bg-slate-900/70 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-slate-200"
            title="Tipo de factura para lote"
          >
            <option value="auto">Tipo: Auto</option>
            <option value="A">Tipo: Factura A</option>
            <option value="B">Tipo: Factura B</option>
            <option value="C">Tipo: Factura C</option>
          </select>
          <button
            onClick={selectAllVisiblePaid}
            disabled={loading || visibleOrders.filter(o => (o.isPaid === true || o.paymentStatus === 'paid') && !o.invoiced).length === 0}
            className="bg-slate-800 border border-slate-700 text-slate-200 px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-50"
          >
            Seleccionar pagadas
          </button>
          <button
            onClick={selectAllFilteredPaid}
            disabled={loading || selectingAllFiltered}
            className="bg-cyan-700/40 border border-cyan-600/40 text-cyan-100 px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-50"
            title="Selecciona todas las ventas pagadas según el filtro actual, incluyendo todas las páginas"
          >
            {selectingAllFiltered ? 'Seleccionando...' : 'Seleccionar todas (filtro)'}
          </button>
          <button
            onClick={clearSelection}
            disabled={selectedOrderIds.length === 0}
            className="bg-slate-800 border border-slate-700 text-slate-200 px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-50"
          >
            Limpiar selección
          </button>
          <button
            type="button"
            onClick={() => void openBulkExpressLabels()}
            disabled={bulkLabelsGenerating || selectedOrderIds.length === 0}
            className="bg-fuchsia-700/40 border border-fuchsia-600/40 text-fuchsia-100 px-4 py-2.5 rounded-xl text-sm font-black disabled:opacity-50 flex items-center gap-2"
            title="Imprime hasta 4 etiquetas express por hoja A4 en un solo PDF"
          >
            {bulkLabelsGenerating ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <Tag size={16} />
            )}
            {bulkLabelsGenerating && bulkLabelsProgress
              ? `Etiquetas ${bulkLabelsProgress.done}/${bulkLabelsProgress.total}`
              : `Etiquetas express (${selectedOrderIds.length})`}
          </button>
          <button
            onClick={handleBulkInvoice}
            disabled={bulkInvoicing || selectedOrderIds.length === 0}
            className="bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-2.5 rounded-xl text-sm font-black disabled:opacity-50"
          >
            {bulkInvoicing
              ? `Facturando ${bulkProgress?.processed || 0}/${bulkProgress?.total || selectedOrderIds.length}`
              : `Facturar masivo (${selectedOrderIds.length})`}
          </button>
          <button
            onClick={fetchOrders}
            disabled={loading}
            className="bg-gradient-to-r from-cyan-600 to-cyan-700 hover:from-cyan-500 hover:to-cyan-600 text-white px-5 py-2.5 rounded-xl font-bold flex items-center gap-2 disabled:opacity-50 shadow-lg shadow-cyan-900/30 transition-all"
          >
            {loading ? <Loader2 size={18} className="animate-spin" /> : <RefreshCw size={18} />}
            Actualizar
          </button>
        </div>
      </div>
      {bulkInvoicing && bulkProgress && (
        <div className="text-xs text-emerald-300 bg-emerald-900/20 border border-emerald-700/40 rounded-xl px-3 py-2">
          Facturando lote {bulkProgress.chunksDone}/{bulkProgress.chunksTotal} - {bulkProgress.processed}/{bulkProgress.total} ordenes procesadas.
        </div>
      )}
      {bulkLabelsGenerating && bulkLabelsProgress && (
        <div className="text-xs text-fuchsia-200 bg-fuchsia-900/20 border border-fuchsia-700/40 rounded-xl px-3 py-2">
          Generando etiquetas express {bulkLabelsProgress.done}/{bulkLabelsProgress.total}…
        </div>
      )}

      {/* Stats Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-slate-700/50 rounded-xl">
              <Package size={20} className="text-slate-400" />
            </div>
            <div>
              <p className="text-2xl font-black text-white">{resultTotal}</p>
              <p className="text-xs text-slate-500">Total órdenes</p>
            </div>
          </div>
        </div>
        <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-green-500/10 rounded-xl">
              <CheckCircle size={20} className="text-green-400" />
            </div>
            <div>
              <p className="text-2xl font-black text-green-400">{stats.paid}</p>
              <p className="text-xs text-slate-500">Pagadas</p>
            </div>
          </div>
        </div>
        <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-yellow-500/10 rounded-xl">
              <Clock size={20} className="text-yellow-400" />
            </div>
            <div>
              <p className="text-2xl font-black text-yellow-400">{stats.pending}</p>
              <p className="text-xs text-slate-500">Pendientes</p>
            </div>
          </div>
        </div>
        <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-cyan-500/10 rounded-xl">
              <Truck size={20} className="text-cyan-400" />
            </div>
            <div>
              <p className="text-2xl font-black text-cyan-400">{stats.porDespachar}</p>
              <p className="text-xs text-slate-500">Por despachar</p>
            </div>
          </div>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="bg-slate-800/30 rounded-2xl p-4 border border-slate-700/30 space-y-4">
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <div className="space-y-2">
            <p className="text-[11px] font-black text-slate-500 uppercase">Vista</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => { setShowAllOrders(true); setFilterStatus(''); setPage(1); }}
                className={`px-3 py-2 rounded-xl text-sm font-bold border ${showAllOrders ? 'bg-cyan-600 text-white border-cyan-500' : 'bg-slate-800/50 text-slate-300 border-slate-700'}`}
              >
                Todas las órdenes
              </button>
              <button
                type="button"
                onClick={() => { setShowAllOrders(false); setFilterStatus(''); setPage(1); }}
                className={`px-3 py-2 rounded-xl text-sm font-bold border ${!showAllOrders ? 'bg-cyan-600 text-white border-cyan-500' : 'bg-slate-800/50 text-slate-300 border-slate-700'}`}
              >
                Solo pagadas por enviar
              </button>
              <button
                type="button"
                onClick={() => { setOnlyUnpaid(v => !v); setPage(1); }}
                className={`px-3 py-2 rounded-xl text-sm font-bold border ${onlyUnpaid ? 'bg-amber-600 text-white border-amber-500' : 'bg-slate-800/50 text-slate-300 border-slate-700'}`}
              >
                Solo no pagados
              </button>
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-[11px] font-black text-slate-500 uppercase">Estado</p>
            <div className="flex flex-wrap gap-2">
              {[
                { value: '', label: 'Todos' },
                { value: 'open', label: 'Abiertas' },
                { value: 'closed', label: 'Cerradas' },
                { value: 'cancelled', label: 'Canceladas' },
              ].map((status) => (
                <button
                  key={status.value}
                  onClick={() => { setFilterStatus(status.value); setPage(1); }}
                  disabled={!showAllOrders && status.value !== ''}
                  className={`px-3 py-2 rounded-xl text-sm font-bold border transition-all ${
                    filterStatus === status.value
                      ? 'bg-cyan-600 text-white border-cyan-500'
                      : 'bg-slate-800/50 text-slate-300 border-slate-700'
                  } disabled:opacity-40 disabled:cursor-not-allowed`}
                >
                  {status.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-[1fr_auto_auto] gap-3">
          <div className="relative">
            <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              placeholder="Buscar por número, cliente, producto o SKU..."
              value={searchTerm}
              onChange={(e) => { setSearchTerm(e.target.value); setPage(1); }}
              className="w-full bg-slate-900/50 border border-slate-700/50 rounded-xl pl-10 pr-10 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500/50 transition-colors"
            />
            {searchTerm && (
              <button onClick={() => { setSearchTerm(''); setPage(1); }} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white">
                <X size={16} />
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Calendar size={16} className="text-slate-500" />
            <input type="date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} className="bg-slate-800/50 border border-slate-700/50 rounded-xl px-3 py-2 text-white text-sm" />
            <span className="text-slate-500">-</span>
            <input type="date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} className="bg-slate-800/50 border border-slate-700/50 rounded-xl px-3 py-2 text-white text-sm" />
          </div>
          <div className="flex items-center gap-2 justify-end">
            <button type="button" onClick={() => setQuickDate(2)} className="px-3 py-2 rounded-xl text-xs font-bold bg-slate-800/60 border border-slate-700 text-slate-300 hover:text-white">2d</button>
            <button type="button" onClick={() => setQuickDate(7)} className="px-3 py-2 rounded-xl text-xs font-bold bg-slate-800/60 border border-slate-700 text-slate-300 hover:text-white">7d</button>
            <button type="button" onClick={() => setQuickDate(30)} className="px-3 py-2 rounded-xl text-xs font-bold bg-slate-800/60 border border-slate-700 text-slate-300 hover:text-white">30d</button>
            <button type="button" onClick={clearAllFilters} className="px-3 py-2 rounded-xl text-xs font-bold bg-red-500/10 border border-red-500/30 text-red-300 hover:bg-red-500/20">Limpiar filtros</button>
          </div>
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          <span className="px-2 py-1 rounded-lg bg-slate-900/70 border border-slate-700 text-slate-300">
            Vista: {showAllOrders ? 'Todas' : 'Solo pagadas por enviar'}
          </span>
          <span className="px-2 py-1 rounded-lg bg-slate-900/70 border border-slate-700 text-slate-300">
            Estado: {filterStatus || 'Todos'}
          </span>
          {onlyUnpaid && (
            <span className="px-2 py-1 rounded-lg bg-amber-700/20 border border-amber-600/30 text-amber-300">
              Solo no pagados
            </span>
          )}
          {hasDateFilter && (
            <span className="px-2 py-1 rounded-lg bg-cyan-700/20 border border-cyan-600/30 text-cyan-300">
              Fecha: {dateFrom || '...'} a {dateTo || '...'}
            </span>
          )}
        </div>
      </div>

      {/* Orders List */}
      {loading ? (
        <div className="flex flex-col items-center justify-center py-16">
          <Loader2 className="animate-spin text-cyan-500 mb-4" size={48} />
          <p className="text-slate-400">Cargando órdenes...</p>
        </div>
      ) : visibleOrders.length === 0 ? (
        <div className="bg-slate-800/30 rounded-2xl p-16 text-center border border-slate-700/30">
          <Package className="mx-auto text-slate-600 mb-4" size={56} />
          <p className="text-slate-400 text-lg font-medium">No hay órdenes para mostrar</p>
          <p className="text-slate-500 text-sm mt-1">Intenta cambiar los filtros de búsqueda</p>
        </div>
      ) : (
        <div className="space-y-4">
          {visibleOrders.map((order) => {
            const status = statusConfig[order.status] || statusConfig.open;
            const normalizedPayment = (order.isPaid === true ? (order.paymentStatus === 'partially_refunded' ? 'partially_refunded' : 'paid') : order.paymentStatus) || 'pending';
            const payment = paymentStatusConfig[normalizedPayment] || paymentStatusConfig.pending;
            const shipping = order.shippingStatus ? resolveShippingStatus(order.shippingStatus) : null;
            const billableAmount = order.billableTotal ?? parseFloat(order.total || '0');
            const originalAmount = order.originalTotal ?? billableAmount;
            const showRefundHint = order.hasPartialRefund || normalizedPayment === 'partially_refunded';
            const dateInfo = formatDate(order.createdAt);
            const isExpanded = expandedOrder === order.id;
            const totalUnits = totalUnitsForOrder(order);
            const isExpress = hasExpressShipping(order);

            return (
              <div 
                key={order.id} 
                className={`bg-slate-800/40 rounded-2xl border transition-all duration-200 ${
                  isExpanded ? 'border-cyan-500/50 shadow-lg shadow-cyan-900/10' : 'border-slate-700/30 hover:border-slate-600/50'
                }`}
              >
                {/* Order Header */}
                <div 
                  className="px-5 py-4 cursor-pointer"
                  onClick={() => setExpandedOrder(isExpanded ? null : order.id)}
                >
                  <div className="flex items-start gap-4">
                    <div className="flex items-start gap-3 shrink-0 pt-1">
                      <label
                        className="flex items-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={selectedOrderIds.includes(order.id)}
                          onChange={() => toggleOrderSelection(order.id)}
                          disabled={order.invoiced}
                          className="w-4 h-4 rounded border-slate-600 bg-slate-900 text-cyan-500"
                          title="Seleccionar para facturación masiva"
                        />
                      </label>
                      <div className="flex flex-col items-center min-w-[3.25rem]">
                        <span className="text-xs text-slate-400 font-medium">{dateInfo.date}</span>
                        <span className="text-[11px] text-slate-500">{dateInfo.time}</span>
                      </div>
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          <p className="text-white font-black text-lg leading-tight">#{order.number}</p>
                          <p className="text-slate-400 text-sm mt-1 truncate" title={order.customer.name}>
                            <User size={13} className="inline mr-1.5 -mt-0.5 opacity-70" />
                            {order.customer.name}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <div className="text-right">
                            <p className="text-sm font-bold text-white">
                              {totalUnits} unidad{totalUnits !== 1 ? 'es' : ''}
                            </p>
                            <p className="text-xs text-slate-500">
                              {order.products.length} línea{order.products.length !== 1 ? 's' : ''}
                            </p>
                          </div>
                          <ChevronDown 
                            size={20} 
                            className={`text-slate-500 transition-transform ${isExpanded ? 'rotate-180' : ''}`} 
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 mt-3">
                        <span className={`${badgeBase} ${status.bg} ${status.color}`}>
                          {status.label}
                        </span>
                        <span className={`${badgeBase} ${payment.bg} ${payment.color}`}>
                          {payment.label}
                        </span>
                        <span className={`${badgeBase} ${order.invoiced ? 'bg-emerald-700/20 text-emerald-300 border-emerald-600/30' : 'bg-slate-700/40 text-slate-300 border-slate-600/40'}`}>
                          {order.invoiced ? 'Facturada' : 'Sin factura'}
                        </span>
                        {isExpress && (
                          <span className={`${badgeBase} bg-fuchsia-500/10 text-fuchsia-300 border-fuchsia-500/30`}>
                            Express
                          </span>
                        )}
                        {order.trackingCode && (
                          <span
                            className={`${badgeBase} bg-sky-500/10 text-sky-300 border-sky-500/30 font-mono text-[10px]`}
                            title="Código de seguimiento"
                          >
                            {order.trackingCode}
                          </span>
                        )}
                        {order.trackingCode && order.trackingStatus && (
                          <span className={`${badgeBase} bg-violet-700/20 text-violet-200 border-violet-600/30`}>
                            {expressTrackingStatusLabel(order.trackingStatus)}
                          </span>
                        )}
                        {shipping && order.status !== 'cancelled' && !order.trackingStatus && (
                          <span className={`${badgeBase} ${shipping.bg} ${shipping.color}`}>
                            {shipping.label}
                          </span>
                        )}
                        {order.shippingMethod && shouldShowShippingMethod(order, isExpress) && (
                          <span
                            className={`${badgeBase} bg-sky-500/10 text-sky-300 border-sky-500/30 font-mono text-[10px]`}
                            title="Método de envío"
                          >
                            {order.shippingMethod}
                          </span>
                        )}
                        {showRefundHint && (
                          <span
                            className={`${badgeBase} bg-amber-700/20 text-amber-300 border-amber-600/30`}
                            title="Se factura solo lo que el cliente pagó (después del reembolso parcial)"
                          >
                            A facturar: ${formatCurrency(String(billableAmount))}
                          </span>
                        )}
                        {order.paymentStatusRaw && order.paymentStatusRaw !== normalizedPayment && (
                          <span className={`${badgeBase} bg-slate-700/40 text-slate-400 border-slate-600/40`}>
                            TN: {order.paymentStatusRaw}
                          </span>
                        )}
                      </div>

                      <div
                        className="flex flex-wrap items-center gap-2 mt-3"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => void openReceiptForSignature(order)}
                          disabled={assigningTrackingOrderId === order.id}
                          className="px-3 py-1.5 rounded-lg bg-cyan-700/25 border border-cyan-600/35 text-cyan-100 text-xs font-bold hover:bg-cyan-700/45 flex items-center gap-1.5 disabled:opacity-50"
                          title={isExpress ? 'Generar recibo con etiqueta express y código de seguimiento' : 'Generar recibo PDF para firma'}
                        >
                          {assigningTrackingOrderId === order.id ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <FileText size={13} />
                          )}
                          Recibo PDF
                        </button>
                        {isExpress && (
                          <button
                            type="button"
                            onClick={(e) => void openExpressLabel(order, e)}
                            disabled={assigningTrackingOrderId === order.id}
                            className="px-3 py-1.5 rounded-lg bg-fuchsia-700/25 border border-fuchsia-600/35 text-fuchsia-100 text-xs font-bold hover:bg-fuchsia-700/45 flex items-center gap-1.5 disabled:opacity-50"
                            title="Generar la etiqueta de UrbanCity (crea el envío si todavía no existe)"
                          >
                            {assigningTrackingOrderId === order.id ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : (
                              <Tag size={13} />
                            )}
                            Etiqueta Express
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); setExchangeOrder(order); }}
                          className="px-3 py-1.5 rounded-lg bg-emerald-700/25 border border-emerald-600/35 text-emerald-100 text-xs font-bold hover:bg-emerald-700/45 flex items-center gap-1.5"
                          title="Generar un envío de cambio por moto con UrbanCity"
                        >
                          <Repeat size={13} />
                          {exchangeCounts[String(order.id)] ? `Cambios (${exchangeCounts[String(order.id)]})` : 'Generar cambio'}
                        </button>
                        {ucSales[String(order.id)]?.tracking_code && (
                          <a
                            href={ucSales[String(order.id)].tracking_url || '#'}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="px-3 py-1.5 rounded-lg bg-slate-700/40 border border-slate-600/40 text-slate-200 text-xs font-bold flex items-center gap-1.5"
                            title="Envío en UrbanCity"
                          >
                            <Truck size={13} />
                            {ucSales[String(order.id)].tracking_code}{ucSales[String(order.id)].statusLabel ? ` · ${ucSales[String(order.id)].statusLabel}` : ''}
                          </a>
                        )}
                        {order.invoiced && order.invoice?.id && (
                          <button
                            type="button"
                            onClick={(e) => handleDownloadInvoice(order, e)}
                            disabled={downloadingInvoiceId === order.invoice.id}
                            className="px-3 py-1.5 rounded-lg bg-emerald-700/25 border border-emerald-600/35 text-emerald-100 text-xs font-bold hover:bg-emerald-700/45 flex items-center gap-1.5 disabled:opacity-50"
                            title="Descargar factura AFIP (PDF)"
                          >
                            {downloadingInvoiceId === order.invoice.id ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : (
                              <Download size={13} />
                            )}
                            Factura PDF
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Expanded Content */}
                {isExpanded && (
                  <div className="px-5 pb-5 border-t border-slate-700/30 pt-4">
                    <div className="grid lg:grid-cols-3 gap-4">
                      {/* Customer Info */}
                      <div className="bg-slate-900/30 rounded-xl p-4">
                        <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold mb-3">
                          <User size={14} />
                          <span>CLIENTE</span>
                        </div>
                        <p className="text-white font-bold">{order.customer.name}</p>
                        <p className="text-slate-400 text-sm">{order.customer.email}</p>
                        {order.customer.phone && (
                          <p className="text-slate-400 text-sm">{order.customer.phone}</p>
                        )}
                      </div>

                      {/* Shipping Address */}
                      {order.shippingAddress && (
                        <div className="bg-slate-900/30 rounded-xl p-4">
                          <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold mb-3">
                            <MapPin size={14} />
                            <span>ENVÍO</span>
                          </div>
                          <p className="text-white text-sm">{order.shippingAddress.address}</p>
                          <p className="text-slate-400 text-sm">
                            {order.shippingAddress.city}, {order.shippingAddress.province}
                          </p>
                          <p className="text-slate-500 text-sm">CP: {order.shippingAddress.zipcode}</p>
                          {order.shippingMethod && (
                            <p className="text-fuchsia-300 text-sm mt-1 font-bold">{order.shippingMethod}</p>
                          )}
                          {order.trackingCode && (
                            <p className="text-sky-300 text-sm mt-1 font-mono">Seguimiento: {order.trackingCode}</p>
                          )}
                          {order.trackingStatus && (
                            <p className="text-violet-300 text-sm mt-1 font-bold">
                              Estado público: {expressTrackingStatusLabel(order.trackingStatus)}
                            </p>
                          )}
                        </div>
                      )}

                      {/* Seguimiento express manual */}
                      {hasExpressShipping(order) && (
                        <div className="bg-slate-900/30 rounded-xl p-4 lg:col-span-3">
                          <div className="flex items-center gap-2 text-fuchsia-400 text-xs font-bold mb-3">
                            <Truck size={14} />
                            <span>SEGUIMIENTO EXPRESS (PÁGINA PÚBLICA)</span>
                          </div>
                          {!order.trackingCode ? (
                            <p className="text-slate-400 text-sm">
                              Generá la etiqueta o el recibo express para crear el código de seguimiento y poder actualizar el estado.
                            </p>
                          ) : (
                            <div className="flex flex-wrap items-end gap-3">
                              <div className="min-w-[220px]">
                                <label className="block text-[10px] font-black text-slate-500 uppercase mb-1">
                                  Estado del pedido
                                </label>
                                <select
                                  value={getTrackingStatusDraft(order)}
                                  onChange={(e) => setTrackingStatusDrafts(prev => ({
                                    ...prev,
                                    [order.id]: e.target.value as ExpressTrackingStatus,
                                  }))}
                                  disabled={updatingTrackingStatusOrderId === order.id}
                                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white"
                                >
                                  {EXPRESS_TRACKING_STATUS_OPTIONS.map((opt) => (
                                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                                  ))}
                                </select>
                              </div>
                              <button
                                type="button"
                                onClick={() => void handleUpdateTrackingStatus(order)}
                                disabled={
                                  updatingTrackingStatusOrderId === order.id ||
                                  getTrackingStatusDraft(order) === order.trackingStatus
                                }
                                className="px-4 py-2 rounded-xl bg-violet-700 hover:bg-violet-600 text-white text-sm font-black disabled:opacity-50 flex items-center gap-2"
                              >
                                {updatingTrackingStatusOrderId === order.id ? (
                                  <Loader2 size={14} className="animate-spin" />
                                ) : null}
                                Guardar estado
                              </button>
                              {order.trackingStatusUpdatedAt && (
                                <p className="text-xs text-slate-500">
                                  Última actualización: {formatDateTimeAr(order.trackingStatusUpdatedAt)}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Order Date */}
                      <div className="bg-slate-900/30 rounded-xl p-4">
                        <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold mb-3">
                          <Calendar size={14} />
                          <span>FECHA</span>
                        </div>
                        <p className="text-white text-sm">{dateInfo.full}</p>
                        <p className="text-slate-400 text-sm">a las {dateInfo.time} hs</p>
                      </div>
                    </div>

                    {/* Products */}
                    <div className="mt-4">
                      {showRefundHint && (
                        <div className="mb-3 rounded-xl border border-amber-600/30 bg-amber-900/20 px-4 py-3 text-sm text-amber-100">
                          Esta orden tiene un <strong>reembolso parcial</strong>. Al facturar (Factura B u otro tipo) se usa el importe neto cobrado:
                          {' '}<strong>${formatCurrency(String(billableAmount))}</strong>
                          {originalAmount > billableAmount + 0.01 && (
                            <span className="text-amber-300/80"> (total original ${formatCurrency(String(originalAmount))})</span>
                          )}
                        </div>
                      )}
                      <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold mb-3">
                        <Package size={14} />
                        <span>PRODUCTOS</span>
                      </div>
                      <div className="bg-slate-900/30 rounded-xl overflow-hidden">
                        <table className="w-full">
                          <thead>
                            <tr className="border-b border-slate-700/30">
                              <th className="text-left text-[10px] text-slate-500 font-bold uppercase p-3">Producto</th>
                              <th className="text-left text-[10px] text-slate-500 font-bold uppercase p-3">SKU</th>
                              <th className="text-center text-[10px] text-slate-500 font-bold uppercase p-3">Cant.</th>
                            </tr>
                          </thead>
                          <tbody>
                            {order.products.map((product, i) => (
                              <tr key={i} className="border-b border-slate-700/20 last:border-0">
                                <td className="p-3 text-white text-sm">{product.name}</td>
                                <td className="p-3 text-slate-400 text-xs font-mono">{product.sku || '-'}</td>
                                <td className="p-3 text-center text-cyan-400 font-bold">{product.quantity}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {!loading && totalPages > 1 && (
        <div className="mt-6 pb-2">
          <div className="flex flex-wrap justify-center items-center gap-2">
            <span className="text-xs text-slate-500 px-2">
              Página {page} de {totalPages}
            </span>
          </div>
          <div className="mt-2 flex flex-wrap justify-center items-center gap-2">
          <button
            onClick={() => setPage(1)}
            disabled={page === 1}
            className="h-10 px-3 bg-slate-800/50 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-700/50 transition-colors text-slate-200 text-sm font-bold"
          >
            «
          </button>
          <button
            onClick={() => setPage(p => Math.max(1, p - 1))}
            disabled={page === 1}
            className="h-10 px-3 bg-slate-800/50 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-700/50 transition-colors text-slate-200 text-sm font-bold"
          >
            <ChevronLeft size={16} className="text-white" />
          </button>
          
          <div className="flex items-center gap-1 px-1">
            {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
              let pageNum;
              if (totalPages <= 5) {
                pageNum = i + 1;
              } else if (page <= 3) {
                pageNum = i + 1;
              } else if (page >= totalPages - 2) {
                pageNum = totalPages - 4 + i;
              } else {
                pageNum = page - 2 + i;
              }
              return (
                <button
                  key={pageNum}
                  onClick={() => setPage(pageNum)}
                  className={`w-10 h-10 rounded-xl font-bold text-sm transition-all ${
                    page === pageNum
                      ? 'bg-cyan-600 text-white shadow-lg shadow-cyan-900/30'
                      : 'bg-slate-800/50 text-slate-400 hover:bg-slate-700/50 hover:text-white'
                  }`}
                >
                  {pageNum}
                </button>
              );
            })}
          </div>

          <button
            onClick={() => setPage(p => Math.min(totalPages, p + 1))}
            disabled={page === totalPages}
            className="h-10 px-3 bg-slate-800/50 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-700/50 transition-colors text-slate-200 text-sm font-bold"
          >
            <ChevronRight size={16} className="text-white" />
          </button>
          <button
            onClick={() => setPage(totalPages)}
            disabled={page === totalPages}
            className="h-10 px-3 bg-slate-800/50 rounded-xl disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-700/50 transition-colors text-slate-200 text-sm font-bold"
          >
            »
          </button>
        </div>
        </div>
      )}
      {exchangeOrder && (
        <UrbanCityExchangeModal
          order={exchangeOrder as any}
          isExpress={hasExpressShipping(exchangeOrder)}
          onClose={() => setExchangeOrder(null)}
          onCreated={() => setExchangeCounts((c) => ({ ...c, [String(exchangeOrder.id)]: (c[String(exchangeOrder.id)] || 0) + 1 }))}
        />
      )}
    </div>
  );
};

export default TiendaNubeOrders;
