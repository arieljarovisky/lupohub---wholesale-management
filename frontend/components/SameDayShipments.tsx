import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Loader2, Package, Printer, RefreshCw } from 'lucide-react';
import { api, type SameDayItem, type SameDayResponse } from '../services/api';
import { getRemitente } from '../services/apiIntegration';
import { MercadoLibreLogo, TiendaNubeLogo } from './ChannelLogos';
import { formatDateAr } from '../utils/formatDate';
import { buildTiendaNubeExpressLabelsBulkHtml } from '../utils/tiendaNubeExpressLabelHtml';
import { buildUrbanCitySaleBody } from '../utils/urbanCitySale';

type Filter = 'all' | 'unprinted' | 'printed';

const MAX_TN_LABELS = 60; // tope por PDF del servidor

const LABEL_BADGE: Record<SameDayItem['labelState'], { text: string; cls: string }> = {
  printed: { text: 'Impresa', cls: 'text-green-300 bg-green-500/10 border-green-500/30' },
  unprinted: { text: 'Sin imprimir', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  unconfirmed: { text: 'Sin confirmar', cls: 'text-amber-300 bg-amber-500/10 border-amber-500/30' },
  not_ready: { text: 'Etiqueta aún no disponible', cls: 'text-slate-300 bg-slate-700/40 border-slate-600/40' },
};

/** Mercado Libre puede tardar en informar una impresión recién hecha: por un rato vale la nuestra. */
const ML_PRINT_GRACE_MS = 10 * 60 * 1000;
const withRecentMlPrints = (d: SameDayResponse, recent: Map<string, number>): SameDayResponse => ({
  ...d,
  mercadoLibre: {
    ...d.mercadoLibre,
    items: d.mercadoLibre.items.map((i) =>
      Date.now() - (recent.get(i.id) || 0) < ML_PRINT_GRACE_MS ? { ...i, labelState: 'printed' as const, labelDetail: null } : i
    ),
  },
});

const isPrinted = (i: SameDayItem) => i.labelState === 'printed';
const count = (items: SameDayItem[], state: SameDayItem['labelState']) => items.filter((i) => i.labelState === state).length;
const dateTime = (v: string) => formatDateAr(v, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

const SameDayShipments: React.FC = () => {
  const [data, setData] = useState<SameDayResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  /** Qué se está imprimiendo: 'ML', 'TN' o el id de una fila. */
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const seq = useRef(0);
  const recentMlPrints = useRef(new Map<string, number>());

  const load = useCallback(async () => {
    const current = ++seq.current;
    setLoading(true);
    try {
      const res = await api.getSameDayShipments();
      if (current !== seq.current) return;
      setData(withRecentMlPrints(res, recentMlPrints.current));
      setUpdatedAt(new Date());
      setError('');
    } catch (e: any) {
      if (current === seq.current) setError(e?.message || 'No se pudieron cargar los envíos.');
    } finally {
      if (current === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const ml = data?.mercadoLibre;
  const tn = data?.tiendaNube;
  const items = [...(ml?.items || []), ...(tn?.items || [])].sort(
    (a, b) => Number(b.late) - Number(a.late) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
  const visible = items.filter((i) => filter === 'all' || (filter === 'printed' ? isPrinted(i) : !isPrinted(i)));
  const incomplete = !!data && (!ml?.ok || !tn?.ok || !!ml?.warning || !!tn?.warning);

  const openPrintTab = (): Window | null => {
    const win = window.open('', '_blank');
    if (win) win.document.write('<p style="font-family:sans-serif;padding:20px">Generando etiquetas…</p>');
    else window.alert('El navegador bloqueó la ventana de etiquetas. Permití popups para este sitio e intentá de nuevo.');
    return win;
  };

  const printMl = async (list: SameDayItem[], win: Window) => {
    const blob = await api.getMercadoLibreLabelsPdf(list.map((i) => i.id));
    win.location.href = URL.createObjectURL(blob);
    list.forEach((i) => recentMlPrints.current.set(i.id, Date.now()));
    setData((d) => d && withRecentMlPrints(d, recentMlPrints.current));
  };

  const printTn = async (list: SameDayItem[], win: Window) => {
    const errors: string[] = [];
    if (!data?.urbanCityConfigured) {
      // Sin UrbanCity: etiqueta propia de LupoHub, igual que en la pantalla de ventas.
      const labels: Array<{ item: SameDayItem; code: string }> = [];
      for (const item of list) {
        try {
          labels.push({ item, code: (await api.assignTiendaNubeExpressTracking(item.id, item.number)).trackingCode });
        } catch (e: any) {
          errors.push(`#${item.number}: ${e?.message || 'error'}`);
        }
      }
      if (!labels.length) throw new Error(errors.join('\n'));
      win.document.open();
      win.document.write(buildTiendaNubeExpressLabelsBulkHtml(labels.map((l) => ({ order: l.item.order, trackingCode: l.code })), getRemitente()));
      win.document.close();
      for (const l of labels) await api.setTiendaNubeLabelPrinted(l.item.id, true);
    } else {
      const codes: string[] = [];
      let created = 0;
      for (const [index, item] of list.entries()) {
        setProgress(`${index + 1}/${list.length}`);
        try {
          if (item.trackingCode) { codes.push(item.trackingCode); continue; }
          // UrbanCity permite 20 pedidos por minuto: espaciamos las altas nuevas.
          if (created > 0) await new Promise((r) => setTimeout(r, 3200));
          created += 1;
          const body = buildUrbanCitySaleBody(item.order);
          try {
            codes.push((await api.ensureUrbanCitySale(item.id, body)).trackingCode);
          } catch (e: any) {
            const msg = String(e?.message || '');
            if (list.length > 1 || !/localidad/i.test(msg)) throw e;
            const loc = window.prompt(msg + '\n\nEscribí la localidad tal como figura en la cobertura de UrbanCity (ej: CABA, BOULOGNE):', '');
            if (!loc) throw new Error('Cancelado');
            codes.push((await api.ensureUrbanCitySale(item.id, { ...body, recipientCity: loc })).trackingCode);
          }
        } catch (e: any) {
          errors.push(`#${item.number}: ${e?.message || 'error'}`);
        }
      }
      if (!codes.length) throw new Error(errors.join('\n'));
      // El servidor registra como impresas solo las etiquetas que entraron en el PDF.
      win.location.href = URL.createObjectURL(await api.getUrbanCityLabelsPdf(codes));
    }
    if (errors.length) window.alert(`No se pudieron generar ${errors.length} etiqueta(s):\n${errors.join('\n')}`);
  };

  const print = async (channel: 'ML' | 'TN', list: SameDayItem[], key: string) => {
    if (!list.length || busy) return;
    const win = openPrintTab();
    if (!win) return;
    setBusy(key);
    try {
      if (channel === 'ML') await printMl(list, win);
      else await printTn(list, win);
    } catch (e: any) {
      win.close();
      window.alert(e?.message || 'No se pudieron generar las etiquetas.');
    } finally {
      if (channel === 'TN') await load();
      setBusy(null);
      setProgress('');
    }
  };

  const mark = async (item: SameDayItem, printed: boolean) => {
    setBusy(item.id);
    try {
      await api.setTiendaNubeLabelPrinted(item.id, printed);
      await load();
    } catch (e: any) {
      window.alert(e?.message || 'No se pudo guardar.');
    } finally {
      setBusy(null);
    }
  };

  const channelCard = (channel: 'ML' | 'TN', title: string, result?: SameDayResponse['mercadoLibre']) => {
    const list = result?.items || [];
    const pending = list.filter((i) => i.labelState === 'unprinted').slice(0, channel === 'TN' ? MAX_TN_LABELS : 200);
    const extra = [
      count(list, 'unconfirmed') ? `${count(list, 'unconfirmed')} sin confirmar` : '',
      count(list, 'not_ready') ? `${count(list, 'not_ready')} sin etiqueta disponible` : '',
    ].filter(Boolean).join(' · ');
    return (
      <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50 flex flex-wrap items-center gap-4">
        {channel === 'ML' ? <MercadoLibreLogo size={40} /> : <TiendaNubeLogo size={40} />}
        <div className="flex-1 min-w-[160px]">
          <p className="text-sm font-bold text-slate-300">{title}</p>
          {result && !result.ok ? (
            <p className="text-sm text-red-300">{result.error}</p>
          ) : (
            <>
              <p className="text-2xl font-black text-white">{result ? list.length : '—'}</p>
              {result && <p className="text-xs text-slate-400">{count(list, 'unprinted')} sin imprimir · {count(list, 'printed')} impresas{extra ? ` · ${extra}` : ''}</p>}
              {result?.warning && <p className="text-xs text-amber-300 mt-1">{result.warning}</p>}
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => void print(channel, pending, channel)}
          disabled={!pending.length || !!busy || loading}
          className="bg-cyan-600 hover:bg-cyan-500 text-white px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-40 flex items-center gap-2"
        >
          {busy === channel ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
          {busy === channel ? `Generando ${progress}` : `Imprimir faltantes (${pending.length})`}
        </button>
      </div>
    );
  };

  const tile = (label: string, value: number, color: string) => (
    <div className="bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
      <p className={`text-3xl font-black ${color}`}>{data ? value : '—'}</p>
      <p className="text-xs text-slate-400">{label}</p>
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-white">Envíos del día</h2>
          <p className="text-slate-400 text-sm">
            Flex y Express pagados que todavía no salieron
            {updatedAt && ` · actualizado ${formatDateAr(updatedAt.toISOString(), { hour: '2-digit', minute: '2-digit' })}`}
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading || !!busy} className="bg-slate-800 border border-slate-700 text-slate-200 px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-50 flex items-center gap-2">
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} /> Actualizar
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
          <AlertTriangle size={18} className="shrink-0" /> {error}{data ? ' Se muestran los datos anteriores.' : ''}
        </div>
      )}
      {incomplete && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <AlertTriangle size={18} className="shrink-0" /> El total está incompleto: revisá el aviso de cada canal.
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {tile('Total para enviar', items.length, 'text-white')}
        {tile('Sin imprimir', count(items, 'unprinted'), 'text-red-300')}
        {tile('Impresas', count(items, 'printed'), 'text-green-400')}
        {tile('Atrasadas (vendidas antes de hoy)', items.filter((i) => i.late).length, 'text-amber-300')}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {channelCard('ML', 'Mercado Libre Flex', ml)}
        {channelCard('TN', 'Tienda Nube Express', tn)}
      </div>

      <div className="flex flex-wrap gap-2">
        {([['all', 'Todos'], ['unprinted', 'Falta imprimir o confirmar'], ['printed', 'Impresas']] as Array<[Filter, string]>).map(([value, label]) => (
          <button key={value} type="button" onClick={() => setFilter(value)} className={`px-4 py-2 rounded-xl text-sm font-bold border ${filter === value ? 'bg-cyan-600 border-cyan-500 text-white' : 'bg-slate-800/60 border-slate-700 text-slate-300 hover:text-white'}`}>
            {label}
          </button>
        ))}
      </div>

      {!data && loading ? (
        <div className="flex flex-col items-center py-16 text-slate-400">
          <Loader2 className="animate-spin text-cyan-500 mb-4" size={40} />
          Consultando Mercado Libre y Tienda Nube…
        </div>
      ) : data && visible.length === 0 ? (
        <div className="bg-slate-800/30 rounded-2xl p-12 text-center border border-slate-700/30 text-slate-400">
          <Package className="mx-auto text-slate-600 mb-3" size={44} />
          {incomplete ? 'No hay envíos para mostrar con los datos que se pudieron consultar.' : 'No hay envíos para mostrar.'}
        </div>
      ) : (
        <div className="space-y-2">
          {visible.map((item) => {
            const badge = LABEL_BADGE[item.labelState];
            return (
              <div key={`${item.channel}-${item.id}`} className="bg-slate-800/40 rounded-xl px-4 py-3 border border-slate-700/40 flex flex-wrap items-center gap-x-4 gap-y-2">
                {item.channel === 'ML' ? <MercadoLibreLogo size={24} /> : <TiendaNubeLogo size={24} />}
                <div className="flex-1 min-w-[180px]">
                  <p className="text-white font-bold">#{item.number} <span className="font-normal text-slate-300">{item.customer}</span></p>
                  <p className="text-xs text-slate-400">
                    {dateTime(item.createdAt)} · {item.units} {item.units === 1 ? 'unidad' : 'unidades'}
                    {item.late && <span className="ml-2 font-bold text-amber-300">Atrasada</span>}
                  </p>
                </div>
                <div className="text-right">
                  <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-bold ${badge.cls}`}>
                    {isPrinted(item) && <CheckCircle size={12} />}{badge.text}
                  </span>
                  {(item.printedAt || item.labelDetail) && <p className="text-[11px] text-slate-500 mt-0.5">{item.printedAt ? dateTime(item.printedAt) : item.labelDetail}</p>}
                </div>
                <div className="flex items-center gap-2">
                  {item.channel === 'TN' && (
                    <button type="button" disabled={!!busy} onClick={() => void mark(item, !isPrinted(item))} className="px-3 py-2 rounded-lg text-xs font-bold border border-slate-700 bg-slate-800 text-slate-300 hover:text-white disabled:opacity-40">
                      {isPrinted(item) ? 'Marcar sin imprimir' : 'Marcar impresa'}
                    </button>
                  )}
                  {item.labelState !== 'not_ready' && (
                    <button type="button" disabled={!!busy} onClick={() => void print(item.channel, [item], item.id)} className="px-3 py-2 rounded-lg text-xs font-bold border border-cyan-600/40 bg-cyan-700/30 text-cyan-100 disabled:opacity-40 flex items-center gap-1.5">
                      {busy === item.id ? <Loader2 size={14} className="animate-spin" /> : <Printer size={14} />}
                      {isPrinted(item) ? 'Reimprimir' : 'Imprimir'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {data && (
        <p className="text-xs text-slate-500">
          Incluye ventas de los últimos {data.mlDays} días en Mercado Libre y {data.tnDays} en Tienda Nube. En Tienda Nube, "impresa" significa que la etiqueta se abrió desde LupoHub o se marcó a mano.
        </p>
      )}
    </div>
  );
};

export default SameDayShipments;
