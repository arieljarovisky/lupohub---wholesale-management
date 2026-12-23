import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Loader2, Package, Printer, RefreshCw } from 'lucide-react';
import { api, type SameDayItem, type SameDayResponse } from '../services/api';
import { getRemitente } from '../services/apiIntegration';
import { MercadoLibreLogo, TiendaNubeLogo } from './ChannelLogos';
import { formatDateAr } from '../utils/formatDate';
import { buildTiendaNubeExpressLabelsBulkHtml } from '../utils/tiendaNubeExpressLabelHtml';
import { buildUrbanCitySaleBody } from '../utils/urbanCitySale';

type Filter = 'all' | 'unprinted' | 'printed' | 'left';
type Service = SameDayItem['service'];

const SERVICES: Array<{ id: Service; cls: string }> = [
  { id: 'Flex', cls: 'text-yellow-300 bg-yellow-500/10 border-yellow-500/30' },
  { id: 'Express', cls: 'text-cyan-300 bg-cyan-500/10 border-cyan-500/30' },
  { id: 'Turbo', cls: 'text-fuchsia-300 bg-fuchsia-500/10 border-fuchsia-500/30' },
  { id: 'Cambio', cls: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30' },
];
const serviceCls = (id: Service) => SERVICES.find((s) => s.id === id)?.cls || '';

const LABEL_BADGE: Record<SameDayItem['labelState'], { text: string; cls: string }> = {
  printed: { text: 'Impresa', cls: 'text-green-300 bg-green-500/10 border-green-500/30' },
  unprinted: { text: 'Sin imprimir', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
  unconfirmed: { text: 'Sin confirmar', cls: 'text-amber-300 bg-amber-500/10 border-amber-500/30' },
  not_ready: { text: 'Etiqueta aún no disponible', cls: 'text-slate-300 bg-slate-700/40 border-slate-600/40' },
};

const SHIP_BADGE: Record<Exclude<SameDayItem['shipState'], 'pending'>, { text: string; cls: string }> = {
  in_transit: { text: 'En camino', cls: 'text-blue-300 bg-blue-500/10 border-blue-500/30' },
  delivered: { text: 'Entregado', cls: 'text-green-300 bg-green-500/10 border-green-500/30' },
  failed: { text: 'No se pudo entregar', cls: 'text-red-300 bg-red-500/10 border-red-500/30' },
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

const hasLeft = (i: SameDayItem) => i.shipState !== 'pending';
const isPrinted = (i: SameDayItem) => i.labelState === 'printed';
const count = (items: SameDayItem[], state: SameDayItem['labelState']) => items.filter((i) => i.labelState === state).length;
const dateTime = (v: string) => formatDateAr(v, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

const SameDayShipments: React.FC = () => {
  const [data, setData] = useState<SameDayResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [service, setService] = useState<Service | 'all'>('all');
  /** Qué se está imprimiendo: 'all' o el id de una fila. */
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
  const allItems = [...(ml?.items || []), ...(tn?.items || [])].sort(
    (a, b) => Number(hasLeft(a)) - Number(hasLeft(b)) || Number(b.late) - Number(a.late) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
  // El tipo elegido manda sobre contadores, lista e impresión.
  const items = allItems.filter((i) => service === 'all' || i.service === service);
  const waiting = items.filter((i) => !hasLeft(i));
  const pending = waiting.filter((i) => i.labelState === 'unprinted');
  const toPrint = pending.slice(0, data?.maxLabels || 60);
  const visible = items.filter((i) => filter === 'all' || (filter === 'left' ? hasLeft(i) : !hasLeft(i) && isPrinted(i) === (filter === 'printed')));
  const incomplete = !!data && (!ml?.ok || !tn?.ok || !!ml?.warning || !!tn?.warning);

  const openPrintTab = (): Window | null => {
    const win = window.open('', '_blank');
    if (win) win.document.write('<p style="font-family:sans-serif;padding:20px">Generando etiquetas…</p>');
    else window.alert('El navegador bloqueó la ventana de etiquetas. Permití popups para este sitio e intentá de nuevo.');
    return win;
  };

  /** Sin UrbanCity: etiqueta propia de LupoHub, en su propia ventana (es una página, no un PDF). */
  const printOwnTnLabels = async (list: SameDayItem[], win: Window, errors: string[]) => {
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
  };

  /** Códigos de UrbanCity de las ventas de Tienda Nube; crea los envíos que falten. */
  const ensureTnCodes = async (list: SameDayItem[], interactive: boolean, errors: string[]): Promise<string[]> => {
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
          if (!interactive || !/localidad/i.test(msg)) throw e;
          const loc = window.prompt(msg + '\n\nEscribí la localidad tal como figura en la cobertura de UrbanCity (ej: CABA, BOULOGNE):', '');
          if (!loc) throw new Error('Cancelado');
          codes.push((await api.ensureUrbanCitySale(item.id, { ...body, recipientCity: loc })).trackingCode);
        }
      } catch (e: any) {
        errors.push(`#${item.number}: ${e?.message || 'error'}`);
      }
    }
    return codes;
  };

  const print = async (list: SameDayItem[], key: string) => {
    if (!list.length || busy) return;
    const win = openPrintTab();
    if (!win) return;
    setBusy(key);
    const errors: string[] = [];
    const mlList = list.filter((i) => i.channel === 'ML');
    const tnList = list.filter((i) => i.channel === 'TN');
    try {
      if (tnList.length && !data?.urbanCityConfigured) {
        if (mlList.length) errors.push('UrbanCity no está conectado: se abrieron solo las de Tienda Nube. Volvé a tocar Imprimir para las de Mercado Libre.');
        await printOwnTnLabels(tnList, win, errors);
      } else {
        const codes = await ensureTnCodes(tnList, list.length === 1, errors);
        if (!mlList.length && !codes.length) throw new Error(errors.join('\n'));
        setProgress('');
        const res = await api.printSameDayLabels({ shipmentIds: mlList.map((i) => i.id), codes });
        const bytes = Uint8Array.from(atob(res.pdfBase64), (c) => c.charCodeAt(0));
        win.location.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        res.printedShipmentIds.forEach((id) => recentMlPrints.current.set(id, Date.now()));
        errors.push(...res.errors);
      }
      if (errors.length) window.alert(`Revisá estos avisos:\n${errors.join('\n')}`);
    } catch (e: any) {
      win.close();
      window.alert(e?.message || 'No se pudieron generar las etiquetas.');
    } finally {
      await load();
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
          <p className="text-slate-400 text-sm">
            Flex, Express, Turbo y cambios de hoy, más lo atrasado que no salió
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
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <AlertTriangle size={18} className="shrink-0 mt-0.5" />
          <span>El total está incompleto. {[ml?.error, ml?.warning && `Mercado Libre: ${ml.warning}`, tn?.error, tn?.warning && `Tienda Nube: ${tn.warning}`].filter(Boolean).join(' ')}</span>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        {tile('Envíos del día', items.length, 'text-white')}
        {tile('Sin imprimir', pending.length, 'text-red-300')}
        {tile('Impresas, por salir', count(waiting, 'printed'), 'text-green-400')}
        {tile('Ya salieron', items.length - waiting.length, 'text-blue-300')}
        {tile('Atrasadas (de días anteriores)', items.filter((i) => i.late).length, 'text-amber-300')}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-800/50 rounded-2xl p-4 border border-slate-700/50">
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setService('all')} className={`px-4 py-2 rounded-xl text-sm font-bold border ${service === 'all' ? 'bg-cyan-600 border-cyan-500 text-white' : 'bg-slate-800/60 border-slate-700 text-slate-300 hover:text-white'}`}>
            Todos los envíos ({allItems.length})
          </button>
          {SERVICES.map(({ id }) => (
            <button key={id} type="button" onClick={() => setService(id)} className={`px-4 py-2 rounded-xl text-sm font-bold border flex items-center gap-2 ${service === id ? 'bg-cyan-600 border-cyan-500 text-white' : 'bg-slate-800/60 border-slate-700 text-slate-300 hover:text-white'}`}>
              {id === 'Flex' ? <MercadoLibreLogo size={18} /> : <TiendaNubeLogo size={18} />}
              {id} ({(id === 'Flex' ? ml : tn)?.ok ? allItems.filter((i) => i.service === id).length : '—'})
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void print(toPrint, 'all')}
          disabled={!toPrint.length || !!busy || loading}
          className="bg-cyan-600 hover:bg-cyan-500 text-white px-4 py-2.5 rounded-xl text-sm font-bold disabled:opacity-40 flex items-center gap-2"
        >
          {busy === 'all' ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
          {busy === 'all' ? `Generando ${progress}` : `Imprimir faltantes (${toPrint.length}${pending.length > toPrint.length ? ` de ${pending.length}` : ''})`}
        </button>
      </div>

      <div className="flex flex-wrap gap-2">
        {([['all', 'Todos'], ['unprinted', 'Falta imprimir o confirmar'], ['printed', 'Impresas, por salir'], ['left', 'Ya salieron']] as Array<[Filter, string]>).map(([value, label]) => (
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
            const badge = item.shipState === 'pending' ? LABEL_BADGE[item.labelState] : SHIP_BADGE[item.shipState];
            return (
              <div key={`${item.channel}-${item.id}`} className="bg-slate-800/40 rounded-xl px-4 py-3 border border-slate-700/40 flex flex-wrap items-center gap-x-4 gap-y-2">
                {item.channel === 'ML' ? <MercadoLibreLogo size={24} /> : <TiendaNubeLogo size={24} />}
                <div className="flex-1 min-w-[180px]">
                  <p className="text-white font-bold"><span className={`mr-2 inline-block px-2 py-0.5 rounded-md border text-[11px] ${serviceCls(item.service)}`}>{item.service}</span>#{item.number} <span className="font-normal text-slate-300">{item.customer}</span></p>
                  <p className="text-xs text-slate-400">
                    {dateTime(item.createdAt)}{item.units != null && ` · ${item.units} ${item.units === 1 ? 'unidad' : 'unidades'}`}
                    {item.late && <span className="ml-2 font-bold text-amber-300">Atrasada</span>}
                  </p>
                </div>
                <div className="text-right">
                  <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-bold ${badge.cls}`}>
                    {(item.shipState === 'delivered' || (!hasLeft(item) && isPrinted(item))) && <CheckCircle size={12} />}{badge.text}
                  </span>
                  {(item.printedAt || item.labelDetail) && <p className="text-[11px] text-slate-500 mt-0.5">{item.printedAt ? (hasLeft(item) ? 'Impresa ' : '') + dateTime(item.printedAt) : item.labelDetail}</p>}
                </div>
                <div className="flex items-center gap-2">
                  {item.channel === 'TN' && !hasLeft(item) && (
                    <button type="button" disabled={!!busy} onClick={() => void mark(item, !isPrinted(item))} className="px-3 py-2 rounded-lg text-xs font-bold border border-slate-700 bg-slate-800 text-slate-300 hover:text-white disabled:opacity-40">
                      {isPrinted(item) ? 'Marcar sin imprimir' : 'Marcar impresa'}
                    </button>
                  )}
                  {!hasLeft(item) && item.labelState !== 'not_ready' && (
                    <button type="button" disabled={!!busy} onClick={() => void print([item], item.id)} className="px-3 py-2 rounded-lg text-xs font-bold border border-cyan-600/40 bg-cyan-700/30 text-cyan-100 disabled:opacity-40 flex items-center gap-1.5">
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

      {tn?.note && <p className="text-xs text-slate-400">{tn.note}</p>}
      {data && (
        <p className="text-xs text-slate-500">
          Lo atrasado se busca en los últimos {data.mlDays} días de Mercado Libre y {data.tnDays} de Tienda Nube. Si un pedido tiene etiqueta de UrbanCity, su estado es el que informa UrbanCity. En Tienda Nube, "impresa" significa que la etiqueta se abrió desde LupoHub o se marcó a mano.
        </p>
      )}
    </div>
  );
};

export default SameDayShipments;
