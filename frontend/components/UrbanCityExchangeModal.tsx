import React, { useEffect, useMemo, useState } from 'react';
import { X, Loader2, Truck, RefreshCw, Download, ExternalLink, AlertTriangle, Repeat } from 'lucide-react';
import { api } from '../services/api';
import { formatDateTimeAr, todayYmdArgentina } from '../utils/formatDate';

type Addr = {
  address?: string; number?: string; floor?: string; apartment?: string;
  locality?: string; city?: string; province?: string; zipcode?: string; betweenStreets?: string;
} | null;

export interface UrbanCityExchangeOrder {
  id: number;
  number: number;
  shippingMethod?: string;
  customer: { name: string; email: string; phone: string };
  products: { name: string; quantity: number }[];
  shippingAddress: Addr;
}

const norm = (s: string) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();

function guessCity(a: Addr, localities: string[]): string {
  if (!a || !localities.length) return '';
  const map = new Map(localities.map((l) => [norm(l), l]));
  for (const c of [a.locality, a.city, a.province]) {
    const k = norm(c || '');
    if (!k) continue;
    if (/CAPITAL FEDERAL|CIUDAD AUTONOMA|^CABA$/.test(k) && map.has('CABA')) return map.get('CABA')!;
    if (map.has(k)) return map.get(k)!;
  }
  return '';
}

const field = 'w-full px-3 py-2 rounded-xl bg-slate-900/60 border border-slate-700 text-white text-sm focus:outline-none focus:border-cyan-500';
const label = 'block text-xs font-bold text-slate-400 mb-1';

const UrbanCityExchangeModal: React.FC<{ order: UrbanCityExchangeOrder; isExpress: boolean; onClose: () => void; onCreated?: () => void }> = ({ order, isExpress, onClose, onCreated }) => {
  const a = order.shippingAddress;
  const [configured, setConfigured] = useState(true);
  const [list, setList] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [localities, setLocalities] = useState<string[]>([]);
  const [locErr, setLocErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const [detail, setDetail] = useState<Record<string, any>>({});
  const [form, setForm] = useState({
    recipientName: order.customer?.name || '',
    recipientPhone: (order.customer?.phone || '').replace(/\D/g, '').replace(/^54(9)?/, ''),
    recipientAddress: a ? [[a.address, a.number].filter(Boolean).join(' '), [a.floor, a.apartment].filter(Boolean).join(' ')].filter(Boolean).join(' ') : '',
    recipientCity: '',
    recipientReference: a ? [a.betweenStreets ? 'Entre ' + a.betweenStreets : '', a.locality, a.zipcode ? 'CP ' + a.zipcode : ''].filter(Boolean).join(' · ') : '',
    notes: '',
    amountToCharge: '',
    shipDate: todayYmdArgentina(),
  });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const load = async () => {
    setLoading(true);
    try {
      const r = await api.listUrbanCityExchanges(order.id);
      setConfigured(r.configured);
      setList(r.exchanges || []);
    } catch (e: any) {
      setErr(e?.message || 'No se pudieron leer los cambios');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    api.getUrbanCityLocalities()
      .then((r) => {
        setLocalities(r.localities || []);
        const g = guessCity(a, r.localities || []);
        if (g) setForm((f) => ({ ...f, recipientCity: f.recipientCity || g }));
      })
      .catch((e) => setLocErr(e?.message || 'No se pudo traer la cobertura'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id]);

  const origAddr = useMemo(() => a ? [[a.address, a.number].filter(Boolean).join(' '), a.floor, a.apartment, a.locality, a.city, a.province].filter(Boolean).join(', ') : '', [a]);

  const create = async () => {
    setErr('');
    if (!isExpress && !window.confirm('Esta venta no figura con envío Express/Turbo. Los cambios del interior van por Andreani o Correo Argentino. ¿Crear igual el envío por moto con UrbanCity?')) return;
    setSaving(true);
    try {
      const r = await api.createUrbanCityExchange(order.id, { ...form, orderNumber: String(order.number) });
      await load();
      onCreated?.();
      if (r.trackingCode) window.alert(`Envío de cambio creado: ${r.trackingCode}`);
    } catch (e: any) {
      setErr(e?.message || 'No se pudo crear el envío');
    } finally {
      setSaving(false);
    }
  };

  const refresh = async (code: string) => {
    setBusyCode(code);
    try {
      const r = await api.getUrbanCityShipment(code);
      setDetail((d) => ({ ...d, [code]: r.shipment }));
      setList((l) => l.map((x) => x.tracking_code === code ? { ...x, status: r.shipment?.status, statusLabel: r.shipment?.statusLabel } : x));
    } catch (e: any) {
      window.alert(e?.message || 'No se pudo consultar');
    } finally {
      setBusyCode(null);
    }
  };

  const pdf = async (code: string) => {
    setBusyCode(code);
    try {
      const blob = await api.getUrbanCityShipmentPdf(code);
      window.open(URL.createObjectURL(blob), '_blank');
    } catch (e: any) {
      window.alert(e?.message || 'No se pudo bajar la etiqueta');
    } finally {
      setBusyCode(null);
    }
  };

  const cancel = async (code: string) => {
    if (!window.confirm(`¿Cancelar el envío ${code} en UrbanCity? Solo se puede si todavía no salió.`)) return;
    setBusyCode(code);
    try {
      await api.cancelUrbanCityShipment(code);
      await load();
    } catch (e: any) {
      window.alert(e?.message || 'No se pudo cancelar');
    } finally {
      setBusyCode(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[240] flex items-center justify-center p-4" onClick={(e) => e.stopPropagation()}>
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} aria-hidden />
      <div className="relative w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-slate-800 border border-slate-700 shadow-2xl p-5">
        <div className="flex items-center justify-between gap-3 mb-4">
          <h3 className="text-white font-black text-lg flex items-center gap-2"><Repeat size={18} className="text-cyan-400" />Cambio por moto · Pedido #{order.number}</h3>
          <button onClick={onClose} className="p-2 rounded-lg hover:bg-slate-700 text-slate-300"><X size={18} /></button>
        </div>

        {!configured && (
          <div className="mb-4 rounded-xl border border-amber-600/30 bg-amber-900/20 px-4 py-3 text-sm text-amber-100 flex gap-2">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            UrbanCity no está conectado: falta la variable URBANCITY_API_KEY en el servidor de Lupo Hub.
          </div>
        )}
        {!isExpress && (
          <div className="mb-4 rounded-xl border border-amber-600/30 bg-amber-900/20 px-4 py-3 text-sm text-amber-100">
            Esta venta no tiene envío Express/Turbo{order.shippingMethod ? ` (${order.shippingMethod})` : ''}. Los cambios del interior se hacen por Andreani o Correo Argentino.
          </div>
        )}

        <div className="mb-5">
          <p className="text-xs font-bold text-cyan-400 mb-2">CAMBIOS DE ESTA VENTA</p>
          {loading ? <Loader2 size={16} className="animate-spin text-slate-400" /> : !list.length ? (
            <p className="text-sm text-slate-400">Todavía no hay envíos de cambio para esta venta.</p>
          ) : (
            <div className="space-y-2">
              {list.map((x) => {
                const d = detail[x.tracking_code];
                return (
                  <div key={x.id} className="rounded-xl bg-slate-900/40 border border-slate-700/50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-sm text-white font-bold">{x.tracking_code || 'Sin código'} <span className="ml-2 text-xs px-2 py-0.5 rounded-full bg-cyan-900/40 text-cyan-200">{x.statusLabel || x.status}</span></div>
                      <div className="flex flex-wrap gap-2">
                        {x.tracking_url && <a href={x.tracking_url} target="_blank" rel="noreferrer" className="px-2.5 py-1 rounded-lg bg-slate-700/60 text-slate-100 text-xs font-bold flex items-center gap-1"><ExternalLink size={12} />Seguimiento</a>}
                        {x.tracking_code && <button onClick={() => void refresh(x.tracking_code)} disabled={busyCode === x.tracking_code} className="px-2.5 py-1 rounded-lg bg-slate-700/60 text-slate-100 text-xs font-bold flex items-center gap-1 disabled:opacity-50"><RefreshCw size={12} />Estado</button>}
                        {x.tracking_code && <button onClick={() => void pdf(x.tracking_code)} disabled={busyCode === x.tracking_code} className="px-2.5 py-1 rounded-lg bg-fuchsia-700/40 text-fuchsia-100 text-xs font-bold flex items-center gap-1 disabled:opacity-50"><Download size={12} />Etiqueta</button>}
                        {x.tracking_code && x.status === 'pending' && <button onClick={() => void cancel(x.tracking_code)} disabled={busyCode === x.tracking_code} className="px-2.5 py-1 rounded-lg bg-rose-800/40 text-rose-100 text-xs font-bold disabled:opacity-50">Cancelar</button>}
                      </div>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{[x.recipient_name, x.recipient_address, x.recipient_city].filter(Boolean).join(' · ')}{x.amount_to_charge ? ` · Cobra $${Number(x.amount_to_charge).toLocaleString('es-AR')}` : ''} · {formatDateTimeAr(x.created_at)}</p>
                    {x.notes && <p className="text-xs text-slate-300 mt-1">{x.notes}</p>}
                    {d?.events?.length ? (
                      <ul className="mt-2 text-xs text-slate-300 space-y-0.5">
                        {d.events.map((ev: any, i: number) => <li key={i}>{formatDateTimeAr(ev.created_at || ev.date)} · {ev.statusLabel}{ev.notes ? ` — ${ev.notes}` : ''}</li>)}
                      </ul>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <p className="text-xs font-bold text-cyan-400 mb-2 flex items-center gap-1"><Truck size={13} />NUEVO ENVÍO DE CAMBIO (retira y entrega)</p>
        {origAddr && <p className="text-xs text-slate-400 mb-3">Dirección del pedido: {origAddr}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div><label className={label}>Nombre</label><input className={field} value={form.recipientName} onChange={set('recipientName')} /></div>
          <div><label className={label}>Teléfono (con código de área)</label><input className={field} inputMode="numeric" value={form.recipientPhone} onChange={set('recipientPhone')} /></div>
          <div className="sm:col-span-2"><label className={label}>Dirección (calle, número, piso/depto)</label><input className={field} value={form.recipientAddress} onChange={set('recipientAddress')} /></div>
          <div>
            <label className={label}>Localidad (cobertura UrbanCity)</label>
            {localities.length ? (
              <select className={field} value={form.recipientCity} onChange={set('recipientCity')}>
                <option value="">Elegí…</option>
                {localities.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            ) : (
              <input className={field} value={form.recipientCity} onChange={set('recipientCity')} placeholder={locErr || 'Ej: CABA'} />
            )}
          </div>
          <div><label className={label}>Fecha de envío</label><input type="date" className={field} value={form.shipDate} onChange={set('shipDate')} /></div>
          <div className="sm:col-span-2"><label className={label}>Referencia (entre calles, etc.)</label><input className={field} value={form.recipientReference} onChange={set('recipientReference')} /></div>
          <div className="sm:col-span-2"><label className={label}>Qué se cambia (va en las notas para el repartidor)</label><textarea className={field} rows={2} value={form.notes} onChange={set('notes')} placeholder="Ej: devuelve Body negro M, se lleva talle L" /></div>
          <div><label className={label}>Diferencia a cobrar (opcional)</label><input className={field} inputMode="numeric" value={form.amountToCharge} onChange={set('amountToCharge')} placeholder="$ 0" /></div>
        </div>
        {err && <p className="mt-3 text-sm text-rose-300">{err}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-xl bg-slate-700 text-slate-100 text-sm font-bold">Cerrar</button>
          <button onClick={() => void create()} disabled={saving || !configured} className="px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-black disabled:opacity-50 flex items-center gap-2">
            {saving && <Loader2 size={14} className="animate-spin" />}Crear envío de cambio
          </button>
        </div>
      </div>
    </div>
  );
};

export default UrbanCityExchangeModal;
