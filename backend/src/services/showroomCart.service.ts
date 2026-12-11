import { v4 as uuidv4 } from 'uuid';
import { execute, get, query } from '../database/db';
import { todayYmdArgentina } from '../utils/argentinaDate';
import {
  findLocalVariantById,
  lookupShowroomPriceByCode,
  tnPricesForLocalVariant,
  type ShowroomPriceItem,
} from './showroomPriceList.service';
import { allocateOldestDespachosForVariant } from '../controllers/orders.controller';
import { forgetWholesaleOrder, releaseWholesaleStock, syncWholesaleOrderStock } from '../stockEngine/wholesale';

/**
 * Pedido abierto del showroom: uno solo, compartido por todas las pantallas (celular y PC).
 * Es un pedido real en Borrador para el cliente "Showroom"; al cerrar la venta pasa a
 * Controlado + pagado y descuenta stock, igual que una venta showroom normal.
 */

export type ShowroomPayment = 'transfer' | 'card';

export type ShowroomCartLine = {
  id: string;
  variantId: string;
  name: string;
  articleCode: string;
  label: string;
  barcode: string | null;
  quantity: number;
  price: number;
  stock: number;
};

export type ShowroomCart = {
  version: number;
  orderId: string | null;
  payment: ShowroomPayment;
  lines: ShowroomCartLine[];
  units: number;
  total: number;
};

export class ShowroomCartError extends Error {
  constructor(message: string, public statusCode = 400) {
    super(message);
  }
}

const SHOWROOM_CUSTOMER_NAME = 'Showroom';
const SHOWROOM_CUSTOMER_BUSINESS = 'Venta showroom (consumidor final)';

// Un cambio a la vez: el celular y la PC pueden escanear al mismo tiempo.
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function paymentLabel(payment: ShowroomPayment): string {
  return payment === 'card' ? 'Tarjeta 1 pago' : 'Transferencia';
}

async function readRow(): Promise<{ orderId: string | null; payment: ShowroomPayment; version: number }> {
  const row = await get(`SELECT order_id, payment, version FROM showroom_cart WHERE id = 1`);
  if (!row) {
    await execute(`INSERT IGNORE INTO showroom_cart (id, order_id, payment, version) VALUES (1, NULL, 'transfer', 0)`);
    return { orderId: null, payment: 'transfer', version: 0 };
  }
  return {
    orderId: row.order_id ? String(row.order_id) : null,
    payment: row.payment === 'card' ? 'card' : 'transfer',
    version: Number(row.version) || 0,
  };
}

async function bump(fields: { orderId?: string | null; payment?: ShowroomPayment } = {}): Promise<void> {
  const sets = ['version = version + 1'];
  const params: any[] = [];
  if (fields.orderId !== undefined) {
    sets.push('order_id = ?');
    params.push(fields.orderId);
  }
  if (fields.payment !== undefined) {
    sets.push('payment = ?');
    params.push(fields.payment);
  }
  await execute(`UPDATE showroom_cart SET ${sets.join(', ')} WHERE id = 1`, params);
}

/** El pedido del carrito, si sigue siendo un Borrador (si alguien lo cambió desde Pedidos, se suelta). */
async function openOrderId(): Promise<string | null> {
  const { orderId } = await readRow();
  if (!orderId) return null;
  const order = await get(`SELECT status FROM orders WHERE id = ?`, [orderId]);
  if (order && String(order.status) === 'Borrador') return orderId;
  await bump({ orderId: null });
  return null;
}

async function showroomCustomerId(): Promise<string> {
  const found = await get(`SELECT id FROM customers WHERE name = ? AND business_name = ? LIMIT 1`, [
    SHOWROOM_CUSTOMER_NAME,
    SHOWROOM_CUSTOMER_BUSINESS,
  ]);
  if (found?.id) return String(found.id);
  const id = uuidv4();
  await execute(`INSERT INTO customers (id, seller_id, name, business_name) VALUES (?, NULL, ?, ?)`, [
    id,
    SHOWROOM_CUSTOMER_NAME,
    SHOWROOM_CUSTOMER_BUSINESS,
  ]);
  try {
    await execute(`UPDATE customers SET condicion_iva = 'Consumidor Final' WHERE id = ?`, [id]);
  } catch {
    /* columna opcional */
  }
  return id;
}

async function ensureOrder(user: any): Promise<string> {
  const existing = await openOrderId();
  if (existing) return existing;
  const { payment } = await readRow();
  const orderId = uuidv4();
  const customerId = await showroomCustomerId();
  await execute(
    `INSERT INTO orders (id, customer_id, seller_id, date, status, total, payment_status, no_stock_impact, created_by, notes, is_showroom)
     VALUES (?, ?, NULL, ?, 'Borrador', 0, 'pendiente', 0, ?, ?, 1)`,
    [orderId, customerId, todayYmdArgentina(), user?.id ?? null, `Showroom · ${paymentLabel(payment)}`]
  );
  await bump({ orderId });
  return orderId;
}

async function recalcTotal(orderId: string): Promise<void> {
  await execute(
    `UPDATE orders SET total = (
       SELECT COALESCE(ROUND(SUM(quantity * price_at_moment), 2), 0) FROM order_items WHERE order_id = ?
     ) WHERE id = ?`,
    [orderId, orderId]
  );
}

export async function getShowroomCart(): Promise<ShowroomCart> {
  const orderId = await openOrderId();
  const { payment, version } = await readRow();
  if (!orderId) return { version, orderId: null, payment, lines: [], units: 0, total: 0 };

  const rows = (await query(
    `SELECT oi.id, oi.variant_id, oi.quantity, oi.price_at_moment,
            p.name AS product_name, p.sku AS product_sku, pv.sku, pv.barcode,
            c.name AS color_name, s.size_code, COALESCE(st.stock, 0) AS stock
     FROM order_items oi
     JOIN product_variants pv ON pv.id = oi.variant_id
     JOIN product_colors pc ON pc.id = pv.product_color_id
     JOIN products p ON p.id = pc.product_id
     LEFT JOIN colors c ON c.id = pc.color_id
     LEFT JOIN sizes s ON s.id = pv.size_id
     LEFT JOIN stocks st ON st.variant_id = pv.id
     WHERE oi.order_id = ?
     ORDER BY p.name, c.name, s.size_code`,
    [orderId]
  )) as any[];

  const lines: ShowroomCartLine[] = rows.map((r) => ({
    id: String(r.id),
    variantId: String(r.variant_id),
    name: String(r.product_name || '').trim(),
    articleCode: String(r.product_sku || r.sku || '').trim(),
    label: [r.color_name, r.size_code].map((v) => String(v || '').trim()).filter(Boolean).join(' · '),
    barcode: r.barcode ? String(r.barcode) : null,
    quantity: Math.max(0, Number(r.quantity) || 0),
    price: round2(Number(r.price_at_moment) || 0),
    stock: Math.max(0, Math.trunc(Number(r.stock) || 0)),
  }));
  const units = lines.reduce((sum, l) => sum + l.quantity, 0);
  const total = round2(lines.reduce((sum, l) => sum + l.quantity * l.price, 0));
  return { version, orderId, payment, lines, units, total };
}

async function addVariant(variantId: string, user: any): Promise<void> {
  const local = await findLocalVariantById(variantId);
  if (!local) throw new ShowroomCartError('Ese artículo no está en el inventario.', 404);
  const { payment } = await readRow();
  const prices = await tnPricesForLocalVariant(local);
  const price = payment === 'card' ? prices.priceCard : prices.priceTransfer;
  if (price == null) {
    throw new ShowroomCartError(
      `${local.productName || local.sku} no tiene precio en Tienda Nube. No se puede sumar al pedido.`
    );
  }
  const orderId = await ensureOrder(user);
  const line = await get(`SELECT id FROM order_items WHERE order_id = ? AND variant_id = ? LIMIT 1`, [
    orderId,
    variantId,
  ]);
  if (line?.id) {
    await execute(`UPDATE order_items SET quantity = quantity + 1, price_at_moment = ? WHERE id = ?`, [price, line.id]);
  } else {
    await execute(
      `INSERT INTO order_items (id, order_id, variant_id, quantity, picked, price_at_moment, sell_as_pack, despacho_id)
       VALUES (?, ?, ?, 1, 0, ?, 0, NULL)`,
      [uuidv4(), orderId, variantId, price]
    );
  }
  await recalcTotal(orderId);
  await bump();
}

/** Escanea un EAN (o suma una variante puntual): devuelve el artículo para mostrar y el carrito. */
export function scanIntoShowroomCart(
  input: { code?: string; variantId?: string },
  user: any
): Promise<{ item: ShowroomPriceItem; cart: ShowroomCart }> {
  return exclusive(async () => {
    const code = String(input.code || '').trim();
    const variantId = String(input.variantId || '').trim();
    if (!code && !variantId) throw new ShowroomCartError('Falta el código.');
    const item = await lookupShowroomPriceByCode(code, variantId ? { variantId } : undefined);
    const matchedId = item?.matchedVariant?.variantId;
    if (!item || !matchedId) {
      throw new ShowroomCartError(`El código ${code} no está en el inventario.`, 404);
    }
    await addVariant(matchedId, user);
    return { item, cart: await getShowroomCart() };
  });
}

export function setShowroomCartQuantity(lineId: string, quantity: number): Promise<ShowroomCart> {
  return exclusive(async () => {
    const orderId = await openOrderId();
    if (!orderId) throw new ShowroomCartError('No hay un pedido abierto.', 404);
    const qty = Math.max(0, Math.floor(Number(quantity) || 0));
    if (qty === 0) {
      await execute(`DELETE FROM order_items WHERE id = ? AND order_id = ?`, [lineId, orderId]);
    } else {
      await execute(`UPDATE order_items SET quantity = ? WHERE id = ? AND order_id = ?`, [qty, lineId, orderId]);
    }
    await recalcTotal(orderId);
    await bump();
    return getShowroomCart();
  });
}

/** Cambia transferencia / tarjeta y vuelve a poner el precio de Tienda Nube a cada línea. */
export function setShowroomCartPayment(payment: ShowroomPayment): Promise<ShowroomCart> {
  return exclusive(async () => {
    const orderId = await openOrderId();
    if (orderId) {
      const lines = (await query(`SELECT id, variant_id FROM order_items WHERE order_id = ?`, [orderId])) as any[];
      for (const line of lines) {
        const local = await findLocalVariantById(String(line.variant_id));
        if (!local) continue;
        const prices = await tnPricesForLocalVariant(local);
        const price = payment === 'card' ? prices.priceCard : prices.priceTransfer;
        if (price != null) await execute(`UPDATE order_items SET price_at_moment = ? WHERE id = ?`, [price, line.id]);
      }
      await recalcTotal(orderId);
      await execute(`UPDATE orders SET notes = ? WHERE id = ?`, [`Showroom · ${paymentLabel(payment)}`, orderId]);
    }
    await bump({ payment });
    return getShowroomCart();
  });
}

/** Cierra la venta: queda Controlado y pagado, descuenta stock y se puede facturar desde Pedidos. */
export function closeShowroomCart(user: any): Promise<{ orderId: string; total: number; cart: ShowroomCart }> {
  return exclusive(async () => {
    const orderId = await openOrderId();
    if (!orderId) throw new ShowroomCartError('No hay un pedido abierto.', 404);
    const lines = (await query(
      `SELECT id, variant_id, quantity, price_at_moment FROM order_items WHERE order_id = ?`,
      [orderId]
    )) as any[];
    if (!lines.length) throw new ShowroomCartError('El pedido está vacío.');
    const { payment } = await readRow();

    // Asignar despachos (más viejos primero), partiendo la línea si hace falta.
    for (const line of lines) {
      const qty = Math.max(0, Number(line.quantity) || 0);
      const allocations = (await allocateOldestDespachosForVariant(String(line.variant_id), qty)).filter(
        (a) => a.quantity > 0
      );
      if (allocations.length <= 1) {
        await execute(`UPDATE order_items SET despacho_id = ? WHERE id = ?`, [allocations[0]?.despachoId ?? null, line.id]);
        continue;
      }
      await execute(`DELETE FROM order_items WHERE id = ?`, [line.id]);
      for (const alloc of allocations) {
        await execute(
          `INSERT INTO order_items (id, order_id, variant_id, quantity, picked, price_at_moment, sell_as_pack, despacho_id)
           VALUES (?, ?, ?, ?, 0, ?, 0, ?)`,
          [uuidv4(), orderId, line.variant_id, alloc.quantity, line.price_at_moment, alloc.despachoId]
        );
      }
    }

    await execute(`UPDATE order_items SET picked = quantity WHERE order_id = ?`, [orderId]);
    await recalcTotal(orderId);
    await execute(
      `UPDATE orders SET status = 'Controlado', payment_status = 'pagado', picked_by = COALESCE(picked_by, ?), notes = ?
       WHERE id = ?`,
      [user?.id ?? null, `Showroom · ${paymentLabel(payment)}`, orderId]
    );
    await syncWholesaleOrderStock(orderId, { previousStatus: 'Borrador' });
    const order = await get(`SELECT total FROM orders WHERE id = ?`, [orderId]);
    await bump({ orderId: null });
    return { orderId, total: round2(Number(order?.total) || 0), cart: await getShowroomCart() };
  });
}

/** Descarta el pedido abierto (lo borra; era un Borrador). */
export function discardShowroomCart(): Promise<ShowroomCart> {
  return exclusive(async () => {
    const orderId = await openOrderId();
    if (orderId) {
      await releaseWholesaleStock(orderId, 'delete').catch(() => undefined);
      await execute(`DELETE FROM orders WHERE id = ? AND status = 'Borrador'`, [orderId]);
      await forgetWholesaleOrder(orderId).catch(() => undefined);
    }
    await bump({ orderId: null });
    return getShowroomCart();
  });
}
