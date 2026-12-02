import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, Loader2, Package, ScanLine, Search, Trash2, Undo2 } from 'lucide-react';
import { Customer, Order, OrderItem, OrderStatus, Product } from '../types';
import { api } from '../services/api';
import { formatOrderDate } from '../utils/formatDate';

type ScanResult = Awaited<ReturnType<typeof api.scanOrderAssembly>>;

type Props = {
  orders: Order[];
  /** Para mostrar el nombre del cliente si el pedido no lo trae. */
  customers?: Customer[];
  /** Variantes del catálogo, para asignar un EAN desconocido a un artículo que no está en el pedido. */
  products?: Product[];
  initialOrderId?: string;
  onOpenOrder: (orderId: string) => void;
  onPicked: (orderId: string, lines: ScanResult['lines']) => void;
  onFinish: (orderId: string) => Promise<boolean>;
  /** Vuelve a traer los pedidos (cuando otro dispositivo cambió la lista o cerró el pedido). */
  onRefresh?: () => void;
};

/** Cada cuánto se mira si otro dispositivo escaneó algo (pedido abierto) y si cambió la lista. */
const LIVE_ORDER_MS = 1500;
const LIVE_QUEUE_MS = 4000;

function isPreparingStatus(status: string): boolean {
  return status === OrderStatus.PREPARING || status === 'Preparación' || status === 'Preparando';
}

type ArticleRow = {
  variantId: string;
  sku: string;
  name: string;
  size: string;
  color: string;
  quantity: number;
  picked: number;
  sellAsPack: boolean;
  barcode: string;
};

function beep(ok: boolean) {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = ok ? 880 : 220;
    osc.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.value = 0.06;
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.07 : 0.18));
    osc.onended = () => ctx.close().catch(() => undefined);
  } catch {
    /* el navegador puede bloquear el audio hasta un gesto */
  }
}

/** Alarma de error: tres pitidos graves + vibración larga. Imposible de confundir con una lectura buena. */
function alarm() {
  try {
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    gain.gain.value = 0.12;
    gain.connect(ctx.destination);
    for (let i = 0; i < 3; i++) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = 196;
      osc.connect(gain);
      const start = ctx.currentTime + i * 0.28;
      osc.start(start);
      osc.stop(start + 0.2);
      if (i === 2) osc.onended = () => ctx.close().catch(() => undefined);
    }
  } catch {
    /* el navegador puede bloquear el audio hasta un gesto */
  }
  if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([250, 120, 250, 120, 250]);
}

type AssemblyAlertKind = 'extra' | 'not_in_order' | 'unknown_code' | 'other';

const ALERT_TITLE: Record<AssemblyAlertKind, string> = {
  extra: 'UNO DE MÁS',
  not_in_order: 'NO VA EN ESTE PEDIDO',
  unknown_code: 'CÓDIGO DESCONOCIDO',
  other: 'REVISÁ ESTA LECTURA',
};

function alertKindFromMessage(message: string): AssemblyAlertKind {
  const m = message.toLowerCase();
  if (m.includes('uno de más') || m.includes('ya está completo')) return 'extra';
  if (m.includes('no va en este pedido') || m.includes('no está en este pedido')) return 'not_in_order';
  if (m.includes('no es de ningún artículo') || m.includes('no hay un producto')) return 'unknown_code';
  return 'other';
}

function applyPickedLines(items: OrderItem[], lines: ScanResult['lines']): OrderItem[] {
  if (
    items.length === lines.length &&
    items.every((item, i) => String(item.variantId || '') === String(lines[i].variantId))
  ) {
    return items.map((item, i) => ({ ...item, picked: lines[i].picked }));
  }
  const buckets = new Map<string, number[]>();
  for (const line of lines) {
    const key = String(line.variantId);
    const list = buckets.get(key) || [];
    list.push(line.picked);
    buckets.set(key, list);
  }
  return items.map((item) => {
    const list = buckets.get(String(item.variantId || ''));
    if (!list?.length) return item;
    return { ...item, picked: list.shift() ?? item.picked ?? 0 };
  });
}

function groupArticles(items: OrderItem[]): ArticleRow[] {
  const map = new Map<string, ArticleRow>();
  for (const item of items) {
    const key = String(item.variantId || item.productId || item.sku || '');
    const current = map.get(key);
    const qty = Math.max(0, Number(item.quantity) || 0);
    const picked = Math.max(0, Number(item.picked) || 0);
    if (!current) {
      map.set(key, {
        variantId: String(item.variantId || ''),
        sku: item.sku || '',
        name: item.productName || 'Artículo',
        size: item.sizeCode || '',
        color: item.colorName || '',
        quantity: qty,
        picked,
        sellAsPack: !!item.sellAsPack,
        barcode: String(item.barcode || '').trim(),
      });
    } else {
      current.quantity += qty;
      current.picked += picked;
      current.sellAsPack = current.sellAsPack || !!item.sellAsPack;
      if (!current.barcode) current.barcode = String(item.barcode || '').trim();
    }
  }
  return [...map.values()].sort((a, b) => {
    const aLeft = a.quantity - a.picked > 0 ? 0 : 1;
    const bLeft = b.quantity - b.picked > 0 ? 0 : 1;
    if (aLeft !== bLeft) return aLeft - bLeft;
    return `${a.name} ${a.color} ${a.size}`.localeCompare(`${b.name} ${b.color} ${b.size}`, 'es');
  });
}

const OrderAssembler: React.FC<Props> = ({ orders, customers = [], products = [], initialOrderId, onOpenOrder, onPicked, onFinish, onRefresh }) => {
  /** EAN asignados desde el armador en esta sesión (la lista de productos no se recarga sola). */
  const [assignedEans, setAssignedEans] = useState<Record<string, string>>({});
  const eanByVariant = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of products) {
      const ean = String(p.barcode || '').trim();
      if (ean) map.set(String(p.id), ean);
    }
    for (const [variantId, ean] of Object.entries(assignedEans)) map.set(variantId, ean);
    return map;
  }, [products, assignedEans]);
  const customerById = useMemo(() => new Map(customers.map((c) => [String(c.id), c])), [customers]);
  const customerName = (o: Order): string => {
    const own = String(o.customerBusinessName || '').trim();
    if (own) return own;
    const c = customerById.get(String(o.customerId || ''));
    return String(c?.businessName || '').trim() || String(c?.name || '').trim() || 'Cliente sin nombre';
  };
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const lastHit = useRef<{ code: string; at: number } | null>(null);
  const loadedFor = useRef('');
  /** Último escaneo ya mostrado (propio o de otro dispositivo). */
  const lastSeq = useRef(0);
  /** Sube con cada lectura propia: una consulta en vivo que salió antes se descarta. */
  const localVersion = useRef(0);
  const lastQueueRefresh = useRef(0);
  const itemsRef = useRef<OrderItem[]>([]);
  const callbacks = useRef({ onPicked, onRefresh });
  callbacks.current = { onPicked, onRefresh };
  /** En el celular no se enfoca el campo solo: abriría el teclado sobre la lista. */
  const isTouch = useMemo(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches,
    []
  );
  const focusInput = () => {
    if (!isTouch) inputRef.current?.focus();
  };
  const [queueCounts, setQueueCounts] = useState<Record<string, { ordered: number; picked: number }>>({});
  const [notice, setNotice] = useState('');
  const [remoteFlash, setRemoteFlash] = useState(false);
  /** Alerta grande en pantalla (uno de más, no va, código desconocido). Se cierra sola a los 3 s, a mano o con la próxima lectura buena. */
  const [scanAlert, setScanAlert] = useState<{ kind: AssemblyAlertKind; message: string; remote: boolean; code?: string } | null>(null);
  const [alertCount, setAlertCount] = useState(0);
  const lastAlertShown = useRef<{ message: string; at: number } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  /** EAN leído que no es de ningún artículo: se elige a cuál del pedido corresponde. */
  const [unknownCode, setUnknownCode] = useState<string | null>(null);
  const [assignVariantId, setAssignVariantId] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [assignError, setAssignError] = useState('');
  const [assignQuery, setAssignQuery] = useState('');
  /** EAN de un artículo que no va en el pedido: se puede agregar 1. */
  const [notInOrderCode, setNotInOrderCode] = useState<string | null>(null);
  const [notInOrderLabel, setNotInOrderLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState('');
  const lastItemsReload = useRef(0);

  const raiseAlert = (message: string, kind: AssemblyAlertKind, remote: boolean, code?: string) => {
    const prev = lastAlertShown.current;
    // La misma alerta llega por la respuesta propia y por el refresco en vivo: se muestra una vez.
    // Una lectura propia siempre se muestra (si se vuelve a escanear el mismo código, vuelve a avisar).
    if (remote && prev && prev.message === message && Date.now() - prev.at < 6000) return;
    lastAlertShown.current = { message, at: Date.now() };
    setScanAlert({ kind, message, remote, code });
    setAlertCount((n) => n + 1);
    setStatusOk(false);
    setStatus(message);
    alarm();
  };

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(initialOrderId || '');
  const [items, setItems] = useState<OrderItem[]>([]);
  const [status, setStatus] = useState('');
  const [statusOk, setStatusOk] = useState(true);
  const [looking, setLooking] = useState(false);
  const [lastVariantId, setLastVariantId] = useState('');
  const [lastUndo, setLastUndo] = useState<{ variantId: string } | null>(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const queue = useMemo(
    () =>
      orders
        .filter(
          (order) =>
            !order.archived &&
            (order.status === OrderStatus.PREPARING || order.status === ('Preparación' as OrderStatus))
        )
        .sort((a, b) => String(a.date).localeCompare(String(b.date))),
    [orders]
  );

  const filteredQueue = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return queue;
    return queue.filter((order) => {
      const text = [customerName(order), order.notes, order.remitoNumber, order.id]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return text.includes(needle);
    });
  }, [queue, query]);

  const order = queue.find((row) => row.id === selectedId) || null;

  useEffect(() => {
    if (initialOrderId) setSelectedId(initialOrderId);
  }, [initialOrderId]);

  useEffect(() => {
    if (!selectedId) {
      loadedFor.current = '';
      setItems([]);
      return;
    }
    if (loadedFor.current === selectedId) return;
    const source = orders.find((row) => row.id === selectedId);
    if (!source) return;
    loadedFor.current = selectedId;
    setItems((source.items || []).map((item) => ({ ...item, picked: item.picked ?? 0 })));
    setStatus('');
    setLastVariantId('');
    setLastUndo(null);
    setConfirmFinish(false);
    setNotice('');
    setScanAlert(null);
    setAlertCount(0);
    setConfirmReset(false);
    setUnknownCode(null);
    setAssignVariantId('');
    setAssignError('');
    setNotInOrderCode(null);
    setAddError('');
    lastAlertShown.current = null;
    lastSeq.current = 0;
    const t = window.setTimeout(focusInput, 80);
    return () => window.clearTimeout(t);
  }, [selectedId, orders]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  // Pedido abierto: trae lo escaneado desde otros dispositivos.
  useEffect(() => {
    if (!selectedId) return;
    const orderId = selectedId;
    let stopped = false;
    let timer: number | undefined;
    let closedHits = 0;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible' && !busyRef.current && loadedFor.current === orderId) {
        const version = localVersion.current;
        try {
          const state = await api.getOrderAssemblyState(orderId);
          if (stopped) return;
          // Respuesta rara (servidor viejo, proxy, etc.): no se toca nada.
          if (!state || typeof state.status !== 'string' || !state.status || !Array.isArray(state.lines)) {
            throw new Error('estado inválido');
          }
          const closed = state.archived === true || !isPreparingStatus(state.status);
          closedHits = closed ? closedHits + 1 : 0;
          // Se confirma dos veces seguidas antes de sacar el pedido de la pantalla.
          if (closed && closedHits >= 2 && !busyRef.current) {
            stopped = true;
            setNotice('El pedido que tenías abierto se cerró desde otro dispositivo.');
            setSelectedId('');
            onOpenOrder('');
            callbacks.current.onRefresh?.();
            return;
          }
          if (!closed && version === localVersion.current && !busyRef.current) {
            const current = itemsRef.current;
            // Otro dispositivo agregó un artículo al pedido: se recargan las líneas.
            const known = new Set(current.map((item) => String(item.variantId || '')));
            if (state.lines.some((line) => !known.has(String(line.variantId)))) {
              if (Date.now() - lastItemsReload.current > 8000) {
                lastItemsReload.current = Date.now();
                loadedFor.current = '';
                callbacks.current.onRefresh?.();
              }
            }
            const next = applyPickedLines(current, state.lines);
            const changed = next.some((item, i) => (Number(item.picked) || 0) !== (Number(current[i]?.picked) || 0));
            if (changed) {
              itemsRef.current = next;
              setItems(next);
              callbacks.current.onPicked(orderId, state.lines);
            }
            const last = state.last;
            if (last && state.seq > lastSeq.current) {
              const isNew = lastSeq.current > 0 || Date.now() - last.at < 5000;
              lastSeq.current = state.seq;
              if (isNew && last.alert) {
                if (last.variantId) setLastVariantId(last.variantId);
                raiseAlert(last.message, last.alert, true);
              } else if (isNew && last.reset) {
                setLastVariantId('');
                setLastUndo(null);
                setStatus(last.message);
                setStatusOk(true);
                beep(true);
              } else if (isNew) {
                setScanAlert(null);
                setLastVariantId(last.variantId);
                setStatus(last.message);
                setStatusOk(true);
                setRemoteFlash(true);
                window.setTimeout(() => setRemoteFlash(false), 900);
                window.setTimeout(() => {
                  document
                    .getElementById(`assembly-row-${last.variantId}`)
                    ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                }, 60);
                beep(true);
                if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(last.undo ? [20, 60, 20] : 40);
              }
            }
          }
        } catch {
          /* sin conexión un momento: se reintenta en el próximo ciclo */
        }
      }
      if (!stopped) timer = window.setTimeout(tick, LIVE_ORDER_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Lista: cuánto falta en cada pedido y si entró o salió alguno.
  const queueIdsKey = useMemo(() => queue.map((o) => o.id).sort().join('|'), [queue]);
  useEffect(() => {
    if (selectedId) return;
    let stopped = false;
    let timer: number | undefined;

    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible') {
        try {
          const res = await api.getAssemblyQueue();
          if (stopped) return;
          if (!res || !Array.isArray(res.orders)) throw new Error('lista inválida');
          const counts: Record<string, { ordered: number; picked: number }> = {};
          for (const row of res.orders) counts[row.id] = { ordered: row.ordered, picked: row.picked };
          setQueueCounts(counts);
          const remoteKey = res.orders.map((o) => o.id).sort().join('|');
          if (remoteKey !== queueIdsKey && Date.now() - lastQueueRefresh.current > 30000) {
            lastQueueRefresh.current = Date.now();
            callbacks.current.onRefresh?.();
          }
        } catch {
          /* se reintenta */
        }
      }
      if (!stopped) timer = window.setTimeout(tick, LIVE_QUEUE_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [selectedId, queueIdsKey]);

  const articles = useMemo(() => groupArticles(items), [items]);
  const totalOrdered = useMemo(() => articles.reduce((sum, row) => sum + row.quantity, 0), [articles]);
  const totalPicked = useMemo(() => articles.reduce((sum, row) => sum + row.picked, 0), [articles]);
  const remaining = Math.max(0, totalOrdered - totalPicked);
  const progress = totalOrdered > 0 ? Math.round((totalPicked / totalOrdered) * 100) : 0;
  const complete = totalOrdered > 0 && remaining === 0;

  const openOrder = (orderId: string) => {
    setSelectedId(orderId);
    onOpenOrder(orderId);
  };

  const backToQueue = () => {
    setSelectedId('');
    onOpenOrder('');
  };

  const applyResult = (result: ScanResult) => {
    localVersion.current += 1;
    if (result.seq && result.seq > lastSeq.current) lastSeq.current = result.seq;
    const added = result.addedItem;
    setItems((prev) => applyPickedLines(added ? [...prev, added] : prev, result.lines));
    onPicked(selectedId, result.lines);
    if (added) callbacks.current.onRefresh?.();
    setScanAlert(null);
    setLastVariantId(result.variantId);
    setStatus(result.message);
    setStatusOk(true);
    if (!result.undo) setLastUndo({ variantId: result.variantId });
    else setLastUndo(null);
    beep(true);
    if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(30);
  };

  const scan = async (raw: string) => {
    const code = raw.replace(/\D/g, '');
    if (!order || !/^\d{8}$|^\d{12,14}$/.test(code) || busyRef.current) return;
    const prev = lastHit.current;
    if (prev && prev.code === code && Date.now() - prev.at < 220) return;
    lastHit.current = { code, at: Date.now() };
    busyRef.current = true;
    setLooking(true);
    if (inputRef.current) inputRef.current.value = '';
    try {
      const result = await api.scanOrderAssembly(order.id, { barcode: code });
      applyResult(result);
    } catch (error: any) {
      const message = error?.message || 'No pude leer ese código.';
      const kind = alertKindFromMessage(message);
      raiseAlert(message, kind, false, kind === 'unknown_code' || kind === 'not_in_order' ? code : undefined);
    } finally {
      busyRef.current = false;
      setLooking(false);
      window.setTimeout(focusInput, 30);
    }
  };

  const adjust = async (variantId: string, undo: boolean) => {
    if (!order || !variantId || busyRef.current) return;
    busyRef.current = true;
    setLooking(true);
    try {
      const result = await api.scanOrderAssembly(order.id, { variantId, undo });
      applyResult(result);
    } catch (error: any) {
      setStatusOk(false);
      setStatus(error?.message || 'No se pudo actualizar esa unidad.');
      beep(false);
    } finally {
      busyRef.current = false;
      setLooking(false);
      window.setTimeout(focusInput, 30);
    }
  };

  /** Cierra el cartel rojo. Si era un EAN desconocido leído acá, abre el selector de artículo. */
  const scanAlertRef = useRef(scanAlert);
  scanAlertRef.current = scanAlert;
  const dismissAlert = () => {
    const current = scanAlertRef.current;
    setScanAlert(null);
    if (current?.kind === 'unknown_code' && current.code && !current.remote) {
      setUnknownCode(current.code);
      setAssignVariantId('');
      setAssignError('');
      setAssignQuery('');
    } else if (current?.kind === 'not_in_order' && current.code && !current.remote) {
      setNotInOrderCode(current.code);
      setNotInOrderLabel(current.message.replace(/\s*NO va en este pedido\.?\s*Sacalo\.?\s*$/i, '').trim());
      setAddError('');
    } else {
      window.setTimeout(focusInput, 30);
    }
  };

  useEffect(() => {
    if (!scanAlert) return;
    const t = window.setTimeout(dismissAlert, 3000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanAlert]);

  const cancelAssign = () => {
    setUnknownCode(null);
    setAssignVariantId('');
    setAssignError('');
    lastHit.current = null;
    window.setTimeout(focusInput, 30);
  };

  const confirmAssign = async () => {
    if (!order || !unknownCode || !assignVariantId || assigning || busyRef.current) return;
    setAssigning(true);
    setAssignError('');
    try {
      const saved = await api.assignVariantBarcode(assignVariantId, unknownCode);
      const savedEan = String(saved?.barcode || unknownCode);
      const variantId = assignVariantId;
      // Queda guardado en la base; se refleja en la fila sin esperar a recargar.
      setItems((prev) =>
        prev.map((item) => (String(item.variantId || '') === variantId ? { ...item, barcode: savedEan } : item))
      );
      setAssignedEans((prev) => ({ ...prev, [variantId]: savedEan }));
      // Que la lista de pedidos de la app también traiga el EAN nuevo.
      callbacks.current.onRefresh?.();
    } catch (error: any) {
      setAssignError(error?.message || 'No pude asignar el EAN.');
      beep(false);
      setAssigning(false);
      return;
    }
    const code = unknownCode;
    setUnknownCode(null);
    setAssignVariantId('');
    setAssignQuery('');
    setAssigning(false);
    lastHit.current = null;
    // Se vuelve a leer el código: si va en el pedido suma 1; si no va o ya está completo, avisa como siempre.
    await scan(code);
  };

  /** Búsqueda en todo el catálogo (para EAN de artículos que no están en el pedido). */
  const catalogMatches = useMemo(() => {
    const words = assignQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [] as Product[];
    const inOrder = new Set(items.map((item) => String(item.variantId || '')));
    return products
      .filter((p) => !inOrder.has(String(p.id)))
      .filter((p) => {
        const text = `${p.sku || ''} ${p.base_sku || ''} ${p.name || ''} ${p.color || ''} ${p.size || ''}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .slice(0, 30);
  }, [products, items, assignQuery]);

  const cancelAdd = () => {
    setNotInOrderCode(null);
    setAddError('');
    lastHit.current = null;
    window.setTimeout(focusInput, 30);
  };

  const confirmAdd = async () => {
    if (!order || !notInOrderCode || adding || busyRef.current) return;
    busyRef.current = true;
    setAdding(true);
    setLooking(true);
    setAddError('');
    try {
      const result = await api.scanOrderAssembly(order.id, { barcode: notInOrderCode, addToOrder: true });
      applyResult(result);
      setNotInOrderCode(null);
      lastHit.current = null;
      window.setTimeout(() => {
        document
          .getElementById(`assembly-row-${result.variantId}`)
          ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 60);
    } catch (error: any) {
      setAddError(error?.message || 'No se pudo agregar al pedido.');
      beep(false);
    } finally {
      busyRef.current = false;
      setAdding(false);
      setLooking(false);
    }
  };

  const finish = async () => {
    if (!order || finishing) return;
    setFinishing(true);
    busyRef.current = true;
    try {
      const ok = await onFinish(order.id);
      if (ok) backToQueue();
    } finally {
      busyRef.current = false;
      setFinishing(false);
      setConfirmFinish(false);
    }
  };

  const resetAll = async () => {
    if (!order || resetting || busyRef.current) return;
    setResetting(true);
    busyRef.current = true;
    try {
      const result = await api.resetOrderAssembly(order.id);
      localVersion.current += 1;
      if (result.seq > lastSeq.current) lastSeq.current = result.seq;
      setItems((prev) => applyPickedLines(prev, result.lines));
      onPicked(order.id, result.lines);
      setScanAlert(null);
      setLastVariantId('');
      setLastUndo(null);
      setStatus(result.message);
      setStatusOk(true);
      setConfirmReset(false);
    } catch (error: any) {
      setStatusOk(false);
      setStatus(error?.message || 'No se pudo vaciar el armado.');
      beep(false);
    } finally {
      busyRef.current = false;
      setResetting(false);
      window.setTimeout(focusInput, 30);
    }
  };

  const missingArticles = articles.filter((row) => row.quantity - row.picked > 0);

  if (!order) {
    return (
      <div className="space-y-4">
        <div className="rounded-2xl border border-slate-700 bg-slate-900 px-4 py-3">
          <p className="text-sm text-slate-300 leading-snug">
            Administración pasa el pedido desde Mayoristas. Acá cada lectura de la pistola descuenta una unidad de lo que falta armar.
            Si abrís el mismo pedido en la compu y en el celular, los dos ven las lecturas al instante.
          </p>
        </div>
        {notice && (
          <div className="rounded-xl border border-sky-800/60 bg-sky-950/40 px-3 py-2 text-sm text-sky-100 flex items-start justify-between gap-2" role="status">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice('')} className="text-sky-300 hover:text-white text-xs font-bold shrink-0">
              Cerrar
            </button>
          </div>
        )}
        <label className="block">
          <span className="sr-only">Buscar pedido</span>
          <span className="relative block">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" size={16} aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar por cliente, nota o remito"
              className="w-full bg-slate-900 border border-slate-700 rounded-xl py-3 pl-9 pr-3 text-sm text-white outline-none focus:border-emerald-500"
            />
          </span>
        </label>
        {filteredQueue.length === 0 ? (
          <div className="text-center py-16 bg-slate-900/50 rounded-3xl border-2 border-dashed border-slate-800">
            <Package size={40} className="mx-auto text-slate-700 mb-2" aria-hidden />
            <p className="text-slate-400 font-medium">No hay pedidos en el armador.</p>
            <p className="text-xs text-slate-500 mt-1">Cuando administración los pasa, aparecen en esta lista.</p>
          </div>
        ) : (
          <ul className="space-y-2">
            {filteredQueue.map((row) => {
              const live = queueCounts[row.id];
              const ordered = live ? live.ordered : row.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
              const picked = live ? live.picked : row.items.reduce((sum, item) => sum + (Number(item.picked) || 0), 0);
              const left = Math.max(0, ordered - picked);
              return (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => openOrder(row.id)}
                    className="w-full text-left rounded-2xl border border-slate-700 bg-slate-900 hover:border-emerald-700/70 px-4 py-3 transition"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-bold text-white truncate">{customerName(row)}</p>
                        <p className="text-xs text-slate-400 mt-0.5">
                          {formatOrderDate(row.date)}
                          {row.remitoNumber ? ` · Remito ${row.remitoNumber}` : ''}
                          {row.notes ? ` · ${row.notes}` : ''}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className={`text-lg font-black tabular-nums ${left === 0 ? 'text-emerald-400' : 'text-white'}`}>{left}</p>
                        <p className="text-[10px] uppercase font-bold text-slate-500">por escanear</p>
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div
      className="flex flex-col gap-3"
      onPointerDown={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, input, a, textarea')) return;
        focusInput();
      }}
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={backToQueue}
          className="shrink-0 w-11 h-11 flex items-center justify-center rounded-xl bg-slate-800 text-slate-200 hover:text-white"
          aria-label="Volver a la lista"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-black text-white truncate">{customerName(order)}</h2>
          <p className="text-xs text-slate-400 truncate">
            {formatOrderDate(order.date)}
            {order.remitoNumber ? ` · Remito ${order.remitoNumber}` : ''}
            {order.notes ? ` · ${order.notes}` : ''}
          </p>
        </div>
        <div className="text-right shrink-0">
          <p className={`text-2xl font-black tabular-nums ${complete ? 'text-emerald-400' : 'text-white'}`}>{remaining}</p>
          <p className="text-[10px] uppercase font-bold text-slate-500 -mt-0.5">faltan</p>
        </div>
      </div>

      <div className="h-1.5 w-full bg-slate-800 rounded-full overflow-hidden" aria-hidden>
        <div
          className={`h-full ${complete ? 'bg-emerald-500' : 'bg-emerald-600'}`}
          style={{ width: `${progress}%` }}
        />
      </div>
      <p className="text-xs text-slate-400">
        <strong className="text-white tabular-nums">{totalPicked}</strong> de {totalOrdered} escaneadas
        {complete ? ' · pedido completo' : ''}
        {alertCount > 0 && (
          <span className="ml-1 text-red-300 font-bold">· {alertCount} {alertCount === 1 ? 'alerta' : 'alertas'} en este armado</span>
        )}
      </p>

      <label className="block">
        <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Pistola</span>
        <input
          ref={inputRef}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          autoFocus={!isTouch}
          placeholder={isTouch ? 'Tocá acá si tenés pistola en el celular' : 'Escaneá el artículo'}
          aria-label="Código de barras"
          className="mt-1 w-full bg-slate-900 border border-slate-600 rounded-xl px-4 py-3 text-white font-mono text-lg outline-none focus:border-emerald-500"
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === 'Tab') {
              const value = inputRef.current?.value || '';
              if (!value.trim()) return;
              e.preventDefault();
              void scan(value);
            }
          }}
        />
      </label>

      <div
        role="status"
        aria-live="assertive"
        className={`rounded-xl border px-3 py-3 text-sm min-h-[48px] flex items-center gap-2 transition-colors ${
          remoteFlash
            ? 'border-emerald-400 bg-emerald-800/60 text-white'
            : !status
            ? 'border-slate-800 text-slate-500'
            : statusOk
              ? 'border-emerald-800/60 bg-emerald-950/40 text-emerald-100'
              : 'border-red-900/50 bg-red-950/30 text-red-100'
        }`}
      >
        {looking && <Loader2 size={16} className="animate-spin shrink-0" aria-hidden />}
        {!looking && statusOk && status && <ScanLine size={16} className="shrink-0 text-emerald-400" aria-hidden />}
        <span>{status || 'Esperando un código…'}</span>
      </div>

      <ul className="space-y-2">
        {articles.map((row) => {
          const left = Math.max(0, row.quantity - row.picked);
          const done = left === 0;
          const active = row.variantId && row.variantId === lastVariantId;
          return (
            <li
              key={row.variantId || `${row.sku}-${row.size}-${row.color}`}
              id={row.variantId ? `assembly-row-${row.variantId}` : undefined}
              className={`rounded-2xl border px-3 py-3 ${
                done
                  ? 'border-emerald-900/40 bg-slate-900/40'
                  : active
                    ? 'border-emerald-500 bg-slate-900'
                    : 'border-slate-700 bg-slate-900'
              }`}
            >
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className={`font-bold leading-snug ${done ? 'text-slate-500 line-through' : 'text-white'}`}>
                    {row.name}
                  </p>
                  <p className="text-xs text-slate-400 mt-0.5 truncate">
                    {row.sku}
                    {row.color ? ` · ${row.color}` : ''}
                    {row.size ? ` · ${row.size}` : ''}
                    {row.sellAsPack ? ' · en packs' : ''}
                  </p>
                  {(() => {
                    const ean = row.barcode || (row.variantId ? eanByVariant.get(row.variantId) : undefined);
                    return ean ? (
                      <p className="text-xs text-slate-300 mt-0.5 font-mono">EAN {ean}</p>
                    ) : (
                      <p className="text-xs text-amber-400/90 mt-0.5 font-semibold">Sin EAN</p>
                    );
                  })()}
                </div>
                <div className="text-right shrink-0">
                  <p className={`text-2xl font-black tabular-nums leading-none ${done ? 'text-emerald-400' : 'text-white'}`}>
                    {done ? <Check className="inline" size={22} aria-label="Completo" /> : left}
                  </p>
                  <p className="text-[10px] uppercase font-bold text-slate-500 mt-1">
                    {done ? 'listo' : `de ${row.quantity}`}
                  </p>
                </div>
                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    disabled={looking || done || !row.variantId}
                    onClick={() => { void adjust(row.variantId, false); }}
                    className="w-11 h-11 rounded-lg bg-emerald-700 text-white font-black disabled:opacity-30"
                    aria-label={`Sumar una unidad de ${row.name}`}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    disabled={looking || row.picked <= 0 || !row.variantId}
                    onClick={() => { void adjust(row.variantId, true); }}
                    className="w-11 h-11 rounded-lg bg-slate-800 text-slate-200 font-black disabled:opacity-30"
                    aria-label={`Restar una unidad de ${row.name}`}
                  >
                    −
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-0 z-10 flex gap-2 bg-slate-950/95 backdrop-blur py-2">
        <button
          type="button"
          disabled={!lastUndo || looking}
          onClick={() => lastUndo && void adjust(lastUndo.variantId, true)}
          className="h-12 px-3 rounded-xl bg-slate-800 text-slate-100 text-sm font-bold inline-flex items-center gap-2 disabled:opacity-40"
        >
          <Undo2 size={16} aria-hidden />
          Deshacer
        </button>
        <button
          type="button"
          disabled={looking || resetting || totalPicked <= 0}
          onClick={() => setConfirmReset(true)}
          className="h-12 px-3 rounded-xl bg-slate-800 text-red-200 text-sm font-bold inline-flex items-center gap-2 disabled:opacity-40"
        >
          <Trash2 size={16} aria-hidden />
          Vaciar
        </button>
        <button
          type="button"
          disabled={finishing || looking || totalPicked <= 0}
          onClick={() => {
            if (complete) {
              void finish();
            } else {
              alarm();
              setConfirmFinish(true);
            }
          }}
          className={`flex-1 h-12 rounded-xl font-black text-sm ${
            complete ? 'bg-emerald-600 text-white' : 'bg-sky-600 text-white'
          } disabled:opacity-40`}
        >
          {finishing ? 'Guardando…' : complete ? 'Terminar armado' : 'Pasar a control'}
        </button>
      </div>

      {confirmFinish && (
        <div className="fixed inset-0 z-[80] bg-black/70 flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="finish-assembly-title">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border-2 border-red-600 p-5 max-h-[85vh] flex flex-col">
            <h3 id="finish-assembly-title" className="text-lg font-black text-red-300 inline-flex items-center gap-2">
              <AlertTriangle size={20} aria-hidden />
              Faltan {remaining} {remaining === 1 ? 'unidad' : 'unidades'}
            </h3>
            <p className="text-sm text-slate-300 mt-2">
              Si pasás igual, el total, la factura y el stock van a tomar solo las {totalPicked} unidades escaneadas.
            </p>
            <ul className="mt-3 space-y-1.5 overflow-y-auto min-h-0">
              {missingArticles.map((row) => (
                <li
                  key={row.variantId || `${row.sku}-${row.size}-${row.color}`}
                  className="flex items-center justify-between gap-3 rounded-lg bg-red-950/40 border border-red-900/60 px-3 py-2"
                >
                  <span className="min-w-0 text-sm text-white">
                    <span className="font-bold">{row.name}</span>
                    <span className="block text-xs text-slate-300 truncate">
                      {row.sku}
                      {row.color ? ` · ${row.color}` : ''}
                      {row.size ? ` · ${row.size}` : ''}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-lg font-black text-red-300 tabular-nums leading-none">{row.quantity - row.picked}</span>
                    <span className="block text-[10px] uppercase font-bold text-slate-400">faltan</span>
                  </span>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmFinish(false)}
                className="h-11 px-3 rounded-xl bg-slate-800 text-slate-100 text-sm font-bold"
              >
                Seguir escaneando
              </button>
              <button
                type="button"
                disabled={finishing}
                onClick={() => { void finish(); }}
                className="flex-1 h-11 rounded-xl bg-sky-600 text-white text-sm font-black disabled:opacity-40"
              >
                {finishing ? 'Guardando…' : 'Pasar igual'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmReset && (
        <div className="fixed inset-0 z-[80] bg-black/70 flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="reset-assembly-title">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5">
            <h3 id="reset-assembly-title" className="text-lg font-black text-white">Vaciar el armado</h3>
            <p className="text-sm text-slate-300 mt-2">
              Las <strong className="text-white">{totalPicked}</strong> unidades escaneadas vuelven a 0 y empezás de cero. El pedido sigue en el armador.
            </p>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="h-11 px-3 rounded-xl bg-slate-800 text-slate-100 text-sm font-bold"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={resetting}
                onClick={() => { void resetAll(); }}
                className="flex-1 h-11 rounded-xl bg-red-600 text-white text-sm font-black disabled:opacity-40"
              >
                {resetting ? 'Vaciando…' : 'Vaciar todo'}
              </button>
            </div>
          </div>
        </div>
      )}

      {scanAlert && (
        <div
          className="fixed inset-0 z-[90] bg-red-700/95 flex items-center justify-center p-6"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="scan-alert-title"
          aria-describedby="scan-alert-message"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            dismissAlert();
          }}
        >
          <div className="max-w-lg w-full text-center text-white">
            <AlertTriangle size={64} className="mx-auto" aria-hidden />
            <h3 id="scan-alert-title" className="mt-3 text-3xl sm:text-4xl font-black tracking-tight">
              {ALERT_TITLE[scanAlert.kind]}
            </h3>
            <p id="scan-alert-message" className="mt-3 text-lg sm:text-xl font-bold leading-snug">
              {scanAlert.message}
            </p>
            {scanAlert.remote && <p className="mt-2 text-sm text-red-100">Leído desde el otro dispositivo.</p>}
            <p className="mt-2 text-sm text-red-100">No se sumó nada al pedido.</p>
            {scanAlert.kind === 'unknown_code' && scanAlert.code && !scanAlert.remote && (
              <p className="mt-2 text-sm text-red-100">En un momento vas a poder elegir a qué artículo corresponde.</p>
            )}
            {scanAlert.kind === 'not_in_order' && scanAlert.code && !scanAlert.remote && (
              <p className="mt-2 text-sm text-red-100">En un momento vas a poder agregarlo al pedido si va.</p>
            )}
            <button
              type="button"
              onClick={dismissAlert}
              className="mt-6 h-14 w-full max-w-xs rounded-2xl bg-white text-red-700 text-lg font-black"
            >
              Entendido
            </button>
          </div>
        </div>
      )}

      {notInOrderCode && !scanAlert && (
        <div className="fixed inset-0 z-[85] bg-black/70 flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="add-to-order-title">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border-2 border-sky-600 p-5">
            <h3 id="add-to-order-title" className="text-lg font-black text-sky-200">¿Lo agregás al pedido?</h3>
            <p className="text-sm text-slate-300 mt-2">
              <strong className="text-white">{notInOrderLabel || 'Ese artículo'}</strong> no estaba en el pedido.
              Si va igual, se agrega 1 unidad con el precio de la lista del pedido y queda escaneada.
            </p>
            {addError && <p className="mt-2 text-sm text-red-300">{addError}</p>}
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={cancelAdd}
                className="h-11 px-3 rounded-xl bg-slate-800 text-slate-100 text-sm font-bold"
              >
                No, lo saco
              </button>
              <button
                type="button"
                disabled={adding || looking}
                onClick={() => { void confirmAdd(); }}
                className="flex-1 h-11 rounded-xl bg-sky-600 text-white text-sm font-black disabled:opacity-40"
              >
                {adding ? 'Agregando…' : 'Agregar 1 al pedido'}
              </button>
            </div>
          </div>
        </div>
      )}

      {unknownCode && !scanAlert && (
        <div className="fixed inset-0 z-[85] bg-black/70 flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="assign-ean-title">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border-2 border-amber-600 p-5 max-h-[85vh] flex flex-col">
            <h3 id="assign-ean-title" className="text-lg font-black text-amber-200">¿Qué artículo es?</h3>
            <p className="text-sm text-slate-300 mt-2">
              El EAN <span className="font-mono font-bold text-white">{unknownCode}</span> no está cargado en ningún artículo.
              Elegí a qué artículo corresponde: queda guardado y se vuelve a leer.
            </p>
            <div className="relative mt-3">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" size={16} aria-hidden />
              <input
                type="search"
                value={assignQuery}
                onChange={(e) => { setAssignQuery(e.target.value); setAssignError(''); }}
                placeholder="Buscar otro artículo (código, nombre, color, talle)"
                className="w-full bg-slate-950 border border-slate-700 rounded-xl py-2.5 pl-9 pr-3 text-sm text-white outline-none focus:border-amber-500"
              />
            </div>
            <ul className="mt-3 space-y-1.5 overflow-y-auto min-h-0">
              {catalogMatches.map((p) => {
                const selected = assignVariantId === String(p.id);
                return (
                  <li key={`cat-${p.id}`}>
                    <button
                      type="button"
                      onClick={() => { setAssignVariantId(String(p.id)); setAssignError(''); }}
                      className={`w-full text-left rounded-xl px-3 py-2 border flex items-center justify-between gap-3 ${
                        selected ? 'border-amber-500 bg-amber-900/30' : 'border-slate-700 bg-slate-950'
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-bold text-white truncate">{p.name}</span>
                        <span className="block text-xs text-slate-400 truncate">
                          {p.base_sku || p.sku}
                          {p.color ? ` · ${p.color}` : ''}
                          {p.size ? ` · ${p.size}` : ''}
                          {p.barcode ? ` · EAN ${p.barcode}` : ' · sin EAN'}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs font-bold text-slate-400">no está en el pedido</span>
                    </button>
                  </li>
                );
              })}
              {assignQuery.trim() && catalogMatches.length === 0 && (
                <li className="text-sm text-slate-400 px-1 py-2">No hay otros artículos con esa búsqueda.</li>
              )}
              {articles.length > 0 && (
                <li className="pt-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">En este pedido</li>
              )}
              {articles.filter((row) => row.variantId).map((row) => {
                const left = Math.max(0, row.quantity - row.picked);
                const selected = assignVariantId === row.variantId;
                return (
                  <li key={row.variantId}>
                    <button
                      type="button"
                      onClick={() => { setAssignVariantId(row.variantId); setAssignError(''); }}
                      className={`w-full text-left rounded-xl px-3 py-2 border flex items-center justify-between gap-3 ${
                        selected ? 'border-amber-500 bg-amber-900/30' : 'border-slate-700 bg-slate-950'
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-bold text-white truncate">{row.name}</span>
                        <span className="block text-xs text-slate-400 truncate">
                          {row.sku}
                          {row.color ? ` · ${row.color}` : ''}
                          {row.size ? ` · ${row.size}` : ''}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs font-bold text-slate-300">
                        {left === 0 ? 'listo' : `faltan ${left}`}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="mt-2 text-xs text-slate-400">Si ese artículo ya tenía otro EAN, este lo reemplaza.</p>
            {assignError && <p className="mt-2 text-sm text-red-300">{assignError}</p>}
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={cancelAssign}
                className="h-11 px-3 rounded-xl bg-slate-800 text-slate-100 text-sm font-bold"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={!assignVariantId || assigning || looking}
                onClick={() => { void confirmAssign(); }}
                className="flex-1 h-11 rounded-xl bg-amber-600 text-white text-sm font-black disabled:opacity-40"
              >
                {assigning ? 'Guardando…' : 'Asignar EAN'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default OrderAssembler;
