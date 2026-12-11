import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Minus, Plus, ShoppingBag, Trash2, CheckCircle2 } from 'lucide-react';
import { api, ShowroomCart, ShowroomPayment } from '../services/api';

const POLL_MS = 1500;

function formatMoney(value: number): string {
  const whole = Math.abs(value - Math.round(value)) < 0.001;
  return value.toLocaleString('es-AR', {
    style: 'currency',
    currency: 'ARS',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  });
}

export type ShowroomCartState = {
  cart: ShowroomCart | null;
  error: string;
  busy: boolean;
  /** Pone un carrito que devolvió el servidor (después de escanear, cambiar cantidad, etc.). */
  apply: (cart: ShowroomCart) => void;
  setQuantity: (lineId: string, quantity: number) => Promise<void>;
  setPayment: (payment: ShowroomPayment) => Promise<void>;
  close: () => Promise<{ orderId: string; total: number } | null>;
  discard: () => Promise<void>;
};

/**
 * Pedido del showroom compartido entre el celular y la PC.
 * Consulta cada 1,5 s (solo con la pestaña visible); el servidor responde corto si no cambió nada.
 */
export function useShowroomCart(): ShowroomCartState {
  const [cart, setCart] = useState<ShowroomCart | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const versionRef = useRef<number | null>(null);

  const apply = useCallback((next: ShowroomCart) => {
    // Nunca volver a una versión vieja (una respuesta lenta puede llegar después de otra más nueva).
    if (versionRef.current != null && next.version < versionRef.current) return;
    versionRef.current = next.version;
    setCart(next);
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible') {
        try {
          const res = await api.getShowroomCart(versionRef.current ?? undefined);
          if (!stopped && !('unchanged' in res)) apply(res);
          if (!stopped) setError('');
        } catch (e: any) {
          if (!stopped) setError(e?.message || 'Sin conexión con el pedido del showroom');
        }
      }
      if (!stopped) timer = window.setTimeout(tick, POLL_MS);
    };
    tick();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        window.clearTimeout(timer);
        tick();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [apply]);

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError('');
      try {
        return await fn();
      } catch (e: any) {
        setError(e?.message || 'No se pudo actualizar el pedido');
        return null;
      } finally {
        setBusy(false);
      }
    },
    []
  );

  const setQuantity = useCallback(
    async (lineId: string, quantity: number) => {
      const next = await run(() => api.setShowroomCartQuantity(lineId, quantity));
      if (next) apply(next);
    },
    [apply, run]
  );

  const setPayment = useCallback(
    async (payment: ShowroomPayment) => {
      const next = await run(() => api.setShowroomCartPayment(payment));
      if (next) apply(next);
    },
    [apply, run]
  );

  const close = useCallback(async () => {
    const res = await run(() => api.closeShowroomCart());
    if (!res) return null;
    apply(res.cart);
    return { orderId: res.orderId, total: res.total };
  }, [apply, run]);

  const discard = useCallback(async () => {
    const next = await run(() => api.discardShowroomCart());
    if (next) apply(next);
  }, [apply, run]);

  return { cart, error, busy, apply, setQuantity, setPayment, close, discard };
}

type PanelProps = {
  state: ShowroomCartState;
  /** Versión compacta para dentro de la ventana de escaneo del celular. */
  compact?: boolean;
};

const ShowroomCartPanel: React.FC<PanelProps> = ({ state, compact = false }) => {
  const { cart, error, busy } = state;
  const [closed, setClosed] = useState<{ orderId: string; total: number } | null>(null);
  const lines = cart?.lines || [];
  const payment = cart?.payment || 'transfer';

  useEffect(() => {
    if (lines.length) setClosed(null);
  }, [lines.length]);

  const onClose = async () => {
    if (!cart || !lines.length) return;
    const ok = window.confirm(
      `¿Cerrar la venta por ${formatMoney(cart.total)} (${payment === 'card' ? 'tarjeta 1 pago' : 'transferencia'})?\n\nQueda pagada, descuenta el stock y se factura desde Pedidos.`
    );
    if (!ok) return;
    const res = await state.close();
    if (res) setClosed(res);
  };

  const onDiscard = async () => {
    if (!lines.length) return;
    if (!window.confirm('¿Vaciar el pedido del showroom? Se borran todos los artículos escaneados.')) return;
    await state.discard();
  };

  return (
    <section
      aria-label="Pedido del showroom"
      className={`rounded-2xl border border-slate-700 bg-slate-900/80 ${compact ? 'p-3' : 'p-4'} space-y-3`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-bold text-white flex items-center gap-2">
          <ShoppingBag size={18} className="text-emerald-400" aria-hidden />
          Pedido del showroom
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400">
            <span className={`w-2 h-2 rounded-full ${error ? 'bg-amber-400' : 'bg-emerald-400 animate-pulse'}`} aria-hidden />
            {error ? 'sin conexión' : 'en vivo'}
          </span>
        </h3>
        <div role="radiogroup" aria-label="Medio de pago" className="inline-flex rounded-xl bg-slate-800 p-1 border border-slate-700">
          {(['transfer', 'card'] as ShowroomPayment[]).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={payment === p}
              disabled={busy}
              onClick={() => payment !== p && state.setPayment(p)}
              className={`min-h-9 px-3 rounded-lg text-xs font-semibold transition ${
                payment === p
                  ? p === 'card'
                    ? 'bg-sky-600 text-white'
                    : 'bg-emerald-600 text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {p === 'card' ? 'Tarjeta 1 pago' : 'Transferencia'}
            </button>
          ))}
        </div>
      </div>

      {error && <p className="text-sm text-amber-300" role="alert">{error}</p>}

      {closed && !lines.length && (
        <p className="flex items-start gap-2 rounded-xl border border-emerald-800/60 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-200">
          <CheckCircle2 size={18} className="shrink-0 mt-0.5" aria-hidden />
          Venta cerrada por {formatMoney(closed.total)}. Quedó pagada en Pedidos, lista para facturar.
        </p>
      )}

      {!lines.length ? (
        <p className="text-sm text-slate-400">
          {cart ? 'Vacío. Escaneá un artículo para empezar el pedido.' : 'Cargando…'}
        </p>
      ) : (
        <ul className={`divide-y divide-slate-800 ${compact ? 'max-h-60 overflow-y-auto' : ''}`}>
          {lines.map((line) => {
            const overStock = line.quantity > line.stock;
            return (
              <li key={line.id} className="py-2 flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-white truncate">{line.name}</p>
                  <p className="text-xs text-slate-400 truncate">
                    <span className="font-mono">{line.articleCode}</span>
                    {line.label ? ` · ${line.label}` : ''} · {formatMoney(line.price)}
                    {overStock && <span className="text-amber-300"> · stock {line.stock}</span>}
                  </p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => state.setQuantity(line.id, line.quantity - 1)}
                    className="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center justify-center"
                    aria-label={line.quantity > 1 ? `Restar uno de ${line.name}` : `Quitar ${line.name}`}
                  >
                    {line.quantity > 1 ? <Minus size={16} /> : <Trash2 size={15} />}
                  </button>
                  <span className="w-8 text-center tabular-nums font-bold text-white">{line.quantity}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => state.setQuantity(line.id, line.quantity + 1)}
                    className="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center justify-center"
                    aria-label={`Sumar uno de ${line.name}`}
                  >
                    <Plus size={16} />
                  </button>
                </div>
                {!compact && (
                  <span className="w-28 text-right tabular-nums font-semibold text-slate-100 shrink-0">
                    {formatMoney(line.price * line.quantity)}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {lines.length > 0 && cart && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-800">
          <p className="text-slate-300 text-sm">
            {cart.units} {cart.units === 1 ? 'unidad' : 'unidades'} ·{' '}
            <span className={`text-xl font-black tabular-nums ${payment === 'card' ? 'text-sky-300' : 'text-emerald-300'}`}>
              {formatMoney(cart.total)}
            </span>
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onDiscard}
              className="min-h-11 px-3 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-semibold"
            >
              Vaciar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="min-h-11 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-60"
            >
              {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
              Cerrar venta
            </button>
          </div>
        </div>
      )}
    </section>
  );
};

export default ShowroomCartPanel;
