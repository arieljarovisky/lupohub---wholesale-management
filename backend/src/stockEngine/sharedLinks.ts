/**
 * Publicaciones vinculadas a más de un producto.
 * La venta no se puede identificar sola y cada producto le manda su propio stock, así que se avisa
 * en la pantalla de vínculos y, al quitar uno, la publicación queda con el stock del otro (no en 0).
 */
import { execute, query } from '../database/db';
import { linkKey, Platform, unlinkVariantsInTx } from './channelOrders';
import { enqueueSync, enqueueSyncInTx, withTransaction } from './ledger';
import { mlItemIdCandidates } from './mlClient';

const s = (v: unknown) => (v == null ? '' : String(v).trim());

export type PublicationRef = { platform: string; external_product_id: string; external_variant_id: string | null };
export type OtherLink = PublicationRef & { variant_id: string; label: string };

function itemIds(pub: PublicationRef): string[] {
  const id = s(pub.external_product_id);
  if (!id) return [];
  return pub.platform === 'mercadolibre' ? Array.from(new Set([id, ...mlItemIdCandidates(id)])) : [id];
}

function matching(pub: PublicationRef, others: OtherLink[], removed: Set<string>): OtherLink[] {
  const ids = new Set(itemIds(pub));
  const extVar = s(pub.external_variant_id);
  return others.filter(
    (o) =>
      o.platform === pub.platform &&
      s(o.external_variant_id) === extVar &&
      itemIds(o).some((i) => ids.has(i)) &&
      !removed.has(`${o.variant_id}|${linkKey(o.platform as Platform, s(o.external_product_id), extVar)}`)
  );
}

/** Nombres de los otros productos que usan esta misma publicación. Los vínculos ya quitados no cuentan. */
export function sharedWith(pub: PublicationRef, others: OtherLink[], removed: Set<string>): string[] {
  return Array.from(new Set(matching(pub, others, removed).map((o) => o.label)));
}

async function loadOthers(pubs: PublicationRef[], variantIds: string[]): Promise<{ others: OtherLink[]; removed: Set<string> }> {
  const ids = Array.from(new Set(pubs.flatMap(itemIds)));
  if (!ids.length || !variantIds.length) return { others: [], removed: new Set() };
  const rows = (await query(
    `SELECT vp.variant_id, vp.platform, vp.external_product_id, vp.external_variant_id,
            p.name, c.name AS color, sz.size_code AS size
     FROM variant_publications vp
     JOIN product_variants pv ON pv.id = vp.variant_id
     JOIN product_colors pc ON pc.id = pv.product_color_id
     JOIN products p ON p.id = pc.product_id
     LEFT JOIN colors c ON c.id = pc.color_id
     LEFT JOIN sizes sz ON sz.id = pv.size_id
     WHERE vp.external_product_id IN (?) AND vp.variant_id NOT IN (?)`,
    [ids, variantIds]
  )) as any[];
  if (!rows.length) return { others: [], removed: new Set() };
  const removed = (await query(`SELECT variant_id, target_key FROM stock_sync_exclusions WHERE variant_id IN (?)`, [
    Array.from(new Set(rows.map((r) => r.variant_id))),
  ])) as any[];
  return {
    others: rows.map((r) => ({
      ...r,
      variant_id: String(r.variant_id),
      label: [s(r.name), s(r.color), s(r.size) ? `talle ${s(r.size)}` : ''].filter(Boolean).join(' · '),
    })),
    removed: new Set(removed.map((r) => `${r.variant_id}|${r.target_key}`)),
  };
}

/** Agrega `also_linked` a cada publicación de la variante. */
export async function withAlsoLinked<T extends PublicationRef>(variantId: string, pubs: T[]): Promise<Array<T & { also_linked: string[] }>> {
  const { others, removed } = await loadOthers(pubs, [variantId]);
  return pubs.map((p) => ({ ...p, also_linked: sharedWith(p, others, removed) }));
}

/** Otras variantes que comparten alguna publicación con estas. */
export async function variantsSharing(variantIds: string[], platforms: string[]): Promise<string[]> {
  if (!variantIds.length || !platforms.length) return [];
  const pubs = (await query(
    `SELECT platform, external_product_id, external_variant_id FROM variant_publications WHERE variant_id IN (?) AND platform IN (?)`,
    [variantIds, platforms]
  )) as PublicationRef[];
  const { others, removed } = await loadOthers(pubs, variantIds);
  return Array.from(new Set(pubs.flatMap((p) => matching(p, others, removed).map((o) => o.variant_id))));
}

/**
 * Quita la publicación de esta variante si también la usa otro producto: no se pone en 0,
 * se vuelve a mandar el stock del que queda. Devuelve false si no era compartida (no toca nada).
 */
export async function unlinkSharedPublication(variantId: string, pub: PublicationRef & { id: string }): Promise<boolean> {
  const { others, removed } = await loadOthers([pub], [variantId]);
  const keep = matching(pub, others, removed).map((o) => o.variant_id);
  if (!keep.length) return false;
  await withTransaction(async (conn) => {
    await unlinkVariantsInTx(conn, { ...pub, external_item_id: pub.external_product_id }, [variantId]);
    await conn.query(`DELETE FROM variant_publications WHERE id = ? AND variant_id = ?`, [pub.id, variantId]);
    await enqueueSyncInTx(conn, keep, 0);
  });
  return true;
}

/** Después de poner en 0 publicaciones desvinculadas, reponer el stock de los productos que las siguen usando. */
export async function resendStock(variantIds: string[]): Promise<void> {
  await enqueueSync(variantIds, 0);
}

/** Si antes se había quitado este mismo vínculo, al volver a vincularlo vuelve a valer. */
export async function clearRemovedLink(variantId: string, pub: PublicationRef): Promise<void> {
  const keys = itemIds(pub).map((i) => linkKey(pub.platform as Platform, i, s(pub.external_variant_id)));
  if (!keys.length) return;
  // execute() usa sentencias preparadas: no expande listas en IN (?).
  await execute(`DELETE FROM stock_sync_exclusions WHERE variant_id = ? AND target_key IN (${keys.map(() => '?').join(',')})`, [variantId, ...keys]);
}
