/**
 * Detecta cambios en Mercado Ads (Product Ads) comparando contra la última foto guardada
 * y los registra en ml_ads_change_log con fecha. Mercado Libre no informa quién hizo
 * el cambio ni cuándo exactamente: la fecha registrada es la de la revisión que lo detectó.
 */
import axios from 'axios';
import { execute, query } from '../database/db';
import { getValidMLToken } from '../controllers/integrations.controller';

type Snapshot = Record<string, string | number | null>;

const CAMPAIGN_FIELDS = ['name', 'status', 'strategy', 'acos_target', 'roas_target', 'acos_top_search_target', 'budget'] as const;
const AD_FIELDS = ['status', 'campaign_id'] as const;
/** Estados de anuncio que solo cambia el usuario; el resto (idle, hold, etc.) los pone ML solo. */
const USER_AD_STATUSES = new Set(['active', 'paused']);

let running = false;
let lastRun: { at: string; ok: boolean; changes: number; message?: string } | null = null;

export function getMlAdsTrackerLastRun() {
  return lastRun;
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function norm(v: unknown): string | number | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v;
  return String(v);
}

function str(v: unknown): string | null {
  const n = norm(v);
  return n === null ? null : String(n).slice(0, 255);
}

type LogRow = {
  entity_type: 'campaign' | 'ad' | 'system' | 'note';
  entity_id?: string | null;
  campaign_id?: string | null;
  campaign_name?: string | null;
  item_id?: string | null;
  title?: string | null;
  change_type: string;
  field?: string | null;
  old_value?: unknown;
  new_value?: unknown;
  origin: 'usuario' | 'automatico' | 'lupohub' | 'nota';
  note?: string | null;
  created_by?: string | null;
};

async function insertLog(r: LogRow): Promise<void> {
  await execute(
    `INSERT INTO ml_ads_change_log
      (entity_type, entity_id, campaign_id, campaign_name, item_id, title, change_type, field, old_value, new_value, origin, note, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.entity_type,
      str(r.entity_id),
      str(r.campaign_id),
      str(r.campaign_name),
      str(r.item_id),
      str(r.title),
      r.change_type,
      r.field ?? null,
      str(r.old_value),
      str(r.new_value),
      r.origin,
      r.note ?? null,
      r.created_by ?? null
    ]
  );
}

export async function addMlAdsManualNote(input: {
  note: string;
  item_id?: string | null;
  campaign_id?: string | null;
  created_by?: string | null;
}): Promise<void> {
  await insertLog({
    entity_type: 'note',
    item_id: input.item_id || null,
    campaign_id: input.campaign_id || null,
    change_type: 'nota',
    origin: 'nota',
    note: input.note,
    created_by: input.created_by || null
  });
}

async function fetchCurrent(): Promise<{ campaigns: Map<string, Snapshot>; ads: Map<string, Snapshot> }> {
  const tok = await getValidMLToken();
  if (!tok) throw new Error('No hay integración con Mercado Libre o el token es inválido');
  const auth = { Authorization: `Bearer ${tok.access_token}` };

  const advRes = await axios.get('https://api.mercadolibre.com/advertising/advertisers', {
    headers: { ...auth, 'Api-Version': '1' },
    params: { product_id: 'PADS' },
    validateStatus: () => true
  });
  if (advRes.status !== 200) throw new Error(`Anunciantes Product Ads: HTTP ${advRes.status}`);
  const advertisers: any[] = advRes.data?.advertisers || [];

  const to = new Date();
  const from = new Date(Date.now() - 864e5);
  const baseParams = { date_from: ymd(from), date_to: ymd(to), metrics: 'cost' };
  const campaigns = new Map<string, Snapshot>();
  const ads = new Map<string, Snapshot>();

  for (const adv of advertisers) {
    const site = adv.site_id;
    const base = `https://api.mercadolibre.com/marketplace/advertising/${encodeURIComponent(site)}/advertisers/${encodeURIComponent(String(adv.advertiser_id))}/product_ads`;

    for (let offset = 0; ; offset += 100) {
      const r = await axios.get(`${base}/campaigns/search`, {
        headers: { ...auth, 'api-version': '2' },
        params: { ...baseParams, limit: 100, offset },
        validateStatus: () => true
      });
      if (r.status !== 200) throw new Error(`Campañas Product Ads: HTTP ${r.status}`);
      const rows: any[] = r.data?.results || [];
      for (const c of rows) {
        const snap: Snapshot = {};
        for (const f of CAMPAIGN_FIELDS) snap[f] = norm(c[f]);
        campaigns.set(String(c.id), snap);
      }
      if (rows.length < 100) break;
    }

    for (let offset = 0; ; offset += 100) {
      const r = await axios.get(`${base}/ads/search`, {
        headers: { ...auth, 'api-version': '2' },
        params: { ...baseParams, limit: 100, offset },
        validateStatus: () => true
      });
      if (r.status !== 200) throw new Error(`Anuncios Product Ads: HTTP ${r.status}`);
      const rows: any[] = r.data?.results || [];
      for (const a of rows) {
        if (!a?.item_id) continue;
        ads.set(String(a.item_id), {
          status: norm(a.status),
          campaign_id: norm(a.campaign_id != null ? String(a.campaign_id) : null),
          title: norm(a.title)
        });
      }
      if (rows.length < 100) break;
      if (offset > 20000) break;
    }
  }
  return { campaigns, ads };
}

async function loadState(type: 'campaign' | 'ad'): Promise<Map<string, Snapshot>> {
  const rows = await query(`SELECT entity_id, data FROM ml_ads_state WHERE entity_type = ?`, [type]);
  const m = new Map<string, Snapshot>();
  for (const r of rows) m.set(String(r.entity_id), typeof r.data === 'string' ? JSON.parse(r.data) : r.data);
  return m;
}

async function saveState(type: 'campaign' | 'ad', id: string, snap: Snapshot): Promise<void> {
  await execute(
    `INSERT INTO ml_ads_state (entity_type, entity_id, data) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE data = VALUES(data)`,
    [type, id, JSON.stringify(snap)]
  );
}

async function deleteState(type: 'campaign' | 'ad', id: string): Promise<void> {
  await execute(`DELETE FROM ml_ads_state WHERE entity_type = ? AND entity_id = ?`, [type, id]);
}

const same = (a: unknown, b: unknown) => String(norm(a) ?? '') === String(norm(b) ?? '');

/** Revisa Product Ads y registra las diferencias. Devuelve la cantidad de cambios registrados. */
export async function checkMlAdsChanges(): Promise<{ changes: number; baseline: boolean; skipped?: boolean }> {
  if (running) return { changes: 0, baseline: false, skipped: true };
  running = true;
  try {
    const current = await fetchCurrent();
    const prevCampaigns = await loadState('campaign');
    const prevAds = await loadState('ad');
    const baseline = prevCampaigns.size === 0 && prevAds.size === 0;

    const campaignName = (id: unknown) => {
      const k = id == null ? '' : String(id);
      return (current.campaigns.get(k)?.name ?? prevCampaigns.get(k)?.name ?? null) as string | null;
    };

    let changes = 0;
    const log = async (r: LogRow) => {
      if (baseline) return;
      await insertLog(r);
      changes++;
    };

    // Campañas
    for (const [id, snap] of current.campaigns) {
      const prev = prevCampaigns.get(id);
      if (!prev) {
        await log({ entity_type: 'campaign', entity_id: id, campaign_id: id, campaign_name: snap.name as string, change_type: 'alta', origin: 'usuario', new_value: snap.status });
      } else {
        for (const f of CAMPAIGN_FIELDS) {
          if (!same(prev[f], snap[f])) {
            await log({ entity_type: 'campaign', entity_id: id, campaign_id: id, campaign_name: snap.name as string, change_type: 'modificacion', field: f, old_value: prev[f], new_value: snap[f], origin: 'usuario' });
          }
        }
        if (JSON.stringify(prev) === JSON.stringify(snap)) continue;
      }
      await saveState('campaign', id, snap);
    }
    for (const [id, prev] of prevCampaigns) {
      if (!current.campaigns.has(id)) {
        await log({ entity_type: 'campaign', entity_id: id, campaign_id: id, campaign_name: prev.name as string, change_type: 'baja', origin: 'usuario', old_value: prev.status });
        await deleteState('campaign', id);
      }
    }

    // Anuncios. Si la lista vino vacía y antes había muchos, no se asume que se borraron (probable falla de la API).
    const adsLookSane = !(current.ads.size === 0 && prevAds.size > 0);
    if (adsLookSane) {
      for (const [itemId, snap] of current.ads) {
        const prev = prevAds.get(itemId);
        if (!prev) {
          await log({ entity_type: 'ad', entity_id: itemId, item_id: itemId, title: snap.title as string, campaign_id: snap.campaign_id as string, campaign_name: campaignName(snap.campaign_id), change_type: 'alta', origin: 'usuario', new_value: snap.status });
        } else {
          if (!same(prev.campaign_id, snap.campaign_id)) {
            await log({
              entity_type: 'ad', entity_id: itemId, item_id: itemId, title: snap.title as string,
              campaign_id: snap.campaign_id as string, campaign_name: campaignName(snap.campaign_id),
              change_type: 'modificacion', field: 'campaign_id',
              old_value: campaignName(prev.campaign_id) ?? prev.campaign_id,
              new_value: campaignName(snap.campaign_id) ?? snap.campaign_id,
              origin: 'usuario'
            });
          }
          if (!same(prev.status, snap.status)) {
            const byUser = USER_AD_STATUSES.has(String(prev.status)) && USER_AD_STATUSES.has(String(snap.status));
            await log({
              entity_type: 'ad', entity_id: itemId, item_id: itemId, title: snap.title as string,
              campaign_id: snap.campaign_id as string, campaign_name: campaignName(snap.campaign_id),
              change_type: 'modificacion', field: 'status', old_value: prev.status, new_value: snap.status,
              origin: byUser ? 'usuario' : 'automatico'
            });
          }
          if (JSON.stringify(prev) === JSON.stringify(snap)) continue;
        }
        await saveState('ad', itemId, snap);
      }
      for (const [itemId, prev] of prevAds) {
        if (!current.ads.has(itemId)) {
          await log({ entity_type: 'ad', entity_id: itemId, item_id: itemId, title: prev.title as string, campaign_id: prev.campaign_id as string, campaign_name: campaignName(prev.campaign_id), change_type: 'baja', origin: 'usuario', old_value: prev.status });
          await deleteState('ad', itemId);
        }
      }
    }

    if (baseline) {
      await insertLog({
        entity_type: 'system',
        change_type: 'inicio',
        origin: 'lupohub',
        note: `Inicio del historial: se guardó el estado de ${current.campaigns.size} campañas y ${current.ads.size} anuncios. Los cambios se registran a partir de ahora.`
      });
    }
    lastRun = { at: new Date().toISOString(), ok: true, changes };
    return { changes, baseline };
  } catch (e: any) {
    lastRun = { at: new Date().toISOString(), ok: false, changes: 0, message: e?.message };
    throw e;
  } finally {
    running = false;
  }
}

export async function listMlAdsChanges(params: {
  from?: string;
  to?: string;
  item_id?: string;
  campaign_id?: string;
  include_automatic?: boolean;
  limit?: number;
}): Promise<any[]> {
  const where: string[] = [];
  const args: any[] = [];
  if (params.from) { where.push('detected_at >= ?'); args.push(`${params.from} 00:00:00`); }
  if (params.to) { where.push('detected_at <= ?'); args.push(`${params.to} 23:59:59`); }
  if (params.item_id) { where.push('item_id = ?'); args.push(params.item_id); }
  if (params.campaign_id) { where.push('campaign_id = ?'); args.push(params.campaign_id); }
  if (!params.include_automatic) where.push(`origin <> 'automatico'`);
  const limit = Math.min(Math.max(Number(params.limit) || 500, 1), 5000);
  return query(
    `SELECT * FROM ml_ads_change_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY detected_at DESC, id DESC LIMIT ${limit}`,
    args
  );
}

/** Revisión periódica. ML_ADS_CHANGE_CHECK_MINUTES (default 30; 0 = desactivado). */
export function startMlAdsChangeTracker(): void {
  const minutes = Number(process.env.ML_ADS_CHANGE_CHECK_MINUTES ?? 30);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    console.log('[MLAdsLog] Revisión automática desactivada');
    return;
  }
  const run = () =>
    checkMlAdsChanges()
      .then((r) => { if (r.changes || r.baseline) console.log('[MLAdsLog] Revisión:', r); })
      .catch((e) => console.warn('[MLAdsLog] Error en revisión:', e?.message || e));
  setTimeout(run, 60_000);
  setInterval(run, minutes * 60_000);
  console.log(`[MLAdsLog] Revisión de cambios de Product Ads cada ${minutes} min`);
}
