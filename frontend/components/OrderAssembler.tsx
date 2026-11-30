import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Loader2, Package, ScanLine, Search, Undo2 } from 'lucide-react';
import { Order, OrderItem, OrderStatus } from '../types';
import { api } from '../services/api';
import { formatOrderDate } from '../utils/formatDate';

type ScanResult = Awaited<ReturnType<typeof api.scanOrderAssembly>>;

type Props = {
  orders: Order[];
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
      });
    } else {
      current.quantity += qty;
      current.picked += picked;
      current.sellAsPack = current.sellAsPack || !!item.sellAsPack;
    }
  }
  return [...map.values()].sort((a, b) => {
    const aLeft = a.quantity - a.picked > 0 ? 0 : 1;
    const bLeft = b.quantity - b.picked > 0 ? 0 : 1;
    if (aLeft !== bLeft) return aLeft - bLeft;
    return `${a.name} ${a.color} ${a.size}`.localeCompare(`${b.name} ${b.color} ${b.size}`, 'es');
  });
}

const OrderAssembler: React.FC<Props> = ({ orders, initialOrderId, onOpenOrder, onPicked, onFinish, onRefresh }) => {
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
      const text = [order.customerBusinessName, order.notes, order.remitoNumber, order.id]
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
              if (isNew) {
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
    setItems((prev) => applyPickedLines(prev, result.lines));
    onPicked(selectedId, result.lines);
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
      setStatusOk(false);
      setStatus(error?.message || 'No pude leer ese código.');
      beep(false);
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
                        <p className="font-bold text-white truncate">{row.customerBusinessName || 'Cliente'}</p>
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
          <h2 className="text-lg font-black text-white truncate">{order.customerBusinessName || 'Pedido'}</h2>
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
          disabled={finishing || looking || totalPicked <= 0}
          onClick={() => (complete ? void finish() : setConfirmFinish(true))}
          className={`flex-1 h-12 rounded-xl font-black text-sm ${
            complete ? 'bg-emerald-600 text-white' : 'bg-sky-600 text-white'
          } disabled:opacity-40`}
        >
          {finishing ? 'Guardando…' : complete ? 'Terminar armado' : 'Pasar a control'}
        </button>
      </div>

      {confirmFinish && (
        <div className="fixed inset-0 z-[80] bg-black/70 flex items-end sm:items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="finish-assembly-title">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5">
            <h3 id="finish-assembly-title" className="text-lg font-black text-white">Pasar a control</h3>
            <p className="text-sm text-slate-300 mt-2">
              Quedan <strong className="text-white">{remaining}</strong> sin escanear. El control y el stock van a tomar solo las {totalPicked} unidades leídas.
            </p>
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
    </div>
  );
};

export default OrderAssembler;
