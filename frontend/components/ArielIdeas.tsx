import React, { useEffect, useState } from 'react';
import { Lightbulb, Pencil, Trash2 } from 'lucide-react';
import { api } from '../services/api';
import { ArielIdea } from '../types';
import { formatDateTimeAr } from '../utils/formatDate';
import { useNotification } from '../context/NotificationContext';

const ArielIdeas: React.FC = () => {
  const { showToast } = useNotification();
  const [items, setItems] = useState<ArielIdea[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');

  const reload = () => {
    setLoading(true);
    api
      .getArielIdeas()
      .then((rows) => setItems(Array.isArray(rows) ? rows : []))
      .catch((err: any) => showToast('error', err?.message || 'No se pudieron cargar las ideas'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    reload();
  }, []);

  const handleCreate = async () => {
    const text = draft.trim();
    if (!text) return showToast('error', 'Escribí una idea');
    setSaving(true);
    try {
      const created = await api.createArielIdea(text);
      setItems((prev) => [created, ...prev]);
      setDraft('');
      showToast('success', 'Idea anotada');
    } catch (err: any) {
      showToast('error', err?.message || 'No se pudo guardar la idea');
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (idea: ArielIdea) => {
    setEditingId(idea.id);
    setEditingText(idea.text);
  };

  const handleUpdate = async () => {
    if (!editingId) return;
    const text = editingText.trim();
    if (!text) return showToast('error', 'La idea no puede quedar vacía');
    setSaving(true);
    try {
      const updated = await api.updateArielIdea(editingId, text);
      setItems((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setEditingId(null);
      setEditingText('');
      showToast('success', 'Idea actualizada');
    } catch (err: any) {
      showToast('error', err?.message || 'No se pudo actualizar la idea');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('¿Eliminar esta idea?')) return;
    try {
      await api.deleteArielIdea(id);
      setItems((prev) => prev.filter((item) => item.id !== id));
      if (editingId === id) {
        setEditingId(null);
        setEditingText('');
      }
      showToast('success', 'Idea eliminada');
    } catch (err: any) {
      showToast('error', err?.message || 'No se pudo eliminar la idea');
    }
  };

  return (
    <section className="space-y-4">
      <div className="rounded-2xl border border-amber-700/40 bg-amber-950/20 p-4 md:p-5">
        <h2 className="text-white font-bold flex items-center gap-2 mb-1">
          <Lightbulb size={18} className="text-amber-300" />
          Anotar una idea
        </h2>
        <p className="text-sm text-slate-400 mb-3">Solo la ves vos. Queda guardada en tu cuenta.</p>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              handleCreate();
            }
          }}
          placeholder="Escribí lo que se te ocurra..."
          rows={4}
          maxLength={4000}
          className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2.5 text-white placeholder:text-slate-500 resize-y min-h-[96px]"
        />
        <div className="mt-3 flex items-center justify-between gap-3">
          <p className="text-xs text-slate-500">{draft.trim().length}/4000</p>
          <button
            type="button"
            onClick={handleCreate}
            disabled={saving || !draft.trim()}
            className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold disabled:opacity-50"
          >
            {saving && !editingId ? 'Guardando...' : 'Anotar'}
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {loading && <p className="text-slate-400 text-sm">Cargando ideas...</p>}
        {!loading && items.length === 0 && (
          <p className="text-slate-500 text-sm">Todavía no anotaste ideas.</p>
        )}
        {items.map((idea) => {
          const isEditing = editingId === idea.id;
          return (
            <article
              key={idea.id}
              className="rounded-xl border border-slate-700 bg-slate-900/70 p-3 md:p-4"
            >
              {isEditing ? (
                <textarea
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  rows={4}
                  maxLength={4000}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-white resize-y min-h-[96px]"
                />
              ) : (
                <p className="text-slate-100 text-sm whitespace-pre-wrap break-words">{idea.text}</p>
              )}
              <div className="mt-3 flex items-center justify-between gap-3">
                <p className="text-xs text-slate-500">
                  {formatDateTimeAr(idea.createdAt)}
                  {idea.updatedAt && idea.updatedAt !== idea.createdAt ? ' · editada' : ''}
                </p>
                <div className="flex items-center gap-1">
                  {isEditing ? (
                    <>
                      <button
                        type="button"
                        onClick={handleUpdate}
                        disabled={saving}
                        className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-sm font-semibold disabled:opacity-50"
                      >
                        Guardar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(null);
                          setEditingText('');
                        }}
                        className="px-3 py-1.5 rounded-lg text-slate-300 hover:bg-slate-800 text-sm"
                      >
                        Cancelar
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => startEdit(idea)}
                      className="w-9 h-9 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white flex items-center justify-center"
                      title="Editar idea"
                    >
                      <Pencil size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDelete(idea.id)}
                    className="w-9 h-9 rounded-lg hover:bg-red-900/30 text-slate-400 hover:text-red-400 flex items-center justify-center"
                    title="Eliminar idea"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
};

export default ArielIdeas;
