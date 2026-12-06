import { Request, Response } from 'express';
import {
  addMlAdsManualNote,
  checkMlAdsChanges,
  getMlAdsTrackerLastRun,
  listMlAdsChanges
} from '../services/mlAdsChangeTracker.service';

/** GET historial de cambios de Product Ads. */
export const getMlAdsChangeLog = async (req: Request, res: Response) => {
  try {
    const q = req.query;
    const rows = await listMlAdsChanges({
      from: (q.from as string) || undefined,
      to: (q.to as string) || undefined,
      item_id: (q.item_id as string) || undefined,
      campaign_id: (q.campaign_id as string) || undefined,
      include_automatic: q.include_automatic === 'true',
      limit: q.limit ? Number(q.limit) : undefined
    });
    res.json({ results: rows, last_run: getMlAdsTrackerLastRun() });
  } catch (e: any) {
    console.error('getMlAdsChangeLog:', e?.message);
    res.status(500).json({ message: 'Error obteniendo historial de cambios', error: e?.message });
  }
};

/** POST revisar cambios ahora (sin esperar la revisión automática). */
export const runMlAdsChangeCheck = async (_req: Request, res: Response) => {
  try {
    const r = await checkMlAdsChanges();
    res.json({ ...r, last_run: getMlAdsTrackerLastRun() });
  } catch (e: any) {
    res.status(502).json({ message: 'No se pudo revisar Product Ads', error: e?.message });
  }
};

/** POST nota manual (ej. "pausé estos anuncios porque gastaban sin vender"). */
export const createMlAdsChangeNote = async (req: Request, res: Response) => {
  try {
    const note = String(req.body?.note || '').trim();
    if (!note) return res.status(400).json({ message: 'La nota no puede estar vacía' });
    await addMlAdsManualNote({
      note: note.slice(0, 5000),
      item_id: req.body?.item_id ? String(req.body.item_id).trim() : null,
      campaign_id: req.body?.campaign_id ? String(req.body.campaign_id).trim() : null,
      created_by: (req as any).user?.email || null
    });
    res.status(201).json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ message: 'Error guardando la nota', error: e?.message });
  }
};
