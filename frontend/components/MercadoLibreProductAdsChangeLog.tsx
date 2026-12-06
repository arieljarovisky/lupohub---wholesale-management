import React, { useCallback, useEffect, useState } from 'react';
import { History, Loader2, RefreshCw, StickyNote, AlertCircle } from 'lucide-react';
import { api, type MlAdsChangeLogRow } from '../services/api';
import { formatMoneyAr } from '../utils/moneyFormat';
import { useNotification } from '../context/NotificationContext';

const FIELD_LABELS: Record<string, string> = {
  name: 'Nombre',
  status: 'Estado',
  strategy: 'Estrategia',
  acos_target: 'ACOS objetivo',
  roas_target: 'ROAS objetivo',
  acos_top_search_target: 'ACOS objetivo (primeros resultados)',
  budget: 'Presupuesto',
  campaign_id: 'Campaña'
};

const STATUS_LABELS: Record<string, string> = {
  active: 'Activo',
  paused: 'Pausado',
  idle: 'Inactivo (ML)',
  hold: 'En espera (ML)',
  deleted: 'Eliminado'
};

const STRATEGY_LABELS: Record<string, string> = {
  PROFITABILITY: 'Rentabilidad',
  INCREASE: 'Crecimiento',
  VISIBILITY: 'Visibilidad'
};

function formatValue(field: string | null, v: string | null): string {
  if (v == null || v === '') return '—';
  if (field === 'status') return STATUS_LABELS[v] || v;
  if (field === 'strategy') return STRATEGY_LABELS[v] || v;
  if (field === 'budget') return `$${formatMoneyAr(Number(v))}`;
  if (field === 'acos_target' || field === 'acos_top_search_target') return `${Number(v).toLocaleString('es-AR')}%`;
  return v;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function describe(r: MlAdsChangeLogRow): { what: string; detail: React.ReactNode } {
  const who = r.entity_type === 'campaign' ? 'Campaña' : 'Anuncio';
  if (r.change_type === 'nota') return { what: 'Nota', detail: r.note };
  if (r.change_type === 'inicio') return { what: 'Inicio del historial', detail: r.note };
  if (r.change_type === 'alta')
    return {
      what: r.entity_type === 'campaign' ? 'Campaña nueva' : 'Anuncio agregado',
      detail: r.new_value ? `Estado: ${formatValue('status', r.new_value)}` : null
    };
  if (r.change_type === 'baja')
    return {
      what: r.entity_type === 'campaign' ? 'Campaña eliminada' : 'Anuncio quitado',
      detail: r.old_value ? `Estado anterior: ${formatValue('status', r.old_value)}` : null
    };
  const label = FIELD_LABELS[r.field || ''] || r.field || '';
  return {
    what: `${who}: ${label}`,
    detail: (
      <span>
        <span className="text-slate-500 line-through decoration-slate-600">{formatValue(r.field, r.old_value)}</span>
        <span className="text-slate-500 mx-1.5">→</span>
        <span className="text-white font-medium">{formatValue(r.field, r.new_value)}</span>
      </span>
    )
  };
}

const MercadoLibreProductAdsChangeLog: React.FC = () => {
  const { showToast } = useNotification();
  const [rows, setRows] = useState<MlAdsChangeLogRow[]>([]);
  const [lastRun, setLastRun] = useState<{ at: string; ok: boolean; message?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [includeAutomatic, setIncludeAutomatic] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');
  const [noteItem, setNoteItem] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.getMercadoLibreProductAdsChanges({ include_automatic: includeAutomatic, limit: 1000 });
      setRows(r.results || []);
      setLastRun(r.last_run);
    } catch (e: any) {
      setError(e?.message || 'No se pudo cargar el historial');
    } finally {
      setLoading(false);
    }
  }, [includeAutomatic]);

  useEffect(() => {
    load();
  }, [load]);

  const checkNow = async () => {
    setChecking(true);
    try {
      const r = await api.checkMercadoLibreProductAdsChanges();
      if (r.skipped) showToast('info', 'Ya hay una revisión en curso, probá en un minuto.');
      else if (r.baseline) showToast('success', 'Historial iniciado: desde ahora se registran los cambios.');
      else showToast('success', r.changes ? `Se registraron ${r.changes} cambios.` : 'No hubo cambios desde la última revisión.');
      await load();
    } catch (e: any) {
      showToast('error', e?.message || 'No se pudo revisar Product Ads');
    } finally {
      setChecking(false);
    }
  };

  const saveNote = async () => {
    if (!noteText.trim()) return;
    setSavingNote(true);
    try {
      await api.addMercadoLibreProductAdsChangeNote({ note: noteText.trim(), item_id: noteItem.trim() || undefined });
      setNoteText('');
      setNoteItem('');
      setNoteOpen(false);
      showToast('success', 'Nota guardada en el historial.');
      await load();
    } catch (e: any) {
      showToast('error', e?.message || 'No se pudo guardar la nota');
    } finally {
      setSavingNote(false);
    }
  };

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4 sm:p-5">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-4">
        <div>
          <h2 className="text-base font-bold text-white flex items-center gap-2">
            <History size={18} className="text-yellow-500" /> Historial de cambios
          </h2>
          <p className="text-xs text-slate-500 mt-1 max-w-2xl">
            LupoHub revisa Product Ads cada 30 minutos y registra lo que cambió: estado, presupuesto, ACOS/ROAS objetivo,
            estrategia, anuncios agregados, quitados o movidos de campaña. Mercado Libre no informa quién hizo el cambio; la
            fecha es la de la revisión que lo detectó.
            {lastRun ? (
              <span className="block mt-1 text-slate-600">
                Última revisión: {formatDate(lastRun.at)}
                {lastRun.ok ? '' : ` (falló: ${lastRun.message || 'error'})`}
              </span>
            ) : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setNoteOpen((v) => !v)}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-800 text-slate-200 text-sm hover:bg-slate-700 border border-slate-700"
          >
            <StickyNote size={16} /> Agregar nota
          </button>
          <button
            type="button"
            onClick={checkNow}
            disabled={checking}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-yellow-600 hover:bg-yellow-500 text-slate-950 font-semibold text-sm disabled:opacity-50"
          >
            {checking ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
            Revisar cambios ahora
          </button>
        </div>
      </div>

      {noteOpen ? (
        <div className="mb-4 rounded-xl border border-slate-700 bg-slate-950/60 p-3 space-y-2">
          <textarea
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            rows={3}
            placeholder="Ej.: Pausé 7 anuncios que gastaban sin vender (Bermuda Antiroce, Braguitas reductoras…)"
            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white"
          />
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={noteItem}
              onChange={(e) => setNoteItem(e.target.value)}
              placeholder="Publicación (opcional, ej. MLA123456789)"
              className="bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white min-w-[260px]"
            />
            <button
              type="button"
              onClick={saveNote}
              disabled={savingNote || !noteText.trim()}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold disabled:opacity-50"
            >
              {savingNote ? <Loader2 size={14} className="animate-spin" /> : null} Guardar nota
            </button>
          </div>
        </div>
      ) : null}

      <label className="flex items-center gap-2 text-xs text-slate-400 mb-3 select-none">
        <input type="checkbox" checked={includeAutomatic} onChange={(e) => setIncludeAutomatic(e.target.checked)} />
        Mostrar cambios automáticos de Mercado Libre (anuncios que pasan a inactivo / en espera)
      </label>

      {loading ? (
        <div className="flex items-center gap-2 text-slate-400 text-sm py-6">
          <Loader2 size={18} className="animate-spin text-yellow-500" /> Cargando historial…
        </div>
      ) : error ? (
        <div className="flex items-center gap-2 text-amber-300 text-sm py-4">
          <AlertCircle size={16} /> {error}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-slate-500 py-4">
          Todavía no hay cambios registrados. Tocá “Revisar cambios ahora” para guardar el estado actual; a partir de ahí
          queda registrado todo lo que cambie.
        </p>
      ) : (
        <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
          <table className="min-w-full text-sm">
            <thead className="sticky top-0 bg-slate-900">
              <tr className="text-left text-[11px] uppercase tracking-wide text-slate-500 border-b border-slate-800">
                <th className="py-2 pr-4">Fecha</th>
                <th className="py-2 pr-4">Qué cambió</th>
                <th className="py-2 pr-4">Detalle</th>
                <th className="py-2 pr-4">Campaña / publicación</th>
                <th className="py-2">Origen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const d = describe(r);
                return (
                  <tr key={r.id} className="border-b border-slate-800/60 align-top">
                    <td className="py-2 pr-4 whitespace-nowrap text-slate-400 tabular-nums">{formatDate(r.detected_at)}</td>
                    <td className="py-2 pr-4 text-slate-200 whitespace-nowrap">{d.what}</td>
                    <td className="py-2 pr-4 text-slate-300 max-w-md">{d.detail}</td>
                    <td className="py-2 pr-4 text-slate-400 max-w-xs">
                      {r.campaign_name ? <div className="text-slate-300">{r.campaign_name}</div> : null}
                      {r.item_id ? (
                        <div className="text-xs">
                          {r.item_id}
                          {r.title ? <span className="text-slate-500"> · {r.title}</span> : null}
                        </div>
                      ) : null}
                    </td>
                    <td className="py-2 whitespace-nowrap text-xs">
                      {r.origin === 'automatico' ? (
                        <span className="px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">Automático ML</span>
                      ) : r.origin === 'nota' ? (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-900/50 text-emerald-300">
                          Nota{r.created_by ? ` · ${r.created_by}` : ''}
                        </span>
                      ) : r.origin === 'lupohub' ? (
                        <span className="px-2 py-0.5 rounded-full bg-yellow-900/40 text-yellow-300">LupoHub</span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-sky-900/40 text-sky-300">Cambio en ML</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export default MercadoLibreProductAdsChangeLog;
