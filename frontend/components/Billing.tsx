import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../services/api';
import { getRemitente } from '../services/apiIntegration';
import {
  buildWholesaleCreditNoteHtml,
  buildWholesaleDebitNoteHtml,
  buildWholesaleFacturaHtml,
  mergeServerInvoiceIntoOrder,
  type ManualFacturaFields,
} from '../utils/wholesaleInvoiceHtml';
import { buildPaymentReceiptHtml } from '../utils/paymentReceiptHtml';
import {
  PAYMENT_METHODS,
  isPaymentMethod,
  normalizePaymentMethod,
  paymentMethodLabel,
  type PaymentMethodValue,
} from '../utils/paymentMethods';
import { Customer, Order, Payment, Product, Role, User } from '../types';
import EmitDebitNoteModal from './EmitDebitNoteModal';
import { FileSpreadsheet, Filter, RefreshCw, Search, Eye, Loader2, Percent, RefreshCcw, FileMinus, ExternalLink, Printer, MoreHorizontal, ChevronDown, Download, Upload, Wallet, FilePlus, FileText, Pencil, Trash2 } from 'lucide-react';
import { useNotification } from '../context/NotificationContext';
import { formatMoneyAr } from '../utils/moneyFormat';
import { formatOrderDate, todayYmdArgentina, tryYmdArgentina } from '../utils/formatDate';
import { getStoredOrdersListFilters, setStoredOrdersListFilters } from '../utils/ordersListFilters';
import { buildCityFilterOptions, cityMatchesFilter } from '../utils/cityNormalize';

const FACTURA_MANUAL_DATA_KEY = 'lupo_factura_manual_data_by_order';
const BILLING_PAGE_SIZE = 25;
const PAYMENTS_PAGE_SIZE = 25;

interface BillingProps {
  role: Role;
  customers: Customer[];
  users?: User[];
  products?: Product[];
  /** Permite navegar a otras vistas del app (ej. ir a Pedidos filtrado por el order_id de la factura). */
  onNavigate?: (view: string) => void;
}

const Billing: React.FC<BillingProps> = ({ role, customers, users = [], products = [], onNavigate }) => {
  const { showToast, showConfirm } = useNotification();
  const isSeller = role === Role.SELLER;
  const canAfipInvoiceActions = role === Role.ADMIN || role === Role.WAREHOUSE || role === Role.DEPOSITO;
  const defaultRetPerMonth = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  })();
  const [activeView, setActiveView] = useState<'billing' | 'payments'>('billing');
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [desde, setDesde] = useState<string>('');
  const [hasta, setHasta] = useState<string>('');
  const [customerId, setCustomerId] = useState<string>('ALL');
  const [province, setProvince] = useState<string>('ALL');
  const [tipo, setTipo] = useState<'ALL' | 'FACTURA' | 'NC' | 'ND'>('ALL');

  const [payments, setPayments] = useState<Payment[]>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [paymentModalMode, setPaymentModalMode] = useState<'create' | 'link' | 'edit'>('create');
  const [linkTargetPayment, setLinkTargetPayment] = useState<Payment | null>(null);
  /** Pago real en BD si el recibo importado ya fue materializado (para saldos al imputar). */
  const [linkResolvedPaymentId, setLinkResolvedPaymentId] = useState<string | undefined>(undefined);
  const [importingPaymentsExcel, setImportingPaymentsExcel] = useState(false);
  const [exportingByCustomerFile, setExportingByCustomerFile] = useState(false);
  const [exportingMovimientosSistema, setExportingMovimientosSistema] = useState(false);
  const [exportingJurisdiccionMl, setExportingJurisdiccionMl] = useState(false);
  const [importingAgipPadron, setImportingAgipPadron] = useState(false);
  const [billingPage, setBillingPage] = useState(1);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [retPerMonth, setRetPerMonth] = useState<string>(defaultRetPerMonth);

  const parseMoneyInput = (raw: string): number => {
    const s = String(raw ?? '').trim().replace(/\s/g, '').replace(/\$/g, '');
    if (!s) return 0;
    const hasComma = s.includes(',');
    const hasDot = s.includes('.');
    if (hasComma && hasDot) {
      // Formato típico AR: 1.234.567,89
      const normalized = s.replace(/\./g, '').replace(',', '.');
      const n = Number(normalized);
      return Number.isFinite(n) ? n : NaN;
    }
    if (hasComma) {
      // Ej: 1234,56
      const n = Number(s.replace(',', '.'));
      return Number.isFinite(n) ? n : NaN;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  };
  const paymentsExcelInputRef = useRef<HTMLInputElement | null>(null);
  const billingCustomersFileInputRef = useRef<HTMLInputElement | null>(null);
  const agipPadronInputRef = useRef<HTMLInputElement | null>(null);
  const [payReceipt, setPayReceipt] = useState('');
  const [payReceiptLoading, setPayReceiptLoading] = useState(false);
  const [payDate, setPayDate] = useState<string>(todayYmdArgentina());
  const [payCustomerId, setPayCustomerId] = useState<string>('ALL');
  const [payInvoiceIds, setPayInvoiceIds] = useState<string[]>([]);
  const [payOrderIds, setPayOrderIds] = useState<string[]>([]);
  const [paySellerId, setPaySellerId] = useState<string>('');
  const [payAmount, setPayAmount] = useState<string>('');
  const [payRetention, setPayRetention] = useState<string>('');
  const [payNotes, setPayNotes] = useState<string>('');
  const [payMethod, setPayMethod] = useState<PaymentMethodValue | ''>('');
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [invoiceOutstanding, setInvoiceOutstanding] = useState<Record<string, number>>({});
  const [payAllocPreview, setPayAllocPreview] = useState<Awaited<
    ReturnType<typeof api.previewPaymentAllocation>
  > | null>(null);
  const [payPreviewLoading, setPayPreviewLoading] = useState(false);
  const [linkFacturaOptions, setLinkFacturaOptions] = useState<
    Array<{ invoiceId: string; label: string; customerId: string }>
  >([]);
  const [linkFacturasLoading, setLinkFacturasLoading] = useState(false);
  const [linkPedidoOptions, setLinkPedidoOptions] = useState<
    Array<{ orderId: string; label: string; customerId: string }>
  >([]);
  const [createPedidoOptions, setCreatePedidoOptions] = useState<
    Array<{ orderId: string; label: string; customerId: string }>
  >([]);
  const [linkPedidosLoading, setLinkPedidosLoading] = useState(false);
  const [orderOutstanding, setOrderOutstanding] = useState<Record<string, number>>({});
  const [issuerFromApi, setIssuerFromApi] = useState<{ cuit: string; businessName: string; address: string; city: string } | null>(null);
  /** Datos completos del remitente (incluye CAI). Necesarios para imprimir el CAI en remitos/facturas. */
  const [remitenteFromApi, setRemitenteFromApi] = useState<any>(null);
  const [billingExportCuitsText, setBillingExportCuitsText] = useState('');
  const [billingRecalcOrderId, setBillingRecalcOrderId] = useState<string | null>(null);
  const [billingReemitOrderId, setBillingReemitOrderId] = useState<string | null>(null);
  /** Pedido para el que se está emitiendo una NC por el total desde la pantalla de facturación. */
  const [billingEmitNCOrderId, setBillingEmitNCOrderId] = useState<string | null>(null);
  const [ndOrder, setNdOrder] = useState<Order | null>(null);
  const [ndModalLoading, setNdModalLoading] = useState<string | null>(null);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [advancedToolsOpen, setAdvancedToolsOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [showManualComprobanteModal, setShowManualComprobanteModal] = useState(false);
  const [manualTipo, setManualTipo] = useState<'FACTURA' | 'NC'>('FACTURA');
  const [manualCustomerId, setManualCustomerId] = useState('ALL');
  const [manualFecha, setManualFecha] = useState(() => todayYmdArgentina());
  const [manualLetra, setManualLetra] = useState<'A' | 'B'>('B');
  const [manualPuntoVta, setManualPuntoVta] = useState('21');
  const [manualNumero, setManualNumero] = useState('');
  const [manualCae, setManualCae] = useState('');
  const [manualImporteBruto, setManualImporteBruto] = useState('');
  const [manualEditingId, setManualEditingId] = useState<string | null>(null);
  const [manualHasPdf, setManualHasPdf] = useState(false);
  const [manualAgip, setManualAgip] = useState('');
  const [manualNotes, setManualNotes] = useState('');
  const [manualRefKey, setManualRefKey] = useState('');
  const [manualRefs, setManualRefs] = useState<
    Array<{ invoiceId?: string; manualComprobanteId?: string; label: string }>
  >([]);
  const [manualRefsLoading, setManualRefsLoading] = useState(false);
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [manualSinDetalle, setManualSinDetalle] = useState(false);
  const [manualPdfFile, setManualPdfFile] = useState<File | null>(null);
  const manualPdfInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    api.getAfipIssuer().then(setIssuerFromApi).catch(() => setIssuerFromApi(null));
    api.getRemitenteServer().then(setRemitenteFromApi).catch(() => setRemitenteFromApi(null));
  }, []);

  const mergedRemitenteForFactura = () => {
    const localRemitente = getRemitente();
    const mergeSoft = (base: any, extra: any): any => {
      if (!extra) return { ...base };
      const out: any = { ...base };
      for (const k of Object.keys(extra)) {
        const v = (extra as any)[k];
        if (v === undefined || v === null) continue;
        if (typeof v === 'string' && v.trim() === '') continue;
        out[k] = v;
      }
      return out;
    };
    let merged: any = mergeSoft(localRemitente, remitenteFromApi);
    if (issuerFromApi && (issuerFromApi.businessName || issuerFromApi.cuit)) {
      merged = mergeSoft(merged, issuerFromApi);
    }
    merged.logoUrl = localRemitente.logoUrl;
    return merged;
  };

  const openBillingNdModal = async (orderId: string) => {
    setNdModalLoading(orderId);
    try {
      const orders = await api.getOrders({ includeArchived: true, orderId });
      const order = orders.find((o) => o.id === orderId) as Order | undefined;
      if (!order) {
        showToast('error', 'Pedido no encontrado');
        return;
      }
      if (!order.invoice) {
        showToast('error', 'Este pedido no tiene factura AFIP');
        return;
      }
      let orderForNd = order;
      try {
        const latestInv = await api.getOrderInvoice(orderId);
        if (latestInv) {
          orderForNd = mergeServerInvoiceIntoOrder(order, latestInv as Record<string, unknown>);
        }
      } catch {
        /* usar datos del listado */
      }
      setNdOrder(orderForNd);
    } catch (err: unknown) {
      const e = err as { message?: string };
      showToast('error', e?.message || 'No se pudo cargar el pedido');
    } finally {
      setNdModalLoading(null);
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const data = await api.getBilling({
        desde: desde || undefined,
        hasta: hasta || undefined,
        customerId: customerId !== 'ALL' ? customerId : undefined,
        province: province !== 'ALL' ? province : undefined,
        tipo: tipo === 'ALL' ? undefined : tipo
      });
      setItems(data);
    } catch (err: any) {
      showToast('error', err?.message || 'Error cargando facturación');
    }
    setLoading(false);
  };

  const loadPayments = async () => {
    setLoadingPayments(true);
    try {
      const rows = await api.getPayments({
        desde: desde || undefined,
        hasta: hasta || undefined,
        customerId: customerId !== 'ALL' ? customerId : undefined,
        province: province !== 'ALL' ? province : undefined,
      });
      setPayments(Array.isArray(rows) ? (rows as any) : []);
    } catch (err: any) {
      showToast('error', err?.message || 'Error cargando pagos');
    }
    setLoadingPayments(false);
  };

  useEffect(() => {
    load();
    loadPayments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleExport = async () => {
    try {
      await api.exportBilling({
        desde: desde || undefined,
        hasta: hasta || undefined,
        customerId: customerId !== 'ALL' ? customerId : undefined,
        province: province !== 'ALL' ? province : undefined,
        tipo: tipo === 'ALL' ? undefined : tipo
      });
      showToast('success', 'Descarga iniciada');
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando facturación');
    }
  };

  const handleOpenPrint = async () => {
    try {
      await api.openBillingPrint({
        desde: desde || undefined,
        hasta: hasta || undefined,
        customerId: customerId !== 'ALL' ? customerId : undefined,
        province: province !== 'ALL' ? province : undefined,
        tipo: tipo === 'ALL' ? undefined : tipo
      });
    } catch (err: any) {
      showToast('error', err?.message || 'Error abriendo listado para imprimir');
    }
  };

  const handleExportPendingDetail = async () => {
    try {
      await api.exportSaldosPendientesDetalle();
      showToast('success', 'Descarga iniciada');
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando saldos pendientes detallados');
    }
  };

  const handleExportMovimientosSistema = async () => {
    setExportingMovimientosSistema(true);
    try {
      await api.exportSaldosMovimientosSistema();
      showToast('success', 'Excel del sistema descargado (facturas, NC y recibos)');
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando movimientos del sistema');
    } finally {
      setExportingMovimientosSistema(false);
    }
  };

  const handleExportRetPerTxt = async () => {
    const month = (retPerMonth || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) {
      showToast('error', 'Elegí un Mes RetPer válido (formato YYYY-MM, ej. 2026-04).');
      return;
    }
    try {
      await api.exportRetPerTxt({
        month,
        province: province !== 'ALL' ? province : undefined,
        customerId: customerId !== 'ALL' ? customerId : undefined
      });
      showToast('success', 'TXT Ret/Per descargado');
    } catch (err: any) {
      const msg =
        err?.response?.data?.message ||
        (typeof err?.response?.data === 'string' ? err.response.data : null) ||
        err?.message ||
        'Error exportando TXT Ret/Per';
      showToast('error', msg);
    }
  };

  /** Excel de facturas del Facturador de Mercado Libre, mismo formato que Ventas por jurisdicción. */
  const handleExportVentasJurisdiccionMl = async () => {
    const d = (desde || '').trim();
    const h = (hasta || '').trim();
    if (!d || !h) {
      showToast('error', 'Elegí Desde y Hasta. Para marzo y abril, por ejemplo, 2026-03-01 y 2026-04-30.');
      return;
    }
    setExportingJurisdiccionMl(true);
    showToast('info', 'Consultando AFIP y armando el Excel de Mercado Libre. Puede tardar un minuto.');
    try {
      const result = await api.exportVentasJurisdiccionMl({ desde: d, hasta: h });
      if (result.incomplete) {
        showToast(
          'warning',
          `Se descargaron ${result.count} comprobantes. AFIP todavía no cubre todo el rango: volvé a descargar las mismas fechas para completar marzo y abril.`
        );
      } else if (result.count === 0) {
        showToast('warning', 'No hay facturas de Mercado Libre en ese rango.');
      } else {
        showToast('success', `Excel de Mercado Libre descargado (${result.count} comprobantes).`);
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando Ventas por Jurisdicción de Mercado Libre');
    } finally {
      setExportingJurisdiccionMl(false);
    }
  };

  /** Exporta Excel "Ventas por Jurisdicción" para el rango de fechas seleccionado. */
  const handleExportVentasJurisdiccion = async () => {
    const d = (desde || '').trim();
    const h = (hasta || '').trim();
    if (!d || !h) {
      showToast('error', 'Elegí "Desde" y "Hasta" para exportar Ventas por Jurisdicción.');
      return;
    }
    try {
      await api.exportVentasJurisdiccion({ desde: d, hasta: h });
      showToast('success', 'Excel de Ventas por Jurisdicción descargado.');
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando Ventas por Jurisdicción');
    }
  };

  const handleExportBillingFromCustomersFile = async (file: File | null) => {
    const month = (retPerMonth || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) {
      showToast('error', 'Mes inválido. Usá Mes RetPer en formato YYYY-MM (ej. 2026-04).');
      return;
    }
    const cuitsList = billingExportCuitsText.trim();
    if (!file && !cuitsList) {
      showToast('error', 'Pegá CUIT en la lista de abajo o elegí un archivo Excel.');
      return;
    }
    setExportingByCustomerFile(true);
    try {
      await api.exportBillingByCustomersFile({
        month,
        file: file ?? undefined,
        cuitsList: cuitsList || undefined
      });
      showToast('success', `Comprobantes exportados para ${month} (facturas + NC).`);
    } catch (err: any) {
      showToast('error', err?.message || 'Error exportando comprobantes por clientes');
    } finally {
      setExportingByCustomerFile(false);
      if (billingCustomersFileInputRef.current) billingCustomersFileInputRef.current.value = '';
    }
  };

  const handleImportPaymentsExcel = async (filesList: FileList | null) => {
    const files = filesList ? Array.from(filesList) : [];
    if (files.length === 0) return;
    setImportingPaymentsExcel(true);
    try {
      const res = await api.importPaymentsExcel(files);
      const importedMsg = `Importación finalizada: ${res.imported} importados, ${res.duplicated} duplicados, ${res.notFound?.length || 0} clientes sin match.`;
      showToast('success', importedMsg);
      await loadPayments();
    } catch (err: any) {
      showToast('error', err?.message || 'Error importando pagos desde Excel');
    } finally {
      setImportingPaymentsExcel(false);
      if (paymentsExcelInputRef.current) paymentsExcelInputRef.current.value = '';
    }
  };

  const handleImportAgipPadronTxt = async (file: File | null) => {
    if (!file) return;
    setImportingAgipPadron(true);
    try {
      const periodFromFilename = (() => {
        const mMyyyy = file.name.match(/(\d{2})(\d{4})(?!\d)/); // ARDJU...052026.txt => 202605
        if (mMyyyy) return `${mMyyyy[2]}${mMyyyy[1]}`;
        const yyyymm = file.name.match(/(20\d{2})(0[1-9]|1[0-2])(?!\d)/);
        if (yyyymm) return `${yyyymm[1]}${yyyymm[2]}`;
        return '';
      })();
      const periodFallback = (retPerMonth || hasta || desde || todayYmdArgentina()).replace(/-/g, '').slice(0, 7).replace('-', '');
      const period = periodFromFilename || periodFallback;
      const CHUNK_LINES = 1000;
      const CHARS_PER_READ = 2 * 1024 * 1024; // 2MB por lectura para no cargar todo el TXT en memoria
      const shouldUseChunkImport = file.size > 70 * 1024 * 1024;

      const importInChunks = async () => {
        await api.importAgipPadronStart(period);
        let offset = 0;
        let carry = '';
        let batch: Array<{ cuit: string; alicuota: number }> = [];
        let importedTotal = 0;

        const flushBatch = async () => {
          if (batch.length === 0) return;
          const resChunk = await api.importAgipPadronChunk({ period, rows: batch });
          importedTotal += Number(resChunk.imported || 0);
          batch = [];
        };

        while (offset < file.size) {
          const text = await file.slice(offset, offset + CHARS_PER_READ).text();
          offset += CHARS_PER_READ;
          const merged = carry + text;
          const lines = merged.split(/\r?\n/);
          carry = lines.pop() || '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            const cols = line.split(';');
            if (cols.length < 9) continue;
            const cuit = String(cols[3] || '').replace(/\D/g, '').slice(0, 11);
            if (cuit.length !== 11) continue;
            const a1 = Number(String(cols[7] || '0').replace(',', '.')) || 0;
            const a2 = Number(String(cols[8] || '0').replace(',', '.')) || 0;
            batch.push({ cuit, alicuota: Math.max(a1, a2) });
            if (batch.length >= CHUNK_LINES) await flushBatch();
          }
        }

        const tail = carry.trim();
        if (tail) {
          const cols = tail.split(';');
          if (cols.length >= 9) {
            const cuit = String(cols[3] || '').replace(/\D/g, '').slice(0, 11);
            if (cuit.length === 11) {
              const a1 = Number(String(cols[7] || '0').replace(',', '.')) || 0;
              const a2 = Number(String(cols[8] || '0').replace(',', '.')) || 0;
              batch.push({ cuit, alicuota: Math.max(a1, a2) });
            }
          }
        }
        await flushBatch();
        showToast('success', `Padrón AGIP importado: ${importedTotal} CUIT(s) (${period}).`);
      };

      if (shouldUseChunkImport) {
        await importInChunks();
      } else {
        try {
          const res = await api.importAgipPadron({ file, period });
          showToast('success', `${res.message}: ${res.imported} CUIT(s) (${res.period}).`);
        } catch (uploadErr: any) {
          if (String(uploadErr?.message || '').includes('413')) {
            await importInChunks();
          } else {
            throw uploadErr;
          }
        }
      }
    } catch (err: any) {
      showToast('error', err?.message || 'Error importando padrón AGIP');
    } finally {
      setImportingAgipPadron(false);
      if (agipPadronInputRef.current) agipPadronInputRef.current.value = '';
    }
  };

  const mapBillingRowsToFacturaOptions = (billingRows: any[]) =>
    billingRows
      .filter((x) => x?.tipo === 'FACTURA')
      .map((x) => {
        const hasAfipNumber = Number.isFinite(Number(x.puntoVta)) && Number.isFinite(Number(x.numeroDesde));
        const afipPrefix = x.cbteTipo === 1 ? 'A' : x.cbteTipo === 6 ? 'B' : '';
        const comprobante = hasAfipNumber
          ? `${afipPrefix} ${String(Number(x.puntoVta)).padStart(5, '0')}-${String(Number(x.numeroDesde)).padStart(8, '0')}`.trim()
          : String(x.numeroDesde || x.numeroHasta || '').trim() || 'Comprobante s/n';
        return {
          invoiceId: x.id,
          label: `${comprobante} — ${x.customerBusinessName || ''} — ${formatOrderDate(x.fecha)} — $${formatMoneyAr(Number(x.importe || 0))}`.trim(),
          customerId: x.customerId
        };
      });

  const mapLinkableRowsToPedidoOptions = (
    rows: Awaited<ReturnType<typeof api.getLinkableOrdersForPayment>>
  ) =>
    rows.map((o) => {
      const dateLabel = formatOrderDate(o.date);
      const ref = o.remitoNumber ? `Remito ${o.remitoNumber}` : `Pedido ${String(o.orderId).slice(0, 8)}`;
      return {
        orderId: o.orderId,
        label: `${ref} — ${dateLabel} — pend. $${formatMoneyAr(o.outstanding)}`.trim(),
        customerId: o.customerId,
        outstanding: o.outstanding
      };
    });

  const applyPedidoOptions = (
    rows: Awaited<ReturnType<typeof api.getLinkableOrdersForPayment>>,
    setter: React.Dispatch<
      React.SetStateAction<Array<{ orderId: string; label: string; customerId: string }>>
    >
  ) => {
    const opts = mapLinkableRowsToPedidoOptions(rows);
    setter(opts);
    const m: Record<string, number> = {};
    for (const o of opts) {
      if (o.outstanding != null) m[o.orderId] = o.outstanding;
    }
    setOrderOutstanding((prev) => ({ ...prev, ...m }));
  };

  const facturaOptions = useMemo(() => mapBillingRowsToFacturaOptions(items), [items]);

  /** Facturas del modal de pago: solo las del cliente elegido (misma lista que la grilla según filtros actuales). */
  const facturaOptionsForPayment = useMemo(() => {
    if (!payCustomerId || payCustomerId === 'ALL') return [];
    return facturaOptions.filter((f) => f.customerId === payCustomerId);
  }, [facturaOptions, payCustomerId]);

  const facturaOptionsInModal = useMemo(() => {
    if (paymentModalMode === 'link' || paymentModalMode === 'edit') return linkFacturaOptions;
    return facturaOptionsForPayment;
  }, [paymentModalMode, linkFacturaOptions, facturaOptionsForPayment]);

  const pedidoOptionsInModal = useMemo(() => {
    if (paymentModalMode === 'link' || paymentModalMode === 'edit') return linkPedidoOptions;
    return createPedidoOptions;
  }, [paymentModalMode, linkPedidoOptions, createPedidoOptions]);

  const openCreatePaymentModal = () => {
    setPaymentModalMode('create');
    setLinkTargetPayment(null);
    setLinkResolvedPaymentId(undefined);
    setPayReceipt('');
    setPayDate(todayYmdArgentina());
    setPayCustomerId('ALL');
    setPayInvoiceIds([]);
    setPayOrderIds([]);
    setPaySellerId('');
    setPayAmount('');
    setPayRetention('');
    setPayNotes('');
    setPayMethod('');
    setCreatePedidoOptions([]);
    setShowPaymentModal(true);
    setPayReceiptLoading(true);
    api
      .getNextReceiptNumber()
      .then((r) => setPayReceipt(String(r?.receiptNumber || '').trim()))
      .catch(() => {
        setPayReceipt('');
        showToast('error', 'No se pudo calcular el número. Se asigna al guardar.');
      })
      .finally(() => setPayReceiptLoading(false));
  };

  const openLinkPaymentModal = (p: Payment) => {
    const isImported = p.source === 'imported' || String(p.id || '').startsWith('mm-');
    setPaymentModalMode('link');
    setLinkTargetPayment(p);
    setLinkResolvedPaymentId(undefined);
    setPayReceipt(p.receiptNumber || '');
    setPayDate(String(p.date || '').slice(0, 10));
    setPayCustomerId(p.customerId);
    setPayInvoiceIds(
      (Array.isArray(p.invoiceIds) ? p.invoiceIds : p.invoiceId ? [p.invoiceId] : []).filter(
        (id) => id && !id.startsWith('mm-')
      )
    );
    setPayOrderIds(
      (Array.isArray(p.orderIds) ? p.orderIds : p.orderId ? [p.orderId] : []).filter(Boolean)
    );
    setPaySellerId(p.sellerId || '');
    setPayAmount(String(p.amount ?? ''));
    setPayNotes(p.notes || '');
    setShowPaymentModal(true);
    setLinkFacturasLoading(true);
    setLinkPedidosLoading(true);

    const loadOptions = () => {
      api
        .getBilling({ customerId: p.customerId, tipo: 'FACTURA' })
        .then((rows) => setLinkFacturaOptions(mapBillingRowsToFacturaOptions(Array.isArray(rows) ? rows : [])))
        .catch(() => {
          setLinkFacturaOptions([]);
          showToast('error', 'No se pudieron cargar las facturas del cliente.');
        })
        .finally(() => setLinkFacturasLoading(false));
      api
        .getLinkableOrdersForPayment(p.customerId)
        .then((rows) => applyPedidoOptions(rows, setLinkPedidoOptions))
        .catch(() => {
          setLinkPedidoOptions([]);
          showToast('error', 'No se pudieron cargar los pedidos del cliente.');
        })
        .finally(() => setLinkPedidosLoading(false));
    };

    if (isImported && p.customerId && p.importedLineOrder) {
      api
        .getImportedReceiptLinkInfo(p.customerId, p.importedLineOrder)
        .then((info) => {
          if (info.paymentId) setLinkResolvedPaymentId(info.paymentId);
          if (info.invoiceIds?.length) setPayInvoiceIds(info.invoiceIds);
          if (info.orderIds?.length) setPayOrderIds(info.orderIds);
        })
        .catch(() => {
          /* sin pago previo en sistema */
        })
        .finally(() => loadOptions());
    } else {
      loadOptions();
    }
  };

  const openEditPaymentModal = (p: Payment) => {
    setPaymentModalMode('edit');
    setLinkTargetPayment(p);
    setLinkResolvedPaymentId(undefined);
    setPayReceipt(p.receiptNumber || '');
    setPayDate(String(p.date || '').slice(0, 10));
    setPayCustomerId(p.customerId);
    setPayInvoiceIds(
      (Array.isArray(p.invoiceIds) ? p.invoiceIds : p.invoiceId ? [p.invoiceId] : []).filter(
        (id) => id && (id.startsWith('mm-fac-') || !id.startsWith('mm-'))
      )
    );
    setPayOrderIds(
      (Array.isArray(p.orderIds) ? p.orderIds : p.orderId ? [p.orderId] : []).filter(Boolean)
    );
    setPaySellerId(p.sellerId || '');
    setPayAmount(String(p.amount ?? ''));
    setPayRetention(Number(p.retentionAmount || 0) > 0.009 ? String(p.retentionAmount) : '');
    setPayNotes(p.notes || '');
    setPayMethod(normalizePaymentMethod(p.paymentMethod) || '');
    setPayReceiptLoading(false);
    setShowPaymentModal(true);
    setLinkFacturasLoading(true);
    setLinkPedidosLoading(true);
    api
      .getBilling({ customerId: p.customerId, tipo: 'FACTURA' })
      .then((rows) => setLinkFacturaOptions(mapBillingRowsToFacturaOptions(Array.isArray(rows) ? rows : [])))
      .catch(() => {
        setLinkFacturaOptions([]);
        showToast('error', 'No se pudieron cargar las facturas del cliente.');
      })
      .finally(() => setLinkFacturasLoading(false));
    api
      .getLinkableOrdersForPayment(p.customerId)
      .then((rows) => applyPedidoOptions(rows, setLinkPedidoOptions))
      .catch(() => {
        setLinkPedidoOptions([]);
        showToast('error', 'No se pudieron cargar los pedidos del cliente.');
      })
      .finally(() => setLinkPedidosLoading(false));
  };

  useEffect(() => {
    if (!showPaymentModal || paymentModalMode !== 'create' || !payCustomerId || payCustomerId === 'ALL') {
      setCreatePedidoOptions([]);
      return;
    }
    let cancelled = false;
    setLinkPedidosLoading(true);
    api
      .getLinkableOrdersForPayment(payCustomerId)
      .then((rows) => {
        if (cancelled) return;
        applyPedidoOptions(rows, setCreatePedidoOptions);
      })
      .catch(() => {
        if (!cancelled) setCreatePedidoOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLinkPedidosLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showPaymentModal, paymentModalMode, payCustomerId]);

  const linkExcludePaymentId =
    (paymentModalMode === 'link' || paymentModalMode === 'edit') && linkTargetPayment
      ? linkResolvedPaymentId ||
        (!String(linkTargetPayment.id || '').startsWith('mm-') ? linkTargetPayment.id : undefined)
      : undefined;

  useEffect(() => {
    if (!showPaymentModal || payInvoiceIds.length === 0) {
      setInvoiceOutstanding({});
      return;
    }
    let cancelled = false;
    api
      .getInvoicesOutstanding(payInvoiceIds, linkExcludePaymentId)
      .then((rows) => {
        if (cancelled) return;
        const m: Record<string, number> = {};
        for (const r of rows) m[r.invoiceId] = r.outstanding;
        setInvoiceOutstanding(m);
      })
      .catch(() => {
        if (!cancelled) setInvoiceOutstanding({});
      });
    return () => {
      cancelled = true;
    };
  }, [showPaymentModal, payInvoiceIds, linkExcludePaymentId]);

  useEffect(() => {
    if (!showPaymentModal || payOrderIds.length === 0) {
      setOrderOutstanding({});
      return;
    }
    let cancelled = false;
    api
      .getOrdersOutstanding(payOrderIds, linkExcludePaymentId)
      .then((rows) => {
        if (cancelled) return;
        const m: Record<string, number> = {};
        for (const r of rows) m[r.orderId] = r.outstanding;
        setOrderOutstanding(m);
      })
      .catch(() => {
        if (!cancelled) setOrderOutstanding({});
      });
    return () => {
      cancelled = true;
    };
  }, [showPaymentModal, payOrderIds, linkExcludePaymentId]);

  useEffect(() => {
    if (!showPaymentModal || (payInvoiceIds.length === 0 && payOrderIds.length === 0)) {
      setPayAllocPreview(null);
      return;
    }
    const amount = parseMoneyInput(payAmount || '0');
    if (amount <= 0) {
      setPayAllocPreview(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPayPreviewLoading(true);
      api
        .previewPaymentAllocation(amount, payInvoiceIds, payOrderIds, linkExcludePaymentId)
        .then((p) => {
          if (!cancelled) setPayAllocPreview(p);
        })
        .catch(() => {
          if (!cancelled) setPayAllocPreview(null);
        })
        .finally(() => {
          if (!cancelled) setPayPreviewLoading(false);
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [showPaymentModal, payInvoiceIds, payOrderIds, payAmount, linkExcludePaymentId]);
  const facturaOptionById = useMemo(
    () => new Map(facturaOptions.map((f) => [f.invoiceId, f.label] as const)),
    [facturaOptions]
  );
  const pedidoOptionById = useMemo(
    () => new Map(pedidoOptionsInModal.map((p) => [p.orderId, p.label] as const)),
    [pedidoOptionsInModal]
  );

  const formatDate = (d: any) => formatOrderDate(d == null ? d : String(d));

  const billingTipoBadgeClass = (t: string) => {
    if (t === 'NC') return 'bg-amber-900/40 text-amber-300 border border-amber-700/60';
    if (t === 'ND') return 'bg-violet-900/40 text-violet-300 border border-violet-700/60';
    return 'bg-emerald-900/40 text-emerald-300 border border-emerald-700/60';
  };

  const formatTipo = (item: any) => {
    if (item.sinDetalle) {
      return item.tipo === 'NC' ? 'NC (manual)' : item.tipo === 'ND' ? 'ND (manual)' : 'Factura (manual)';
    }
    if (item.tipo === 'NC') {
      return item.cbteTipo === 3 ? 'NC A' : item.cbteTipo === 8 ? 'NC B' : item.cbteTipo === 13 ? 'NC C' : 'NC';
    }
    if (item.tipo === 'ND') {
      return item.cbteTipo === 2 ? 'ND A' : item.cbteTipo === 7 ? 'ND B' : item.cbteTipo === 12 ? 'ND C' : 'ND';
    }
    return item.cbteTipo === 1 ? 'Factura A' : item.cbteTipo === 6 ? 'Factura B' : item.cbteTipo === 11 ? 'Factura C' : 'Factura';
  };

  const formatComprobanteNumero = (item: any) => {
    if (item.sinDetalle || (!item.puntoVta && !item.numeroDesde)) return 'Sin nº AFIP';
    const numero =
      item.numeroDesde === item.numeroHasta ? item.numeroDesde : `${item.numeroDesde}-${item.numeroHasta}`;
    return `PV ${item.puntoVta} · Nº ${numero}`;
  };

  const openManualPdf = async (item: any) => {
    if (!item?.id) return;
    try {
      await api.openManualComprobantePdf(item.id);
    } catch (err: any) {
      showToast('error', err?.message || 'No se pudo abrir el PDF');
    }
  };

  const handleDeleteManualComprobante = (item: {
    id?: string;
    tipo?: string;
    manual?: boolean;
    customerBusinessName?: string;
  }) => {
    if (!item?.manual || !item?.id) return;
    const tipoLabel = item.tipo === 'NC' ? 'nota de crédito manual' : 'comprobante manual';
    showConfirm({
      title: `Eliminar ${tipoLabel}`,
      message: `¿Eliminar este comprobante${item.customerBusinessName ? ` de ${item.customerBusinessName}` : ''}? Se quitará del saldo y del historial del cliente.`,
      confirmLabel: 'Eliminar',
      onConfirm: async () => {
        try {
          await api.deleteManualComprobante(String(item.id));
          showToast('success', 'Comprobante eliminado');
          setShowManualComprobanteModal(false);
          resetManualComprobanteForm();
          await load();
        } catch (err: any) {
          showToast('error', err?.response?.data?.message || err?.message || 'No se pudo eliminar');
        }
      },
    });
  };

  const handleDeletePayment = (p: any) => {
    const isImported =
      (p.source === 'imported' || String(p.id || '').startsWith('mm-')) &&
      p.importedLineOrder &&
      p.customerId;
    const label = isImported ? 'recibo importado de Tango' : 'recibo';
    showConfirm({
      title: `Eliminar ${label}`,
      message: `¿Eliminar el recibo ${p.receiptNumber || ''} de ${p.customerBusinessName || 'este cliente'}? Se quitará del saldo y de la cuenta corriente.`,
      confirmLabel: 'Eliminar',
      onConfirm: async () => {
        try {
          if (isImported) {
            await api.deletePayment(String(p.id), {
              customerId: p.customerId,
              importedLineOrder: p.importedLineOrder,
            });
          } else {
            await api.deletePayment(p.id);
          }
          showToast('success', 'Recibo eliminado');
          await loadPayments();
          await load();
        } catch (err: any) {
          showToast('error', err?.response?.data?.message || err?.message || 'No se pudo eliminar');
        }
      },
    });
  };

  const handlePrintPayment = async (p: Payment) => {
    let method = normalizePaymentMethod(p.paymentMethod);
    const retentionOnReceipt = Math.max(0, Number(p.retentionAmount || 0));
    const collectedOnReceipt = Number(p.amount || 0) - retentionOnReceipt;
    if (!method && collectedOnReceipt > 0.009) {
      const raw = window.prompt(
        'Medio de cobro (cargo banco):\ntransferencia | echeq | efectivo | deposito',
        'transferencia'
      );
      if (raw == null) return;
      method = normalizePaymentMethod(raw);
      if (!method) {
        showToast('error', 'Medio inválido. Usá: transferencia, echeq, efectivo o deposito');
        return;
      }
      const canPersist =
        !isSeller &&
        p.source !== 'imported' &&
        !String(p.id || '').startsWith('mm-');
      if (canPersist) {
        try {
          await api.updatePaymentMethod(p.id, method);
          setPayments((prev) =>
            prev.map((row) => (row.id === p.id ? { ...row, paymentMethod: method } : row))
          );
        } catch {
          /* igual imprimimos con el medio elegido */
        }
      }
    }

    const customer = customers.find((c) => c.id === p.customerId);
    const invoiceLinks =
      Array.isArray(p.invoiceLinks) && p.invoiceLinks.length > 0
        ? p.invoiceLinks.map((link) => ({
            ...link,
            label: facturaOptionById.get(link.invoiceId) || link.label || link.invoiceId,
          }))
        : (Array.isArray(p.invoiceIds) ? p.invoiceIds : []).map((id) => ({
            invoiceId: id,
            label: facturaOptionById.get(id) || id,
            amountApplied: 0,
            invoiceOutstanding: NaN,
          }));
    const orderLinks =
      Array.isArray(p.orderLinks) && p.orderLinks.length > 0
        ? p.orderLinks.map((link) => ({
            ...link,
            label: pedidoOptionById.get(link.orderId) || link.label || link.orderId,
          }))
        : (Array.isArray(p.orderIds) ? p.orderIds : []).map((id) => ({
            orderId: id,
            label: pedidoOptionById.get(id) || id,
            amountApplied: 0,
            orderOutstanding: NaN,
          }));
    const paymentForPrint: Payment = { ...p, invoiceLinks, orderLinks, paymentMethod: method };
    const html = buildPaymentReceiptHtml({
      payment: paymentForPrint,
      customer,
      remitente: mergedRemitenteForFactura() as any,
    });
    if (!html) {
      showToast('error', 'No se pudo generar el comprobante de pago');
      return;
    }
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(html);
      w.document.close();
    } else {
      showToast('error', 'No se pudo abrir la ventana de impresión (bloqueador de popups?)');
    }
  };

  const handleVer = async (item: any) => {
    if (item?.manual) {
      if (item.hasPdf) {
        await openManualPdf(item);
      } else {
        showToast('info', 'Comprobante manual sin PDF. Usá Editar para modificar datos.');
      }
      return;
    }
    if (!item?.orderId) {
      showToast('error', 'No se encontró el pedido para este comprobante');
      return;
    }

    try {
      const orders = await api.getOrders({ includeArchived: true, orderId: item.orderId });
      const order = orders.find((o) => o.id === item.orderId) as Order | undefined;
      if (!order) {
        showToast('error', 'Pedido no encontrado');
        return;
      }

      if (item.tipo === 'NC' || item.cbteTipo === 3 || item.cbteTipo === 8) {
        const notes = await api.getOrderCreditNotes(order.id);
        const numeroNc = item.numeroDesde ?? item.cbteDesde;
        const pvNc = item.puntoVta ?? item.punto_venta;
        const nc =
          (item.id && notes.find((n) => n.id === item.id)) ||
          (item.cae && notes.find((n) => String(n.cae) === String(item.cae))) ||
          (numeroNc != null &&
            pvNc != null &&
            notes.find(
              (n) =>
                String(n.cbteDesde) === String(numeroNc) &&
                String(n.puntoVta) === String(pvNc)
            ));
        if (!nc) {
          showToast('error', 'No se encontró la nota de crédito correspondiente');
          return;
        }

        const customerNc = customers.find((c) => c.id === order.customerId);
        let orderForPdf = order;
        try {
          const latestInv = await api.getOrderInvoice(order.id);
          if (latestInv) {
            orderForPdf = mergeServerInvoiceIntoOrder(order, latestInv as Record<string, unknown>);
          }
        } catch {
          /* usar factura en memoria */
        }
        const html = buildWholesaleCreditNoteHtml({
          order: orderForPdf,
          nc,
          customer: customerNc,
          products,
          remitente: mergedRemitenteForFactura() as any,
        });
        if (!html) {
          showToast('error', 'No se pudo generar la vista previa de la nota de crédito');
          return;
        }

        const w = window.open('', '_blank');
        if (w) {
          w.document.write(html);
          w.document.close();
        } else {
          showToast('error', 'No se pudo abrir la ventana de vista previa (bloqueador de popups?)');
        }

        return;
      }

      if (item.tipo === 'ND' || item.cbteTipo === 2 || item.cbteTipo === 7) {
        const notes = await api.getOrderDebitNotes(order.id);
        const numeroNd = item.numeroDesde ?? item.cbteDesde;
        const pvNd = item.puntoVta ?? item.punto_venta;
        const nd =
          (item.id && notes.find((n) => n.id === item.id)) ||
          (item.cae && notes.find((n) => String(n.cae) === String(item.cae))) ||
          (numeroNd != null &&
            pvNd != null &&
            notes.find(
              (n) =>
                String(n.cbteDesde) === String(numeroNd) &&
                String(n.puntoVta) === String(pvNd)
            ));
        if (!nd) {
          showToast('error', 'No se encontró la nota de débito correspondiente');
          return;
        }

        const customerNd = customers.find((c) => c.id === order.customerId);
        let orderForPdf = order;
        try {
          const latestInv = await api.getOrderInvoice(order.id);
          if (latestInv) {
            orderForPdf = mergeServerInvoiceIntoOrder(order, latestInv as Record<string, unknown>);
          }
        } catch {
          /* usar factura en memoria */
        }
        const html = buildWholesaleDebitNoteHtml({
          order: orderForPdf,
          nd,
          customer: customerNd,
          products,
          remitente: mergedRemitenteForFactura() as any,
        });
        if (!html) {
          showToast('error', 'No se pudo generar la vista previa de la nota de débito');
          return;
        }

        const w = window.open('', '_blank');
        if (w) {
          w.document.write(html);
          w.document.close();
        } else {
          showToast('error', 'No se pudo abrir la ventana de vista previa (bloqueador de popups?)');
        }

        return;
      }

      if (!order.invoice) {
        showToast('error', 'Este pedido no tiene factura AFIP');
        return;
      }

      let orderForFactura: Order = order;
      try {
        const latestInv = await api.getOrderInvoice(order.id);
        if (latestInv) {
          orderForFactura = mergeServerInvoiceIntoOrder(order, latestInv as Record<string, unknown>);
        }
      } catch {
        /* seguir con datos del listado */
      }

      let manualFromLs: ManualFacturaFields | undefined;
      try {
        const raw = localStorage.getItem(FACTURA_MANUAL_DATA_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, ManualFacturaFields>;
          manualFromLs = parsed[order.id];
        }
      } catch {
        /* ignore */
      }
      const customer = customers.find((c) => c.id === order.customerId);
      const manual: ManualFacturaFields =
        manualFromLs ??
        ({
          transportNumber: (customer?.transportNumber ?? '').toString().trim(),
          remitoNumber: (customer?.remitoNumber ?? '').toString().trim(),
          saleCondition: (customer?.saleCondition ?? 'Cuenta Corriente').toString().trim(),
        } as const);

      const html = buildWholesaleFacturaHtml({
        order: orderForFactura,
        customer,
        products,
        remitente: mergedRemitenteForFactura() as any,
        manual,
      });
      if (!html) {
        showToast('error', 'No se pudo generar la vista previa de factura');
        return;
      }

      const w = window.open('', '_blank');
      if (w) {
        w.document.write(html);
        w.document.close();
      } else {
        showToast('error', 'No se pudo abrir la ventana de vista previa (bloqueador de popups?)');
      }
    } catch (err: any) {
      console.error('Error cargando orden para vista previa', err);
      showToast('error', err?.message || 'Error cargando vista previa de comprobante');
    }
  };

  const filteredCount = items.length;
  const customerCityById = useMemo(() => {
    const out = new Map<string, string>();
    for (const c of customers) out.set(String(c.id), (c.city || '').toString());
    return out;
  }, [customers]);
  const provinceOptions = useMemo(() => {
    const cities = customers.map((c) => (c.city || '').toString().trim()).filter(Boolean);
    return buildCityFilterOptions(cities);
  }, [customers]);
  const customersFilteredByProvince = useMemo(() => {
    if (province === 'ALL') return customers;
    return customers.filter((c) => cityMatchesFilter((c.city || '').toString(), province));
  }, [customers, province]);
  const normalizeDateKey = (v: any): string => {
    if (v == null || v === '') return '';
    return tryYmdArgentina(v) ?? '';
  };
  const filteredBillingItems = useMemo(() => {
    return items.filter((it: any) => {
      const dateKey = normalizeDateKey(it.fecha);
      if (desde && dateKey && dateKey < desde) return false;
      if (hasta && dateKey && dateKey > hasta) return false;
      if (customerId !== 'ALL' && String(it.customerId || '') !== customerId) return false;
      if (province !== 'ALL') {
        const city = customerCityById.get(String(it.customerId || '')) || '';
        if (!cityMatchesFilter(city, province)) return false;
      }
      if (tipo !== 'ALL' && String(it.tipo || '') !== tipo) return false;
      return true;
    });
  }, [items, desde, hasta, customerId, province, tipo, customerCityById]);
  const filteredPayments = useMemo(() => {
    return payments.filter((p: any) => {
      const dateKey = normalizeDateKey(p.date);
      if (desde && dateKey && dateKey < desde) return false;
      if (hasta && dateKey && dateKey > hasta) return false;
      if (customerId !== 'ALL' && String(p.customerId || '') !== customerId) return false;
      if (province !== 'ALL') {
        const city = customerCityById.get(String(p.customerId || '')) || '';
        if (!cityMatchesFilter(city, province)) return false;
      }
      return true;
    });
  }, [payments, desde, hasta, customerId, province, customerCityById]);

  const filteredCountDisplay = filteredBillingItems.length;
  const pagedItems = useMemo(() => {
    const start = (billingPage - 1) * BILLING_PAGE_SIZE;
    return filteredBillingItems.slice(start, start + BILLING_PAGE_SIZE);
  }, [filteredBillingItems, billingPage]);
  const billingTotalPages = Math.max(1, Math.ceil(filteredBillingItems.length / BILLING_PAGE_SIZE));

  const pagedPayments = useMemo(() => {
    const start = (paymentsPage - 1) * PAYMENTS_PAGE_SIZE;
    return filteredPayments.slice(start, start + PAYMENTS_PAGE_SIZE);
  }, [filteredPayments, paymentsPage]);
  const paymentsTotalPages = Math.max(1, Math.ceil(filteredPayments.length / PAYMENTS_PAGE_SIZE));

  useEffect(() => {
    setBillingPage(1);
  }, [filteredBillingItems.length, desde, hasta, customerId, province, tipo]);

  useEffect(() => {
    setPaymentsPage(1);
  }, [filteredPayments.length, desde, hasta, customerId, province]);

  useEffect(() => {
    if (customerId === 'ALL') return;
    if (!customersFilteredByProvince.some((c) => c.id === customerId)) {
      setCustomerId('ALL');
    }
  }, [customerId, customersFilteredByProvince]);

  useEffect(() => {
    if (billingPage > billingTotalPages) setBillingPage(billingTotalPages);
  }, [billingPage, billingTotalPages]);

  useEffect(() => {
    if (paymentsPage > paymentsTotalPages) setPaymentsPage(paymentsTotalPages);
  }, [paymentsPage, paymentsTotalPages]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (actionsMenuRef.current && !actionsMenuRef.current.contains(e.target as Node)) {
        setActionsMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [actionsMenuOpen]);

  const refreshActiveView = () => {
    if (activeView === 'billing') load();
    else loadPayments();
  };

  const cbteTipoFromLetra = (letra: 'A' | 'B', tipo: 'FACTURA' | 'NC') => {
    if (tipo === 'FACTURA') return letra === 'A' ? 1 : 6;
    return letra === 'A' ? 3 : 8;
  };

  const resetManualComprobanteForm = () => {
    setManualEditingId(null);
    setManualHasPdf(false);
    setManualTipo('FACTURA');
    setManualCustomerId(customerId !== 'ALL' ? customerId : 'ALL');
    setManualFecha(todayYmdArgentina());
    setManualLetra('B');
    setManualPuntoVta('21');
    setManualNumero('');
    setManualCae('');
    setManualImporteBruto('');
    setManualAgip('');
    setManualNotes('');
    setManualRefKey('');
    setManualRefs([]);
    setManualSinDetalle(false);
    setManualPdfFile(null);
    if (manualPdfInputRef.current) manualPdfInputRef.current.value = '';
  };

  const openManualComprobanteModal = () => {
    resetManualComprobanteForm();
    setShowManualComprobanteModal(true);
  };

  const openManualComprobanteEdit = async (item: any) => {
    if (!item?.id) return;
    try {
      const row = await api.getManualComprobante(item.id);
      setManualEditingId(row.id);
      setManualHasPdf(!!row.hasPdf);
      setManualTipo(row.tipo);
      setManualCustomerId(row.customerId);
      setManualFecha(String(row.fecha || '').slice(0, 10));
      setManualLetra(row.letra || 'B');
      setManualPuntoVta(String(row.puntoVenta ?? ''));
      setManualNumero(row.sinDetalle ? '' : String(row.cbteDesde ?? ''));
      setManualCae(row.cae || '');
      setManualImporteBruto(String(row.importeBruto ?? ''));
      setManualAgip(String(row.agipRetPer ?? ''));
      setManualNotes(row.notes || '');
      setManualSinDetalle(!!row.sinDetalle);
      setManualPdfFile(null);
      if (manualPdfInputRef.current) manualPdfInputRef.current.value = '';
      setManualRefKey(
        row.refInvoiceId
          ? `inv:${row.refInvoiceId}`
          : row.refManualComprobanteId
            ? `man:${row.refManualComprobanteId}`
            : ''
      );
      setShowManualComprobanteModal(true);
    } catch (err: any) {
      showToast('error', err?.message || 'No se pudo cargar el comprobante');
    }
  };

  useEffect(() => {
    if (!showManualComprobanteModal || manualTipo !== 'NC' || !manualCustomerId || manualCustomerId === 'ALL') {
      setManualRefs([]);
      return;
    }
    let cancelled = false;
    setManualRefsLoading(true);
    api
      .getManualComprobanteRefs(manualCustomerId)
      .then((rows) => {
        if (!cancelled) setManualRefs(rows);
      })
      .catch(() => {
        if (!cancelled) setManualRefs([]);
      })
      .finally(() => {
        if (!cancelled) setManualRefsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showManualComprobanteModal, manualTipo, manualCustomerId]);

  const actionMenuItemClass =
    'w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-left text-sm text-slate-200 hover:bg-slate-800/90 disabled:opacity-45 disabled:pointer-events-none transition-colors';

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h2 className="text-xl sm:text-2xl font-bold text-white flex items-center gap-2">
              <Filter size={20} className="text-emerald-400 shrink-0" />
              {isSeller ? 'Mis facturas y recibos' : 'Facturación'}
            </h2>
            <p className="text-slate-400 text-sm leading-relaxed max-w-2xl">
              {isSeller
                ? 'Consultá facturas, notas de crédito, notas de débito y recibos de tus clientes.'
                : 'Facturas, NC, ND y recibos. Usá filtros abajo; exportaciones e importaciones en Acciones.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              className="inline-flex p-0.5 rounded-xl bg-slate-900/80 border border-slate-700/80"
              role="tablist"
              aria-label="Vista"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'billing'}
                onClick={() => setActiveView('billing')}
                className={`px-3 py-1.5 rounded-[10px] text-xs font-semibold transition ${
                  activeView === 'billing'
                    ? 'bg-slate-700 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Facturas / NC / ND
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'payments'}
                onClick={() => setActiveView('payments')}
                className={`px-3 py-1.5 rounded-[10px] text-xs font-semibold transition ${
                  activeView === 'payments'
                    ? 'bg-slate-700 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Recibos
              </button>
            </div>

            <button
              type="button"
              onClick={refreshActiveView}
              disabled={activeView === 'billing' ? loading : loadingPayments}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium text-slate-300 border border-slate-700/80 bg-slate-900/60 hover:bg-slate-800 hover:text-white disabled:opacity-50 transition"
              title="Actualizar listado"
            >
              {(activeView === 'billing' ? loading : loadingPayments) ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <RefreshCw size={16} />
              )}
              <span className="hidden sm:inline">Actualizar</span>
            </button>

            {!isSeller && (
              <button
                type="button"
                onClick={() => {
                  const cid = customerId !== 'ALL' ? customerId : 'ALL';
                  openCreatePaymentModal();
                  if (cid !== 'ALL') {
                    setPayCustomerId(cid);
                    const pre = customers.find((c) => c.id === cid);
                    setPaySellerId(pre?.sellerId || '');
                  }
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-500 border border-emerald-500/40 transition touch-manipulation"
              >
                <Wallet size={16} />
                <span className="hidden sm:inline">Cargar pago</span>
              </button>
            )}

            {!isSeller && (
              <div className="relative" ref={actionsMenuRef}>
                <button
                  type="button"
                  onClick={() => setActionsMenuOpen((o) => !o)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium border transition ${
                    actionsMenuOpen
                      ? 'bg-slate-700 text-white border-slate-600'
                      : 'bg-slate-900/60 text-slate-300 border-slate-700/80 hover:bg-slate-800 hover:text-white'
                  }`}
                  aria-expanded={actionsMenuOpen}
                  aria-haspopup="menu"
                >
                  <MoreHorizontal size={16} />
                  Acciones
                  <ChevronDown
                    size={14}
                    className={`opacity-70 transition-transform ${actionsMenuOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {actionsMenuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full mt-2 z-40 w-[min(100vw-2rem,20rem)] rounded-2xl border border-slate-700/90 bg-slate-900/98 shadow-2xl shadow-black/50 backdrop-blur-md p-2"
                  >
                    <p className="px-3 pt-1 pb-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Exportar
                    </p>
                    <button type="button" role="menuitem" className={actionMenuItemClass} onClick={() => { setActionsMenuOpen(false); void handleExport(); }}>
                      <Download size={16} className="text-emerald-400 shrink-0" />
                      Descargar todo (CSV)
                    </button>
                    <button type="button" role="menuitem" className={actionMenuItemClass} onClick={() => { setActionsMenuOpen(false); void handleOpenPrint(); }}>
                      <Printer size={16} className="text-sky-400 shrink-0" />
                      Imprimir listado
                    </button>
                    <button type="button" role="menuitem" className={actionMenuItemClass} onClick={() => { setActionsMenuOpen(false); void handleExportPendingDetail(); }}>
                      <FileSpreadsheet size={16} className="text-cyan-400 shrink-0" />
                      Saldos pendientes (detalle)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={exportingMovimientosSistema}
                      className={actionMenuItemClass}
                      onClick={() => { setActionsMenuOpen(false); void handleExportMovimientosSistema(); }}
                    >
                      {exportingMovimientosSistema ? <Loader2 size={16} className="animate-spin shrink-0" /> : <FileSpreadsheet size={16} className="text-slate-400 shrink-0" />}
                      Solo sistema (Excel)
                    </button>

                    <div className="my-1.5 border-t border-slate-800" />
                    <p className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      DDJJ / fiscal
                    </p>
                    <button type="button" role="menuitem" className={actionMenuItemClass} onClick={() => { setActionsMenuOpen(false); void handleExportRetPerTxt(); }}>
                      <FileSpreadsheet size={16} className="text-amber-400 shrink-0" />
                      TXT IIBB (RetPer)
                    </button>
                    <button type="button" role="menuitem" className={actionMenuItemClass} onClick={() => { setActionsMenuOpen(false); void handleExportVentasJurisdiccion(); }}>
                      <FileSpreadsheet size={16} className="text-indigo-400 shrink-0" />
                      Ventas por jurisdicción
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={exportingJurisdiccionMl}
                      className={actionMenuItemClass}
                      onClick={() => { setActionsMenuOpen(false); void handleExportVentasJurisdiccionMl(); }}
                    >
                      {exportingJurisdiccionMl ? <Loader2 size={16} className="animate-spin shrink-0" /> : <FileSpreadsheet size={16} className="text-amber-300 shrink-0" />}
                      Ventas por jurisdicción (Mercado Libre)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={exportingByCustomerFile}
                      className={actionMenuItemClass}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        billingCustomersFileInputRef.current?.click();
                      }}
                    >
                      {exportingByCustomerFile ? <Loader2 size={16} className="animate-spin shrink-0" /> : <FileSpreadsheet size={16} className="text-teal-400 shrink-0" />}
                      Comprobantes por Excel / lista
                    </button>

                    <div className="my-1.5 border-t border-slate-800" />
                    <p className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Cargas
                    </p>
                    <button
                      type="button"
                      role="menuitem"
                      className={actionMenuItemClass}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        openManualComprobanteModal();
                      }}
                    >
                      <FilePlus size={16} className="text-violet-400 shrink-0" />
                      Factura o NC manual
                    </button>

                    <div className="my-1.5 border-t border-slate-800" />
                    <p className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Importar
                    </p>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={importingPaymentsExcel}
                      className={actionMenuItemClass}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        paymentsExcelInputRef.current?.click();
                      }}
                    >
                      {importingPaymentsExcel ? <Loader2 size={16} className="animate-spin shrink-0" /> : <Upload size={16} className="text-indigo-400 shrink-0" />}
                      Pagos (Excel)
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={importingAgipPadron}
                      className={actionMenuItemClass}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        agipPadronInputRef.current?.click();
                      }}
                    >
                      {importingAgipPadron ? <Loader2 size={16} className="animate-spin shrink-0" /> : <Upload size={16} className="text-fuchsia-400 shrink-0" />}
                      Padrón AGIP (TXT)
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <input
          ref={billingCustomersFileInputRef}
          type="file"
          accept=".xlsx,.xls"
          className="hidden"
          onChange={(e) => { void handleExportBillingFromCustomersFile(e.target.files?.[0] ?? null); }}
        />
        <input
          ref={paymentsExcelInputRef}
          type="file"
          accept=".xlsx,.xls"
          multiple
          className="hidden"
          onChange={(e) => { void handleImportPaymentsExcel(e.target.files); }}
        />
        <input
          ref={agipPadronInputRef}
          type="file"
          accept=".txt"
          className="hidden"
          onChange={(e) => { void handleImportAgipPadronTxt(e.target.files?.[0] || null); }}
        />
      </div>

      {activeView === 'billing' && !isSeller && (
        <div className="rounded-2xl border border-slate-800/80 bg-slate-900/40 overflow-hidden">
          <button
            type="button"
            onClick={() => setAdvancedToolsOpen((o) => !o)}
            className="w-full flex items-center justify-between gap-2 px-4 py-3 text-left hover:bg-slate-800/40 transition"
          >
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">
              Export por lista de CUIT
            </span>
            <ChevronDown
              size={18}
              className={`text-slate-500 shrink-0 transition-transform ${advancedToolsOpen ? 'rotate-180' : ''}`}
            />
          </button>
          {advancedToolsOpen && (
            <div className="px-4 pb-4 pt-0 space-y-3 border-t border-slate-800/80">
              <p className="text-xs text-slate-500 leading-relaxed">
                Un CUIT por línea (Mes RetPer). También podés subir Excel desde Acciones → Comprobantes por Excel.
              </p>
              <textarea
                value={billingExportCuitsText}
                onChange={(e) => setBillingExportCuitsText(e.target.value)}
                placeholder={'30717547515\n30528992656\n…'}
                rows={4}
                className="w-full bg-slate-950 border border-slate-700/80 rounded-xl p-3 text-sm text-slate-100 font-mono placeholder:text-slate-600 resize-y min-h-[88px] focus:outline-none focus:ring-1 focus:ring-emerald-600/50"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={exportingByCustomerFile || !billingExportCuitsText.trim()}
                  onClick={() => void handleExportBillingFromCustomersFile(null)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 text-slate-100 text-sm font-medium border border-slate-600 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none transition"
                >
                  {exportingByCustomerFile ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
                  Exportar por lista
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-6 gap-3 bg-slate-900/60 border border-slate-800 rounded-2xl p-4">
        <div className="space-y-1">
          <label className="text-[11px] font-black text-slate-500 uppercase">Desde</label>
          <input
            type="date"
            value={desde}
            onChange={e => setDesde(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11px] font-black text-slate-500 uppercase">Hasta</label>
          <input
            type="date"
            value={hasta}
            onChange={e => setHasta(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11px] font-black text-slate-500 uppercase">Cliente</label>
          <select
            value={customerId}
            onChange={e => setCustomerId(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          >
            <option value="ALL">Todos</option>
            {customersFilteredByProvince.map(c => (
              <option key={c.id} value={c.id}>{c.businessName || c.name}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label className="text-[11px] font-black text-slate-500 uppercase">Ciudad / zona</label>
          <select
            value={province}
            onChange={e => setProvince(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          >
            <option value="ALL">Todas</option>
            {provinceOptions.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label className="text-[11px] font-black text-slate-500 uppercase">Tipo</label>
          <select
            value={tipo}
            onChange={e => setTipo(e.target.value as any)}
            disabled={activeView === 'payments'}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          >
            <option value="ALL">Todos</option>
            <option value="FACTURA">Facturas</option>
            <option value="NC">Notas de crédito</option>
            <option value="ND">Notas de débito</option>
          </select>
        </div>
        {!isSeller && (
        <div className="space-y-1 md:col-span-2">
          <label className="text-[11px] font-black text-slate-500 uppercase">Mes RetPer (DDJJ)</label>
          <input
            type="month"
            value={retPerMonth}
            onChange={e => setRetPerMonth(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-xl p-2.5 text-sm text-slate-100"
          />
        </div>
        )}
      </div>

      {activeView === 'billing' && (
      <div className="bg-slate-900/70 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div className="flex items-center gap-2 text-sm text-slate-400">
            <Search size={14} />
            <span>{filteredCountDisplay} comprobante(s) • Página {billingPage}/{billingTotalPages}</span>
          </div>
        </div>
        <div className="md:hidden divide-y divide-slate-800 mobile-scroll-y touch-scroll max-h-[min(70vh,36rem)]">
          {filteredBillingItems.length === 0 && (
            <div className="px-4 py-8 text-center text-slate-500 text-sm">
              No hay comprobantes para los filtros seleccionados.
            </div>
          )}
          {pagedItems.map((item: any) => {
            return (
              <div key={`m-${item.tipo}-${item.id}`} className="p-4 space-y-2 bg-slate-900/40">
                <div className="flex items-start justify-between gap-2">
                  <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-bold ${billingTipoBadgeClass(item.tipo)}`}>
                    {formatTipo(item)}
                    {item.manual && <span className="ml-1 opacity-80">· manual</span>}
                  </span>
                  <span className="text-xs text-slate-500 tabular-nums">{formatDate(item.fecha)}</span>
                </div>
                <p className="font-mono text-lg font-bold text-white">{formatComprobanteNumero(item)}</p>
                <p className="text-sm text-slate-300 truncate" title={item.customerBusinessName}>
                  {item.customerBusinessName}
                </p>
                {item.orderId && (
                  <p className="text-[11px] text-slate-500 font-mono">Pedido {item.orderId}</p>
                )}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-base font-black text-white tabular-nums">${formatMoneyAr(item.importe ?? 0)}</span>
                  <div className="flex gap-2">
                    {item.manual && (
                      <button
                        type="button"
                        onClick={() => openManualComprobanteEdit(item)}
                        className="px-3 py-2 rounded-xl bg-violet-900/50 text-violet-200 text-xs font-bold border border-violet-700/60 touch-manipulation inline-flex items-center gap-1"
                      >
                        <Pencil size={14} />
                        Editar
                      </button>
                    )}
                    {item.manual && (
                      <button
                        type="button"
                        onClick={() => handleDeleteManualComprobante(item)}
                        className="px-3 py-2 rounded-xl bg-red-950/50 text-red-300 text-xs font-bold border border-red-800/60 touch-manipulation inline-flex items-center gap-1"
                      >
                        <Trash2 size={14} />
                        Eliminar
                      </button>
                    )}
                    {item.manual && item.hasPdf && (
                      <button
                        type="button"
                        onClick={() => openManualPdf(item)}
                        className="px-3 py-2 rounded-xl bg-violet-900/50 text-violet-200 text-xs font-bold border border-violet-700/60 touch-manipulation inline-flex items-center gap-1"
                      >
                        <FileText size={14} />
                        PDF
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleVer(item)}
                      className="px-3 py-2 rounded-xl bg-slate-800 text-slate-200 text-xs font-bold border border-slate-700 touch-manipulation"
                    >
                      Ver
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="hidden md:block overflow-x-auto mobile-scroll-x touch-scroll">
          <table className="min-w-full text-sm text-slate-100">
            <thead className="bg-slate-800/80 text-xs uppercase text-slate-400">
              <tr>
                <th className="px-3 py-2 text-left">Fecha</th>
                <th className="px-3 py-2 text-left">Tipo</th>
                <th className="px-3 py-2 text-left">Pto.Vta</th>
                <th className="px-3 py-2 text-left">Número</th>
                <th className="px-3 py-2 text-left">Pedido</th>
                <th className="px-3 py-2 text-left">Cliente</th>
                <th className="px-3 py-2 text-right">Importe</th>
                <th className="px-3 py-2 text-left max-w-[7rem]">CAE</th>
                <th className="px-2 py-2 text-right sticky right-0 z-20 bg-slate-800/95 backdrop-blur-sm min-w-[9.5rem] shadow-[-8px_0_12px_rgba(0,0,0,0.35)]">
                  Acciones
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredBillingItems.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-8 text-center text-slate-500">
                    No hay comprobantes para los filtros seleccionados.
                  </td>
                </tr>
              )}
              {pagedItems.map((item: any) => {
                const numero =
                  item.sinDetalle || (!item.puntoVta && !item.numeroDesde)
                    ? '—'
                    : item.numeroDesde === item.numeroHasta
                      ? item.numeroDesde
                      : `${item.numeroDesde}-${item.numeroHasta}`;
                return (
                  <tr key={`${item.tipo}-${item.id}`} className="border-t border-slate-800/70 hover:bg-slate-800/60 group">
                    <td className="px-3 py-2 align-middle whitespace-nowrap">{formatDate(item.fecha)}</td>
                    <td className="px-3 py-2 align-middle">
                      <span className={`inline-flex items-center whitespace-nowrap leading-none px-2.5 py-1 rounded-full text-[11px] font-bold ${billingTipoBadgeClass(item.tipo)}`}>
                        {formatTipo(item)}
                        {item.manual && (
                          <span className="ml-1.5 text-[9px] font-semibold text-violet-300/90">manual</span>
                        )}
                      </span>
                    </td>
                    <td className="px-3 py-2 align-middle whitespace-nowrap">
                      {item.sinDetalle ? '—' : item.puntoVta}
                    </td>
                    <td className="px-3 py-2 align-middle whitespace-nowrap">{numero}</td>
                    <td className="px-3 py-2 align-middle font-mono text-xs whitespace-nowrap text-slate-400">
                      {item.orderId || (item.manual ? '—' : '')}
                    </td>
                    <td className="px-3 py-2 align-middle max-w-[200px] truncate" title={item.customerBusinessName}>
                      {item.customerBusinessName}
                    </td>
                    <td className="px-3 py-2 align-middle text-right whitespace-nowrap tabular-nums">
                      <div className="flex flex-col items-end gap-0.5">
                        <span>${formatMoneyAr(item.importe ?? 0)}</span>
                        {(item.tipo === 'FACTURA' || item.tipo === 'NC') && Number(item.agipRetPer || 0) > 0.005 && (
                          <span className="text-[10px] font-bold text-amber-300/90">
                            incl. IIBB ${formatMoneyAr(Number(item.agipRetPer || 0))}
                          </span>
                        )}
                        {item.tipo === 'ND' && Number(item.agipRetPer || 0) > 0.005 && (
                          <span className="text-[10px] font-bold text-violet-300/90">
                            {Number(item.importe || 0) <= Number(item.agipRetPer || 0) + 0.01
                              ? `solo IIBB ${formatMoneyAr(Number(item.agipRetPer || 0))}`
                              : `incl. IIBB ${formatMoneyAr(Number(item.agipRetPer || 0))}`}
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      className="px-3 py-2 align-middle text-xs font-mono max-w-[7rem] truncate text-slate-400"
                      title={item.cae}
                    >
                      {item.cae}
                    </td>
                    <td className="px-2 py-1.5 align-middle text-right sticky right-0 z-10 bg-slate-900 group-hover:bg-slate-800/60 shadow-[-8px_0_12px_rgba(0,0,0,0.35)]">
                      <div className="inline-flex flex-nowrap items-center justify-end gap-0.5">
                        {item.manual && (
                          <button
                            type="button"
                            onClick={() => openManualComprobanteEdit(item)}
                            className="inline-flex items-center justify-center p-1.5 rounded-lg bg-violet-900/40 text-violet-200 hover:bg-violet-800/60 border border-violet-700/60"
                            title="Editar comprobante manual"
                          >
                            <Pencil size={15} />
                          </button>
                        )}
                        {item.manual && (
                          <button
                            type="button"
                            onClick={() => handleDeleteManualComprobante(item)}
                            className="inline-flex items-center justify-center p-1.5 rounded-lg bg-red-950/40 text-red-300 hover:bg-red-900/60 border border-red-800/60"
                            title={item.tipo === 'NC' ? 'Eliminar NC manual' : 'Eliminar comprobante manual'}
                          >
                            <Trash2 size={15} />
                          </button>
                        )}
                        {item.manual && item.hasPdf && (
                          <button
                            type="button"
                            onClick={() => openManualPdf(item)}
                            className="inline-flex items-center justify-center p-1.5 rounded-lg bg-violet-900/40 text-violet-200 hover:bg-violet-800/60 border border-violet-700/60"
                            title="Ver PDF adjunto"
                          >
                            <FileText size={15} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleVer(item)}
                          className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700/80"
                          title={item.manual && item.hasPdf ? 'Ver PDF' : 'Ver comprobante'}
                        >
                          <Eye size={15} />
                        </button>
                        {item.tipo === 'FACTURA' &&
                          item.orderId &&
                          !String(item.id || '').startsWith('mm-fac-') &&
                          onNavigate && (
                            <button
                              type="button"
                              onClick={() => {
                                /* Pre-cargamos el filtro de Pedidos con el id del pedido para que la lista se filtre directamente.
                                   El campo de búsqueda en Orders.tsx ya matchea contra `o.id`, así que esto funciona sin
                                   inventar una vista nueva ni endpoint adicional. */
                                const prev = getStoredOrdersListFilters();
                                setStoredOrdersListFilters({
                                  ...prev,
                                  customerSearchQuery: String(item.orderId),
                                  filterStatus: 'ALL',
                                  invoiceFilter: 'all',
                                });
                                onNavigate('orders');
                              }}
                              className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700/80"
                              title="Ir al pedido"
                            >
                              <ExternalLink size={15} />
                            </button>
                          )}
                        {canAfipInvoiceActions &&
                          item.tipo === 'FACTURA' &&
                          item.orderId &&
                          !String(item.id || '').startsWith('mm-fac-') &&
                          Number(item.creditNotesCount || 0) === 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                showConfirm({
                                  title: 'Emitir nota de crédito por el total',
                                  message:
                                    'Se emitirá en AFIP una nota de crédito por el TOTAL de esta factura. Se restituye el stock al inventario. Esta acción no se puede deshacer en AFIP. ¿Continuar?',
                                  confirmLabel: 'Emitir NC total',
                                  onConfirm: () => {
                                    setBillingEmitNCOrderId(item.orderId);
                                    api
                                      .emitirNotaCredito(item.orderId, { tipo: 'total' })
                                      .then((r) => {
                                        showToast(
                                          'success',
                                          `NC total emitida (CAE ${r?.cae ?? '—'}). Se restituyó el stock.`
                                        );
                                        void load();
                                      })
                                      .catch((err: any) =>
                                        showToast(
                                          'error',
                                          err?.response?.data?.message ||
                                            err?.message ||
                                            'No se pudo emitir la nota de crédito'
                                        )
                                      )
                                      .finally(() => setBillingEmitNCOrderId(null));
                                  }
                                });
                              }}
                              disabled={billingEmitNCOrderId === item.orderId}
                              className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-orange-200/95 hover:bg-slate-700 border border-orange-900/40 disabled:opacity-50"
                              title="NC total (restituye stock)"
                            >
                              {billingEmitNCOrderId === item.orderId ? (
                                <Loader2 size={15} className="animate-spin text-orange-300" />
                              ) : (
                                <FileMinus size={15} />
                              )}
                            </button>
                          )}
                        {canAfipInvoiceActions &&
                          item.tipo === 'FACTURA' &&
                          item.orderId &&
                          !String(item.id || '').startsWith('mm-fac-') && (() => {
                            const tieneIibb =
                              Number(item.agipRetPer || 0) > 0.005 || Number(item.agipAlicuota || 0) > 0.005;
                            return (
                              <button
                                type="button"
                                onClick={() => {
                                  showConfirm({
                                    title: tieneIibb
                                      ? 'Recalcular IIBB en esta factura (PDF)'
                                      : 'Agregar IIBB a esta factura (PDF)',
                                    message: tieneIibb
                                      ? 'Se vuelve a calcular la percepción con el padrón AGIP del mes del pedido y se actualiza la factura guardada. Al reabrir el PDF verás percepción y total actualizados. El CAE en AFIP no cambia.'
                                      : 'Se busca al cliente en el padrón AGIP del mes del pedido y, si tiene alícuota, se le agrega la percepción IIBB a la factura. Al reabrir el PDF verás la percepción y el total actualizado. El CAE en AFIP no cambia (la percepción no se informa a AFIP, queda solo en el comprobante impreso).',
                                    confirmLabel: tieneIibb ? 'Recalcular IIBB' : 'Agregar IIBB',
                                    onConfirm: () => {
                                      setBillingRecalcOrderId(item.orderId);
                                      api
                                        .recalculateStoredInvoiceAgip(item.orderId)
                                        .then((r: { message?: string }) => {
                                          showToast('success', r?.message || 'IIBB actualizado. Reabrí la factura para ver el PDF.');
                                          void load();
                                        })
                                        .catch((err: any) =>
                                          showToast(
                                            'error',
                                            err?.response?.data?.message || err?.message || 'No se pudo actualizar IIBB'
                                          )
                                        )
                                        .finally(() => setBillingRecalcOrderId(null));
                                    }
                                  });
                                }}
                                disabled={billingRecalcOrderId === item.orderId}
                                className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-amber-200/95 hover:bg-slate-700 border border-amber-900/40 disabled:opacity-50"
                                title={tieneIibb ? 'Recalcular IIBB (PDF)' : 'Agregar IIBB (PDF)'}
                              >
                                {billingRecalcOrderId === item.orderId ? (
                                  <Loader2 size={15} className="animate-spin text-amber-300" />
                                ) : (
                                  <Percent size={15} />
                                )}
                              </button>
                            );
                          })()}
                        {canAfipInvoiceActions &&
                          item.tipo === 'FACTURA' &&
                          item.orderId &&
                          !String(item.id || '').startsWith('mm-fac-') && (
                            <button
                              type="button"
                              onClick={() => openBillingNdModal(item.orderId)}
                              disabled={ndModalLoading === item.orderId}
                              className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-violet-200/95 hover:bg-slate-700 border border-violet-900/40 disabled:opacity-50"
                              title="Emitir nota de débito AFIP"
                            >
                              {ndModalLoading === item.orderId ? (
                                <Loader2 size={15} className="animate-spin text-violet-300" />
                              ) : (
                                <FilePlus size={15} />
                              )}
                            </button>
                          )}
                        {canAfipInvoiceActions &&
                          item.tipo === 'FACTURA' &&
                          item.orderId &&
                          !String(item.id || '').startsWith('mm-fac-') &&
                          Number(item.creditNotesCount || 0) === 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                showConfirm({
                                  title: 'Rehacer factura con IIBB (nuevo CAE)',
                                  message:
                                    'Se emite en AFIP una nota de crédito total que anula la factura actual y enseguida una nueva factura con percepción IIBB calculada con el padrón AGIP del mes del pedido. Si el cliente no está en el padrón AGIP, no se hace nada y se muestra un error. El inventario NO se modifica. Solo si el pedido no tiene notas de crédito previas. ¿Continuar?',
                                  confirmLabel: 'Rehacer factura',
                                  onConfirm: () => {
                                    setBillingReemitOrderId(item.orderId);
                                    api
                                      .reemitirFacturaConAgip(item.orderId)
                                      .then((r: any) => {
                                        showToast('success', r?.message || 'Factura rehecha con nuevo CAE e IIBB en AFIP.');
                                        void load();
                                      })
                                      .catch((err: any) => {
                                        const d = err?.response?.data;
                                        const base =
                                          d?.message || err?.message || 'No se pudo rehacer la factura con IIBB';
                                        const extra = d?.creditNoteEmitted
                                          ? ` NC emitida (CAE ${d?.creditNote?.cae ?? '—'}). ${d?.detail ? String(d.detail) : ''}`
                                          : '';
                                        showToast('error', `${base}${extra ? ` — ${extra}` : ''}`);
                                        void load();
                                      })
                                      .finally(() => setBillingReemitOrderId(null));
                                  }
                                });
                              }}
                              disabled={billingReemitOrderId === item.orderId}
                              className="inline-flex items-center justify-center p-1.5 rounded-lg bg-slate-800 text-sky-200/95 hover:bg-slate-700 border border-sky-900/40 disabled:opacity-50"
                              title="Rehacer factura con IIBB (nuevo CAE)"
                            >
                              {billingReemitOrderId === item.orderId ? (
                                <Loader2 size={15} className="animate-spin text-sky-300" />
                              ) : (
                                <RefreshCcw size={15} />
                              )}
                            </button>
                          )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {filteredBillingItems.length > BILLING_PAGE_SIZE && (
          <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-slate-800">
            <button
              type="button"
              disabled={billingPage <= 1}
              onClick={() => setBillingPage((p) => Math.max(1, p - 1))}
              className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold disabled:opacity-40"
            >
              Anterior
            </button>
            <button
              type="button"
              disabled={billingPage >= billingTotalPages}
              onClick={() => setBillingPage((p) => Math.min(billingTotalPages, p + 1))}
              className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold disabled:opacity-40"
            >
              Siguiente
            </button>
          </div>
        )}
      </div>
      )}

      {activeView === 'payments' && (
      <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-4">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="text-sm text-slate-400">
            {filteredPayments.length} recibo(s) • Página {paymentsPage}/{paymentsTotalPages}
          </div>
        </div>
        {loadingPayments ? (
          <div className="py-6 text-center text-slate-400">Cargando pagos…</div>
        ) : filteredPayments.length === 0 ? (
          <div className="py-4 text-slate-500 text-sm">No hay pagos cargados para el filtro actual.</div>
        ) : (
          <div className="space-y-2">
            {pagedPayments.map((p) => {
              const invoiceLinks =
                Array.isArray(p.invoiceLinks) && p.invoiceLinks.length > 0
                  ? p.invoiceLinks
                  : (Array.isArray(p.invoiceIds) ? p.invoiceIds : []).map((id) => ({
                      invoiceId: id,
                      label: facturaOptionById.get(id) || id,
                      amountApplied: 0,
                      invoiceOutstanding: NaN
                    }));
              const orderLinks =
                Array.isArray(p.orderLinks) && p.orderLinks.length > 0
                  ? p.orderLinks
                  : (Array.isArray(p.orderIds) ? p.orderIds : []).map((id) => ({
                      orderId: id,
                      label: pedidoOptionById.get(id) || id,
                      amountApplied: 0,
                      orderOutstanding: NaN
                    }));
              const shortLabel = (full: string, fallback: string) => {
                const head = String(full || '').split(' — ')[0]?.trim();
                return head || fallback;
              };
              return (
              <div
                key={p.id}
                className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_auto_8.5rem] gap-x-3 gap-y-2 bg-slate-800/70 border border-slate-700 rounded-2xl p-3 items-start"
              >
                <div className="min-w-0 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm text-white font-bold truncate">{p.customerBusinessName || p.customerId}</div>
                      <div className="text-xs text-slate-400 mt-0.5">
                        Recibo <span className="font-mono text-slate-300">{p.receiptNumber}</span>
                        <span className="text-slate-600"> · </span>
                        {formatDate(p.date)}
                        {paymentMethodLabel(p.paymentMethod) ? (
                          <>
                            <span className="text-slate-600"> · </span>
                            <span className="text-sky-300/90">{paymentMethodLabel(p.paymentMethod)}</span>
                          </>
                        ) : null}
                        {p.sellerName ? (
                          <>
                            <span className="text-slate-600"> · </span>
                            {p.sellerName}
                          </>
                        ) : null}
                      </div>
                    </div>
                    <div className="lg:hidden shrink-0 text-right">
                      <div className="text-sm font-black text-emerald-300 tabular-nums">
                        ${formatMoneyAr(Number(p.amount || 0))}
                      </div>
                      {Number(p.retentionAmount || 0) > 0.009 && (
                        <div className="text-[10px] text-amber-300/90 tabular-nums">
                          ret. ${formatMoneyAr(Number(p.retentionAmount))}
                        </div>
                      )}
                    </div>
                  </div>

                  {(orderLinks.length > 0 || invoiceLinks.length > 0) && (
                    <div className="space-y-1.5">
                      {orderLinks.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] uppercase tracking-wide font-bold text-slate-500 shrink-0">
                            Pedidos
                          </span>
                          {orderLinks.map((link) => {
                            const full = pedidoOptionById.get(link.orderId) || link.label || link.orderId;
                            const debe = Number(link.orderOutstanding);
                            const imputa = Number(link.amountApplied) || 0;
                            const titleParts = [
                              full,
                              imputa > 0 ? `Imputa $${formatMoneyAr(imputa)}` : '',
                              Number.isFinite(debe)
                                ? debe > 0.01
                                  ? `Debe $${formatMoneyAr(debe)}`
                                  : 'Saldado'
                                : ''
                            ].filter(Boolean);
                            return (
                              <span
                                key={link.orderId}
                                title={titleParts.join(' · ')}
                                className="inline-flex max-w-full flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-1.5 rounded-md bg-slate-900/80 border border-slate-600/80 px-1.5 py-0.5 text-[11px] text-slate-300"
                              >
                                <span className="font-mono truncate">{shortLabel(full, link.orderId)}</span>
                                {imputa > 0.005 && (
                                  <span className="text-slate-500 tabular-nums whitespace-nowrap">
                                    imputa ${formatMoneyAr(imputa)}
                                  </span>
                                )}
                                {Number.isFinite(debe) && (
                                  debe > 0.01 ? (
                                    <span className="text-amber-300 font-semibold tabular-nums whitespace-nowrap">
                                      debe ${formatMoneyAr(debe)}
                                    </span>
                                  ) : (
                                    <span className="text-emerald-400/90 font-semibold whitespace-nowrap">saldado</span>
                                  )
                                )}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      {invoiceLinks.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[10px] uppercase tracking-wide font-bold text-slate-500 shrink-0">
                            Facturas
                          </span>
                          {invoiceLinks.map((link) => {
                            const full = facturaOptionById.get(link.invoiceId) || link.label || link.invoiceId;
                            const debe = Number(link.invoiceOutstanding);
                            const imputa = Number(link.amountApplied) || 0;
                            const titleParts = [
                              full,
                              imputa > 0 ? `Imputa $${formatMoneyAr(imputa)}` : '',
                              Number.isFinite(debe)
                                ? debe > 0.01
                                  ? `Debe $${formatMoneyAr(debe)}`
                                  : 'Saldada'
                                : ''
                            ].filter(Boolean);
                            return (
                              <span
                                key={link.invoiceId}
                                title={titleParts.join(' · ')}
                                className="inline-flex max-w-full flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-1.5 rounded-md bg-emerald-950/40 border border-emerald-800/50 px-1.5 py-0.5 text-[11px] text-emerald-200/90"
                              >
                                <span className="font-mono truncate">{shortLabel(full, link.invoiceId)}</span>
                                {imputa > 0.005 && (
                                  <span className="text-slate-400 tabular-nums whitespace-nowrap">
                                    imputa ${formatMoneyAr(imputa)}
                                  </span>
                                )}
                                {Number.isFinite(debe) && (
                                  debe > 0.01 ? (
                                    <span className="text-amber-300 font-semibold tabular-nums whitespace-nowrap">
                                      debe ${formatMoneyAr(debe)}
                                    </span>
                                  ) : (
                                    <span className="text-emerald-400 font-semibold whitespace-nowrap">saldada</span>
                                  )
                                )}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-wrap justify-end lg:justify-start">
                  <button
                    type="button"
                    className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-bold text-slate-200 hover:bg-slate-800 touch-manipulation inline-flex items-center gap-1 whitespace-nowrap"
                    onClick={() => handlePrintPayment(p)}
                    title="Imprimir comprobante de pago"
                  >
                    <Printer size={12} />
                    Imprimir
                  </button>
                  <button
                    type="button"
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-900/40 border border-emerald-700/50 text-[11px] font-bold text-emerald-200 hover:bg-emerald-900/60 touch-manipulation whitespace-nowrap"
                    onClick={() => openLinkPaymentModal(p)}
                  >
                    Asociar comprobantes
                  </button>
                  {!isSeller && (
                    <>
                      <button
                        type="button"
                        className="px-2.5 py-1.5 rounded-lg bg-red-950/50 border border-red-800/60 text-[11px] font-bold text-red-200 hover:bg-red-900/60 touch-manipulation inline-flex items-center gap-1 whitespace-nowrap"
                        onClick={() => handleDeletePayment(p)}
                        title="Eliminar recibo"
                      >
                        <Trash2 size={12} />
                        Eliminar
                      </button>
                      {(p.source === 'imported' || String(p.id || '').startsWith('mm-')) ? (
                        <button
                          type="button"
                          className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-bold text-slate-200 hover:bg-slate-800 touch-manipulation whitespace-nowrap"
                          onClick={async () => {
                            const next = window.prompt('Nueva fecha del recibo (YYYY-MM-DD):', String(p.date || '').slice(0, 10));
                            if (!next) return;
                            const date = next.trim();
                            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                              showToast('error', 'Fecha inválida. Usá formato YYYY-MM-DD');
                              return;
                            }
                            try {
                              if (p.importedLineOrder && p.customerId) {
                                await api.updateImportedPaymentDate({
                                  customerId: p.customerId,
                                  importedLineOrder: p.importedLineOrder,
                                  date
                                });
                              }
                              showToast('success', 'Fecha del recibo actualizada.');
                              await loadPayments();
                            } catch (err: any) {
                              showToast('error', err?.response?.data?.message || err?.message || 'No se pudo actualizar la fecha');
                            }
                          }}
                          title="Editar fecha del recibo importado"
                        >
                          Editar fecha
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-bold text-slate-200 hover:bg-slate-800 touch-manipulation inline-flex items-center gap-1 whitespace-nowrap"
                          onClick={() => openEditPaymentModal(p)}
                          title="Editar recibo"
                        >
                          <Pencil size={12} />
                          Editar
                        </button>
                      )}
                    </>
                  )}
                </div>

                <div className="hidden lg:block text-right pt-0.5">
                  <div className="text-sm font-black text-emerald-300 tabular-nums whitespace-nowrap">
                    ${formatMoneyAr(Number(p.amount || 0))}
                  </div>
                  {Number(p.retentionAmount || 0) > 0.009 && (
                    <div className="text-[10px] text-amber-300/90 tabular-nums whitespace-nowrap">
                      ret. ${formatMoneyAr(Number(p.retentionAmount))}
                    </div>
                  )}
                </div>
              </div>
              );
            })}
            {filteredPayments.length > PAYMENTS_PAGE_SIZE && (
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={paymentsPage <= 1}
                  onClick={() => setPaymentsPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold disabled:opacity-40"
                >
                  Anterior
                </button>
                <button
                  type="button"
                  disabled={paymentsPage >= paymentsTotalPages}
                  onClick={() => setPaymentsPage((p) => Math.min(paymentsTotalPages, p + 1))}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold disabled:opacity-40"
                >
                  Siguiente
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      )}

      {showPaymentModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-slate-900 border border-slate-700 rounded-3xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between shrink-0">
              <h3 className="text-white font-black text-lg">
                {paymentModalMode === 'link'
                  ? 'Asociar recibo a comprobantes'
                  : paymentModalMode === 'edit'
                    ? 'Editar recibo'
                    : 'Cargar pago'}
              </h3>
              <button onClick={() => setShowPaymentModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>
            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              {paymentModalMode === 'edit' && linkTargetPayment && (
                <p className="text-xs text-slate-400 rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2">
                  Recibo <span className="font-mono text-white">{linkTargetPayment.receiptNumber}</span>.
                  Podés cambiar fecha, importe, retenciones, medio de cobro y los comprobantes imputados.
                  El número de recibo no cambia.
                </p>
              )}
              {paymentModalMode === 'link' && linkTargetPayment && (
                <p className="text-xs text-slate-400 rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2">
                  Recibo <span className="font-mono text-white">{linkTargetPayment.receiptNumber}</span> por{' '}
                  <span className="text-emerald-300 font-bold">${formatMoneyAr(Number(linkTargetPayment.amount || 0))}</span>.
                  Elegí facturas y/o pedidos sin factura a imputar; el importe del recibo no se modifica.
                  {(linkTargetPayment.source === 'imported' ||
                    String(linkTargetPayment.id || '').startsWith('mm-')) && (
                    <span className="block mt-1 text-violet-300/90">
                      Recibo importado de Tango: al guardar se registra en LupoHub y queda vinculado a los comprobantes elegidos.
                    </span>
                  )}
                </p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Nº Recibo</label>
                  <input
                    value={paymentModalMode === 'create' && payReceiptLoading ? 'Calculando…' : payReceipt}
                    readOnly
                    className="w-full border border-slate-800 rounded-xl p-3 text-white outline-none bg-slate-900 text-slate-200 font-mono"
                  />
                  {paymentModalMode === 'create' && (
                    <p className="mt-1 text-[10px] text-slate-500">
                      Se asigna el número que sigue al último recibo.
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Fecha</label>
                  <input
                    type="date"
                    value={payDate}
                    readOnly={paymentModalMode === 'link'}
                    onChange={(e) => setPayDate(e.target.value)}
                    className={`w-full border border-slate-800 rounded-xl p-3 text-white outline-none ${
                      paymentModalMode === 'link' ? 'bg-slate-900 text-slate-400' : 'bg-slate-950'
                    }`}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Cliente</label>
                  {paymentModalMode !== 'create' ? (
                    <div className="w-full bg-slate-900 border border-slate-800 rounded-xl p-3 text-white text-sm">
                      {customers.find((c) => c.id === payCustomerId)?.businessName ||
                        linkTargetPayment?.customerBusinessName ||
                        payCustomerId}
                    </div>
                  ) : (
                  <select
                    value={payCustomerId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setPayCustomerId(id);
                      setPayInvoiceIds([]);
                      setPayOrderIds([]);
                      if (id === 'ALL' || !id) {
                        setPaySellerId('');
                      } else {
                        const c = customers.find((x) => x.id === id);
                        setPaySellerId(c?.sellerId || '');
                      }
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                  >
                    <option value="ALL">Seleccionar…</option>
                    {customersFilteredByProvince.map((c) => (
                      <option key={c.id} value={c.id}>{c.businessName || c.name}</option>
                    ))}
                  </select>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Facturas (múltiple)</label>
                  <p className="text-[10px] text-slate-500 mb-1.5 leading-snug">
                    Una factura puede tener varios recibos. Un recibo puede imputarse a varias facturas (marcá todas y el
                    importe se reparte en orden). Desmarcá todas para quitar la asociación.
                  </p>
                  <div className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2 text-white max-h-36 overflow-auto">
                    {linkFacturasLoading ? (
                      <div className="text-xs text-slate-500 px-1 py-2 flex items-center gap-2">
                        <Loader2 size={14} className="animate-spin" /> Cargando facturas…
                      </div>
                    ) : payCustomerId === 'ALL' ? (
                      <div className="text-xs text-slate-500 px-1 py-1">(Elegí un cliente para ver sus facturas)</div>
                    ) : facturaOptionsInModal.length === 0 ? (
                      <div className="text-xs text-slate-500 px-1 py-1">(Sin facturas para este cliente)</div>
                    ) : (
                      <div className="space-y-1">
                        {facturaOptionsInModal.map((f) => {
                          const checked = payInvoiceIds.includes(f.invoiceId);
                          return (
                            <label key={f.invoiceId} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-900 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setPayInvoiceIds((prev) => Array.from(new Set([...prev, f.invoiceId])));
                                  } else {
                                    setPayInvoiceIds((prev) => prev.filter((x) => x !== f.invoiceId));
                                  }
                                }}
                                className="accent-emerald-500"
                              />
                              <span className="text-xs text-slate-200">
                                {f.label}
                                {invoiceOutstanding[f.invoiceId] != null && (
                                  <span className="text-amber-300/90 font-semibold">
                                    {' '}
                                    · pend. ${formatMoneyAr(invoiceOutstanding[f.invoiceId])}
                                  </span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {payInvoiceIds.length > 0 && (
                    <div className="mt-1 text-[11px] text-slate-400">{payInvoiceIds.length} factura(s) seleccionada(s)</div>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-black text-slate-500 uppercase mb-1">
                  Pedidos sin factura (múltiple)
                </label>
                <p className="text-[10px] text-slate-500 mb-1.5 leading-snug">
                  Pedidos sin factura AFIP: el pendiente es el neto del pedido (sin IVA). El recibo se
                  imputa después de las facturas seleccionadas arriba.
                </p>
                <div className="w-full bg-slate-950 border border-slate-800 rounded-xl p-2 text-white max-h-36 overflow-auto">
                  {linkPedidosLoading ? (
                    <div className="text-xs text-slate-500 px-1 py-2 flex items-center gap-2">
                      <Loader2 size={14} className="animate-spin" /> Cargando pedidos…
                    </div>
                  ) : payCustomerId === 'ALL' ? (
                    <div className="text-xs text-slate-500 px-1 py-1">(Elegí un cliente para ver sus pedidos)</div>
                  ) : pedidoOptionsInModal.length === 0 ? (
                    <div className="text-xs text-slate-500 px-1 py-1">
                      (Sin pedidos sin factura en saldo para este cliente)
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {pedidoOptionsInModal.map((o) => {
                        const checked = payOrderIds.includes(o.orderId);
                        return (
                          <label key={o.orderId} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-900 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setPayOrderIds((prev) => Array.from(new Set([...prev, o.orderId])));
                                } else {
                                  setPayOrderIds((prev) => prev.filter((x) => x !== o.orderId));
                                }
                              }}
                              className="accent-emerald-500"
                            />
                            <span className="text-xs text-slate-200">
                              {o.label}
                              {orderOutstanding[o.orderId] != null && (
                                <span className="text-amber-300/90 font-semibold">
                                  {' '}
                                  · pend. ${formatMoneyAr(orderOutstanding[o.orderId])}
                                </span>
                              )}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
                {payOrderIds.length > 0 && (
                  <div className="mt-1 text-[11px] text-slate-400">{payOrderIds.length} pedido(s) seleccionado(s)</div>
                )}
              </div>

              {(payPreviewLoading || payAllocPreview) &&
                (payInvoiceIds.length > 0 || payOrderIds.length > 0) &&
                parseMoneyInput(payAmount || '0') > 0 && (
                <div className="rounded-xl border border-emerald-800/50 bg-emerald-950/25 px-3 py-2.5 text-[11px] text-slate-300 space-y-1.5">
                  <p className="font-bold text-emerald-300/95 uppercase tracking-wide text-[10px]">Imputación del recibo</p>
                  {payPreviewLoading ? (
                    <p className="text-slate-500 flex items-center gap-2">
                      <Loader2 size={14} className="animate-spin" /> Calculando…
                    </p>
                  ) : payAllocPreview ? (
                    <>
                      {payAllocPreview.invoiceAllocations.map((a) => {
                        const label = facturaOptionById.get(a.invoiceId)?.split(' — ')[0] || a.invoiceId;
                        return (
                          <p key={`inv-${a.invoiceId}`}>
                            <span className="text-white font-medium">Factura {label}</span>: imputa $
                            {formatMoneyAr(a.applied)}
                            {a.outstandingAfter > 0.01 ? (
                              <span className="text-amber-300"> · queda pend. ${formatMoneyAr(a.outstandingAfter)}</span>
                            ) : (
                              <span className="text-emerald-400"> · saldada</span>
                            )}
                          </p>
                        );
                      })}
                      {payAllocPreview.orderAllocations.map((a) => {
                        const label = pedidoOptionById.get(a.orderId)?.split(' — ')[0] || a.orderId;
                        return (
                          <p key={`ord-${a.orderId}`}>
                            <span className="text-white font-medium">{label}</span>: imputa $
                            {formatMoneyAr(a.applied)}
                            {a.outstandingAfter > 0.01 ? (
                              <span className="text-amber-300"> · queda pend. ${formatMoneyAr(a.outstandingAfter)}</span>
                            ) : (
                              <span className="text-emerald-400"> · saldado</span>
                            )}
                          </p>
                        );
                      })}
                      {payAllocPreview.remainingUnallocated > 0.01 && (
                        <p className="text-slate-400">
                          Sin asignar a lo elegido: ${formatMoneyAr(payAllocPreview.remainingUnallocated)}
                        </p>
                      )}
                    </>
                  ) : null}
                </div>
              )}

              {(paymentModalMode === 'create' || paymentModalMode === 'edit') && (
                <>
                  <div>
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">Vendedor</label>
                    <select value={paySellerId} onChange={(e) => setPaySellerId(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none">
                      <option value="">(Opcional) —</option>
                      {users.filter(u => u.role === 'SELLER').map((u) => (
                        <option key={u.id} value={u.id}>{u.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-black text-slate-500 uppercase mb-1">Importe</label>
                      <input value={payAmount} onChange={(e) => setPayAmount(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none" placeholder="0" />
                    </div>
                    <div>
                      <label className="block text-xs font-black text-slate-500 uppercase mb-1">Retenciones</label>
                      <input value={payRetention} onChange={(e) => setPayRetention(e.target.value)} className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none" placeholder="0" />
                    </div>
                  </div>
                  {(() => {
                    const total = parseMoneyInput(payAmount || '0');
                    const retention = parseMoneyInput(payRetention || '0');
                    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(retention) || retention <= 0) return null;
                    const collected = Math.round((total - retention) * 100) / 100;
                    return (
                      <p className="text-[11px] text-amber-200/90 -mt-1">
                        Cobro por medio: ${formatMoneyAr(Math.max(0, collected))} · Retenciones: ${formatMoneyAr(retention)} · Total: ${formatMoneyAr(total)}
                      </p>
                    );
                  })()}
                  <p className="text-[11px] text-slate-500 -mt-1">
                    El importe es el total del recibo (lo que se imputa y baja el saldo). Las retenciones van incluidas: en el comprobante el medio de cobro figura por la diferencia.
                  </p>
                  <div>
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">Cargo banco / medio de cobro</label>
                    <select
                      value={payMethod}
                      onChange={(e) => {
                        const v = e.target.value;
                        setPayMethod(isPaymentMethod(v) ? v : '');
                      }}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                    >
                      <option value="">Seleccionar…</option>
                      {PAYMENT_METHODS.map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">Observaciones</label>
                    <textarea value={payNotes} onChange={(e) => setPayNotes(e.target.value)} rows={3} className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none resize-y" />
                  </div>
                </>
              )}
              {paymentModalMode === 'link' && (
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Importe del recibo</label>
                  <div className="w-full bg-slate-900 border border-slate-800 rounded-xl p-3 text-emerald-300 font-black text-lg tabular-nums">
                    ${formatMoneyAr(Number(parseMoneyInput(payAmount || '0')))}
                  </div>
                </div>
              )}
            </div>
            <div className="p-5 border-t border-slate-800 flex gap-2 shrink-0">
              <button onClick={() => setShowPaymentModal(false)} className="flex-1 bg-slate-700 hover:bg-slate-600 text-white px-4 py-3 rounded-2xl font-bold">Cancelar</button>
              <button
                type="button"
                disabled={paySubmitting}
                onClick={async () => {
                  if (paySubmitting) return;
                  try {
                    setPaySubmitting(true);
                    if (paymentModalMode === 'link' && linkTargetPayment) {
                      const isImportedLink =
                        linkTargetPayment.source === 'imported' ||
                        String(linkTargetPayment.id || '').startsWith('mm-');
                      const updated = await api.patchPaymentInvoices(
                        linkTargetPayment.id,
                        payInvoiceIds,
                        payOrderIds,
                        isImportedLink && linkTargetPayment.customerId && linkTargetPayment.importedLineOrder
                          ? {
                              customerId: linkTargetPayment.customerId,
                              importedLineOrder: linkTargetPayment.importedLineOrder,
                            }
                          : undefined
                      );
                      showToast('success', updated.allocationNote || 'Comprobantes asociados al recibo.');
                      setShowPaymentModal(false);
                      loadPayments();
                      return;
                    }
                    const amount = parseMoneyInput(payAmount || '0');
                    const retention = parseMoneyInput(payRetention || '0');
                    if (paymentModalMode === 'create' && payReceiptLoading) { showToast('error', 'Esperá a que se calcule el Nº de recibo'); return; }
                    if (!payDate) { showToast('error', 'Falta fecha'); return; }
                    if (!payCustomerId || payCustomerId === 'ALL') { showToast('error', 'Seleccioná un cliente'); return; }
                    if (Number.isNaN(amount) || amount <= 0) { showToast('error', 'Importe inválido (debe ser mayor a 0)'); return; }
                    if (Number.isNaN(retention) || retention < 0) { showToast('error', 'Retenciones inválidas'); return; }
                    if (retention - amount > 0.009) { showToast('error', 'Las retenciones no pueden superar el importe'); return; }
                    const collected = Math.round((amount - retention) * 100) / 100;
                    if (collected > 0.009 && !payMethod) { showToast('error', 'Seleccioná el medio de cobro (cargo banco)'); return; }
                    if (paymentModalMode === 'edit' && linkTargetPayment) {
                      const updated = await api.updatePayment(linkTargetPayment.id, {
                        date: payDate,
                        amount,
                        retentionAmount: Math.round(Math.max(0, retention) * 100) / 100,
                        notes: payNotes?.trim() || undefined,
                        paymentMethod: payMethod || null,
                        sellerId: paySellerId || null,
                        invoiceIds: payInvoiceIds,
                        orderIds: payOrderIds,
                      });
                      showToast('success', updated.allocationNote || 'Recibo actualizado.');
                      setShowPaymentModal(false);
                      loadPayments();
                      return;
                    }
                    const created = await api.createPayment({
                      customerId: payCustomerId,
                      receiptNumber: payReceipt.trim(),
                      date: payDate,
                      amount,
                      retentionAmount: Math.round(Math.max(0, retention) * 100) / 100,
                      notes: payNotes?.trim() || undefined,
                      paymentMethod: payMethod || undefined,
                      sellerId: paySellerId || null,
                      invoiceId: payInvoiceIds[0] || null,
                      invoiceIds: payInvoiceIds,
                      orderId: payOrderIds[0] || null,
                      orderIds: payOrderIds,
                    });
                    const assigned = String((created as { receiptNumber?: string }).receiptNumber || '').trim();
                    const note = (created as { allocationNote?: string }).allocationNote;
                    showToast(
                      'success',
                      [note || 'Pago cargado.', assigned ? `Recibo ${assigned}.` : ''].filter(Boolean).join(' ')
                    );
                    setShowPaymentModal(false);
                    loadPayments();
                  } catch (err: any) {
                    showToast('error', err?.response?.data?.message || err?.message || 'Error guardando');
                  } finally {
                    setPaySubmitting(false);
                  }
                }}
                className="flex-1 bg-emerald-700 hover:bg-emerald-600 text-white px-4 py-3 rounded-2xl font-black disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
              >
                {paySubmitting && <Loader2 size={18} className="animate-spin shrink-0" aria-hidden />}
                {paySubmitting
                  ? 'Guardando…'
                  : paymentModalMode === 'link'
                    ? 'Guardar asociación'
                    : paymentModalMode === 'edit'
                      ? 'Guardar cambios'
                      : 'Guardar pago'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showManualComprobanteModal && !isSeller && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-slate-900 border border-slate-700 rounded-3xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between shrink-0">
              <h3 className="text-white font-black text-lg">
                {manualEditingId ? 'Editar comprobante manual' : 'Comprobante manual'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowManualComprobanteModal(false);
                  resetManualComprobanteForm();
                }}
                className="text-slate-400 hover:text-white"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              <p className="text-xs text-slate-400 leading-relaxed">
                Para facturas o NC emitidas fuera de LupoHub. El importe es{' '}
                <span className="text-slate-200">bruto (con IVA incluido)</span>, el mismo que figura en el comprobante.
                La percepción IIBB se suma aparte al saldo, tanto en facturas como en notas de crédito.
              </p>
              <label className="flex items-start gap-3 p-3 rounded-xl bg-slate-950/80 border border-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={manualSinDetalle}
                  onChange={(e) => setManualSinDetalle(e.target.checked)}
                  className="mt-1 rounded border-slate-600"
                />
                <span className="text-sm text-slate-300">
                  <span className="font-bold text-white">Sin datos AFIP</span> — no pido punto de venta, número ni
                  CAE (ideal si solo tenés el PDF y el importe).
                </span>
              </label>
              <div className="grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">PDF del comprobante (opcional)</label>
                  <input
                    ref={manualPdfInputRef}
                    type="file"
                    accept="application/pdf,image/jpeg,image/png,image/webp"
                    onChange={(e) => setManualPdfFile(e.target.files?.[0] ?? null)}
                    className="w-full text-sm text-slate-300 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-violet-800 file:text-white file:font-bold"
                  />
                  {manualHasPdf && !manualPdfFile && (
                    <p className="text-xs text-emerald-400/90 mt-1">Ya hay un PDF cargado. Elegí otro archivo para reemplazarlo.</p>
                  )}
                  {manualPdfFile && (
                    <p className="text-xs text-slate-500 mt-1 truncate" title={manualPdfFile.name}>
                      {manualPdfFile.name} ({Math.round(manualPdfFile.size / 1024)} KB)
                    </p>
                  )}
                </div>
                <div className="col-span-2">
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Cliente</label>
                  <select
                    value={manualCustomerId}
                    onChange={(e) => {
                      setManualCustomerId(e.target.value);
                      setManualRefKey('');
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                  >
                    <option value="ALL">Seleccionar…</option>
                    {customersFilteredByProvince.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.businessName || c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Tipo</label>
                  <select
                    value={manualTipo}
                    onChange={(e) => {
                      setManualTipo(e.target.value as 'FACTURA' | 'NC');
                      setManualRefKey('');
                    }}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                  >
                    <option value="FACTURA">Factura</option>
                    <option value="NC">Nota de crédito</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Fecha</label>
                  <input
                    type="date"
                    value={manualFecha}
                    onChange={(e) => setManualFecha(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                  />
                </div>
                {!manualSinDetalle && (
                  <>
                    <div>
                      <label className="block text-xs font-black text-slate-500 uppercase mb-1">Letra</label>
                      <select
                        value={manualLetra}
                        onChange={(e) => setManualLetra(e.target.value as 'A' | 'B')}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                      >
                        <option value="A">A</option>
                        <option value="B">B</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-black text-slate-500 uppercase mb-1">Punto venta</label>
                      <input
                        value={manualPuntoVta}
                        onChange={(e) => setManualPuntoVta(e.target.value.replace(/\D/g, '').slice(0, 5))}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                        placeholder="21"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-xs font-black text-slate-500 uppercase mb-1">Nº comprobante</label>
                      <input
                        value={manualNumero}
                        onChange={(e) => setManualNumero(e.target.value.replace(/\D/g, '').slice(0, 8))}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none font-mono"
                        placeholder="00001234"
                      />
                    </div>
                  </>
                )}
                <div className="col-span-2">
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Importe bruto</label>
                  <input
                    value={manualImporteBruto}
                    onChange={(e) => setManualImporteBruto(e.target.value)}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                    placeholder="0"
                  />
                </div>
                <div className="col-span-2">
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">
                      Percepción IIBB (opcional)
                    </label>
                    <input
                      value={manualAgip}
                      onChange={(e) => setManualAgip(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none"
                      placeholder="0"
                    />
                  </div>
                {!manualSinDetalle && (
                  <div className="col-span-2">
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">CAE (opcional)</label>
                    <input
                      value={manualCae}
                      onChange={(e) => setManualCae(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none font-mono text-sm"
                    />
                  </div>
                )}
                {manualTipo === 'NC' && manualCustomerId !== 'ALL' && (
                  <div className="col-span-2">
                    <label className="block text-xs font-black text-slate-500 uppercase mb-1">
                      Factura de referencia (opcional)
                    </label>
                    <select
                      value={manualRefKey}
                      onChange={(e) => setManualRefKey(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none text-sm"
                      disabled={manualRefsLoading}
                    >
                      <option value="">Sin referencia</option>
                      {manualRefs.map((r) => {
                        const key = r.invoiceId
                          ? `inv:${r.invoiceId}`
                          : `man:${r.manualComprobanteId}`;
                        return (
                          <option key={key} value={key}>
                            {r.label}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                )}
                <div className="col-span-2">
                  <label className="block text-xs font-black text-slate-500 uppercase mb-1">Observaciones</label>
                  <textarea
                    value={manualNotes}
                    onChange={(e) => setManualNotes(e.target.value)}
                    rows={2}
                    className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-white outline-none resize-y text-sm"
                  />
                </div>
              </div>
            </div>
            <div className="p-5 border-t border-slate-800 flex gap-2 shrink-0">
              {manualEditingId && (
                <button
                  type="button"
                  onClick={() =>
                    handleDeleteManualComprobante({
                      id: manualEditingId,
                      tipo: manualTipo,
                      manual: true,
                      customerBusinessName:
                        customersFilteredByProvince.find((c) => c.id === manualCustomerId)?.businessName ||
                        customersFilteredByProvince.find((c) => c.id === manualCustomerId)?.name
                    })
                  }
                  className="px-4 py-3 rounded-2xl font-bold border border-red-800/60 bg-red-950/40 text-red-300 hover:bg-red-900/50 inline-flex items-center justify-center gap-2"
                >
                  <Trash2 size={16} />
                  Eliminar
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowManualComprobanteModal(false);
                  resetManualComprobanteForm();
                }}
                className="flex-1 bg-slate-700 hover:bg-slate-600 text-white px-4 py-3 rounded-2xl font-bold"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={manualSubmitting}
                onClick={async () => {
                  if (manualSubmitting) return;
                  const bruto = parseMoneyInput(manualImporteBruto);
                  if (!manualCustomerId || manualCustomerId === 'ALL') {
                    showToast('error', 'Seleccioná un cliente');
                    return;
                  }
                  if (!manualFecha) {
                    showToast('error', 'Falta la fecha');
                    return;
                  }
                  let pv: number | undefined;
                  let num: number | undefined;
                  if (!manualSinDetalle) {
                    pv = parseInt(manualPuntoVta, 10);
                    num = parseInt(manualNumero, 10);
                    if (!Number.isFinite(pv) || !Number.isFinite(num)) {
                      showToast('error', 'Punto de venta y número inválidos');
                      return;
                    }
                  }
                  if (!Number.isFinite(bruto) || bruto <= 0) {
                    showToast('error', 'Importe bruto inválido');
                    return;
                  }
                  let refInvoiceId: string | undefined;
                  let refManualComprobanteId: string | undefined;
                  if (manualRefKey.startsWith('inv:')) {
                    refInvoiceId = manualRefKey.slice(4);
                  } else if (manualRefKey.startsWith('man:')) {
                    refManualComprobanteId = manualRefKey.slice(4);
                  }
                  try {
                    setManualSubmitting(true);
                    const payload = {
                      customerId: manualCustomerId,
                      tipo: manualTipo,
                      fecha: manualFecha,
                      sinDetalle: manualSinDetalle,
                      letra: manualLetra,
                      ...(manualSinDetalle
                        ? {}
                        : {
                            puntoVenta: pv,
                            cbteTipo: cbteTipoFromLetra(manualLetra, manualTipo),
                            cbteDesde: num,
                            cbteHasta: num,
                            cae: manualCae.trim() || undefined
                          }),
                      importeBruto: bruto,
                      agipRetPer: parseMoneyInput(manualAgip || '0'),
                      notes: manualNotes.trim() || undefined,
                      refInvoiceId,
                      refManualComprobanteId,
                      pdf: manualPdfFile
                    };
                    const saved = manualEditingId
                      ? await api.updateManualComprobante(manualEditingId, payload)
                      : await api.createManualComprobante(payload);
                    showToast(
                      'success',
                      `${manualTipo === 'FACTURA' ? 'Factura' : 'NC'} ${saved.comprobante} ${manualEditingId ? 'actualizada' : 'cargada'} ($${formatMoneyAr(saved.importeTotal ?? saved.importeConIva ?? 0)}).`
                    );
                    setShowManualComprobanteModal(false);
                    resetManualComprobanteForm();
                    load();
                  } catch (err: any) {
                    showToast('error', err?.response?.data?.message || err?.message || 'Error guardando');
                  } finally {
                    setManualSubmitting(false);
                  }
                }}
                className="flex-1 bg-violet-700 hover:bg-violet-600 text-white px-4 py-3 rounded-2xl font-black disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {manualSubmitting && <Loader2 size={18} className="animate-spin" />}
                {manualSubmitting ? 'Guardando…' : manualEditingId ? 'Guardar cambios' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}

      <EmitDebitNoteModal
        order={ndOrder}
        onClose={() => setNdOrder(null)}
        products={products}
        customers={customers}
        remitente={mergedRemitenteForFactura()}
        defaultTipo="monto"
        onEmitted={() => void load()}
      />
    </div>
  );
};

export default Billing;

