import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { query } from '../database/db';
import { applyEntries, LedgerEntry } from '../stockEngine/ledger';
import { articleCodeFromSku, buildShowroomPriceList, ShowroomPriceItem } from '../services/showroomPriceList.service';

/**
 * Ventas del showroom cargadas desde el panel del bot de WhatsApp.
 * Servidor a servidor: requiere el header `x-api-key` igual a SHOWROOM_BOT_API_KEY.
 * Sin esa variable configurada, los endpoints responden 503 (apagados).
 */
function safeEqual(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a).digest();
  const right = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(left, right);
}

export const showroomBotAuth = (req: Request, res: Response, next: NextFunction) => {
  const expected = String(process.env.SHOWROOM_BOT_API_KEY || '').trim();
  if (!expected) return res.status(503).json({ message: 'Ventas del showroom no configuradas' });
  const given = String(req.headers['x-api-key'] || '').trim();
  if (!given || !safeEqual(given, expected)) return res.status(401).json({ message: 'No autorizado' });
  next();
};

const norm = (v: string) => String(v || '').toLowerCase().replace(/[\s-]/g, '');

/** Precios de Tienda Nube por código de artículo. Si TN no responde a tiempo, sigue sin precios. */
async function priceIndex(): Promise<Map<string, ShowroomPriceItem>> {
  const map = new Map<string, ShowroomPriceItem>();
  try {
    const list = await Promise.race([
      buildShowroomPriceList(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);
    for (const item of list?.items || []) {
      const key = norm(item.articleCode);
      if (key && !map.has(key)) map.set(key, item);
    }
  } catch (e: unknown) {
    console.error('[showroomBot] precios', e instanceof Error ? e.message : e);
  }
  return map;
}

/**
 * GET /api/showroom-bot/products?q=body negro
 * Hasta 12 artículos con sus variantes (color, talle, stock) y el precio de Tienda Nube
 * con transferencia y con tarjeta en 1 pago.
 */
export const searchShowroomProducts = async (req: Request, res: Response) => {
  try {
    const words = String(req.query.q || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 5);
    if (!words.length) return res.json({ items: [] });
    const conds = words
      .map(
        () =>
          `(p.name LIKE ? OR p.sku LIKE ? OR EXISTS (SELECT 1 FROM product_colors pc2 JOIN product_variants pv2 ON pv2.product_color_id = pc2.id LEFT JOIN colors c2 ON c2.id = pc2.color_id WHERE pc2.product_id = p.id AND (pv2.sku LIKE ? OR c2.name LIKE ?)))`
      )
      .join(' AND ');
    const params = words.flatMap((w) => {
      const like = `%${w}%`;
      return [like, like, like, like];
    });
    const products = await query(`SELECT p.id, p.sku, p.name FROM products p WHERE ${conds} ORDER BY p.name LIMIT 12`, params);
    if (!products.length) return res.json({ items: [] });

    const ids = products.map((p: any) => String(p.id));
    const [rows, prices] = await Promise.all([
      query(
        `SELECT pc.product_id, pv.id AS variant_id, pv.sku AS variant_sku,
                c.name AS color_name, COALESCE(s.size_code, s.name) AS size,
                COALESCE(st.stock, 0) AS stock
         FROM product_colors pc
         JOIN product_variants pv ON pv.product_color_id = pc.id
         LEFT JOIN colors c ON c.id = pc.color_id
         LEFT JOIN sizes s ON s.id = pv.size_id
         LEFT JOIN stocks st ON st.variant_id = pv.id
         WHERE pc.product_id IN (?)
         ORDER BY c.name, s.id`,
        [ids]
      ),
      priceIndex(),
    ]);

    const byProduct = new Map<string, any[]>();
    for (const r of rows as any[]) {
      const k = String(r.product_id);
      if (!byProduct.has(k)) byProduct.set(k, []);
      byProduct.get(k)!.push({
        variantId: String(r.variant_id),
        sku: r.variant_sku ?? null,
        color: r.color_name ?? null,
        size: r.size ?? null,
        stock: Math.max(0, Number(r.stock) || 0),
      });
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      items: products.map((p: any) => {
        const sku = String(p.sku || '');
        const price = prices.get(norm(sku)) || prices.get(norm(articleCodeFromSku(sku))) || null;
        return {
          productId: String(p.id),
          sku,
          name: String(p.name || ''),
          image: price?.image ?? null,
          priceTransfer: price?.priceTransfer ?? null,
          priceCard: price?.priceCard ?? null,
          variants: byProduct.get(String(p.id)) || [],
        };
      }),
    });
  } catch (err: any) {
    console.error('searchShowroomProducts', err);
    res.status(500).json({ message: 'No se pudieron buscar los productos' });
  }
};

/**
 * POST /api/showroom-bot/sale
 * { saleId, revision, customer, lines: [{ variantId, delta }] }
 * delta negativo descuenta stock (venta); positivo lo devuelve (corrección de la venta).
 * Cada línea se aplica una sola vez por (saleId, revision, variantId).
 */
export const registerShowroomSale = async (req: Request, res: Response) => {
  try {
    const saleId = String(req.body?.saleId || '').trim().slice(0, 60);
    const revision = Math.max(1, Math.trunc(Number(req.body?.revision) || 0));
    const customer = String(req.body?.customer || '').trim().slice(0, 80) || 'cliente';
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (!saleId || !revision) return res.status(400).json({ message: 'Falta la venta' });

    const entries: LedgerEntry[] = [];
    for (const l of lines.slice(0, 100)) {
      const variantId = String(l?.variantId || '').trim();
      const delta = Math.trunc(Number(l?.delta) || 0);
      if (!variantId || !delta || Math.abs(delta) > 500) continue;
      entries.push({
        variantId,
        delta,
        type: 'VENTA_SHOWROOM',
        reference: `${delta < 0 ? 'Venta' : 'Corrección de venta'} en el showroom · ${customer} · turno ${saleId}`,
        source: 'showroom',
        sourceId: saleId,
        idempotencyKey: `showroom:${saleId}:${revision}:${variantId}`,
        alertIfNegative: delta < 0 ? `Venta en el showroom (${customer}, turno ${saleId}) sin stock suficiente.` : null,
      });
    }
    if (!entries.length) return res.json({ ok: true, results: [] });

    const results = await applyEntries(entries);
    res.json({
      ok: true,
      results: results.map((r) => ({
        variantId: r.variantId,
        newStock: r.newStock,
        applied: r.applied,
        shortfall: r.shortfall,
      })),
    });
  } catch (err: any) {
    console.error('registerShowroomSale', err);
    res.status(500).json({ message: String(err?.message || 'No se pudo descontar el stock').slice(0, 200) });
  }
};
