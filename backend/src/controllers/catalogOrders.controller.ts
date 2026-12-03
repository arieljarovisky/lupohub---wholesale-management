import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { execute, get, query } from '../database/db';
import { Order } from '../types';
import { todayYmdArgentina } from '../utils/argentinaDate';
import { notifyOrderCreated, persistNewWholesaleOrder } from './orders.controller';

/**
 * Pedidos que llegan del catálogo mayorista (catalogo.lupo.ar), servidor a servidor.
 * Usa la misma clave que el stock (header `x-api-key` = CATALOG_STOCK_API_KEY).
 *
 * POST /api/catalog-orders
 * {
 *   externalId: "token del pedido en el catálogo" (idempotencia),
 *   customer: { username, name, local, phone, email, provincia },
 *   notes: "texto libre",
 *   items: [{ variantId?, sku, colorCode, colorName, size, quantity, price, name }]
 * }
 *
 * El pedido queda en "Pendiente confirmación admin" para que lo revisen antes de prepararlo.
 * El cliente se busca por teléfono, email o nombre; si no existe se da de alta.
 */

const ORDER_STATUS = 'Pendiente confirmación admin';

function phoneKey(value: unknown): string {
  const digits = String(value ?? '').replace(/\D/g, '');
  // Últimos 10 dígitos: "5491155556666", "1155556666" y "+54 9 11 5555-6666" son el mismo número.
  return digits.length >= 8 ? digits.slice(-10) : '';
}

function clean(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

type CatalogCustomer = {
  username: string;
  name: string;
  local: string;
  phone: string;
  email: string;
  provincia: string;
};

async function findOrCreateCustomer(c: CatalogCustomer): Promise<{ id: string; created: boolean }> {
  const phone = phoneKey(c.phone);
  if (phone) {
    const rows = (await query(
      `SELECT id, phone FROM customers WHERE phone IS NOT NULL AND phone <> ''`
    )) as any[];
    const hit = (rows || []).find((r) => phoneKey(r.phone) === phone);
    if (hit) return { id: hit.id, created: false };
  }
  if (c.email) {
    const hit = await get(`SELECT id FROM customers WHERE LOWER(TRIM(email)) = ? LIMIT 1`, [c.email.toLowerCase()]);
    if (hit?.id) return { id: hit.id, created: false };
  }
  for (const ref of [c.local, c.name]) {
    const lower = ref.toLowerCase();
    if (lower.length < 4) continue;
    const hit = await get(
      `SELECT id FROM customers
        WHERE LOWER(TRIM(COALESCE(business_name,''))) = ? OR LOWER(TRIM(COALESCE(name,''))) = ?
        LIMIT 1`,
      [lower, lower]
    );
    if (hit?.id) return { id: hit.id, created: false };
  }

  const id = uuidv4();
  const name = c.name || c.local || c.username || 'Cliente catálogo web';
  await execute(
    `INSERT INTO customers (id, seller_id, name, business_name, email, city, phone) VALUES (?, NULL, ?, ?, ?, ?, ?)`,
    [id, name, c.local || null, c.email || null, c.provincia || null, c.phone || null]
  );
  return { id, created: true };
}

export const createCatalogOrder = async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const externalId = clean(body.externalId, 36).replace(/[^a-zA-Z0-9-]/g, '');
    const rawCustomer = body.customer || {};
    const customer: CatalogCustomer = {
      username: clean(rawCustomer.username, 80),
      name: clean(rawCustomer.name, 160),
      local: clean(rawCustomer.local, 160),
      phone: clean(rawCustomer.phone, 40),
      email: clean(rawCustomer.email, 160),
      provincia: clean(rawCustomer.provincia, 100),
    };
    if (!customer.username && !customer.name && !customer.phone) {
      return res.status(400).json({ message: 'Faltan los datos del cliente' });
    }
    const rawItems = Array.isArray(body.items) ? body.items.slice(0, 300) : [];
    const items = rawItems
      .map((it: any) => {
        const quantity = Math.max(0, Math.min(99999, Math.floor(Number(it?.quantity) || 0)));
        const price = Number(it?.price);
        return {
          variantId: clean(it?.variantId, 36) || undefined,
          sku: clean(it?.sku, 60),
          colorCode: clean(it?.colorCode, 40),
          sizeCode: clean(it?.size, 40),
          quantity,
          priceAtMoment: Number.isFinite(price) && price > 0 ? Math.round(price * 100) / 100 : 0,
        };
      })
      .filter((it: any) => it.quantity > 0 && (it.variantId || it.sku));
    if (!items.length) return res.status(400).json({ message: 'El pedido no tiene artículos' });

    if (externalId) {
      const existing = await get(`SELECT id, status, total FROM orders WHERE id = ? LIMIT 1`, [externalId]);
      if (existing?.id) {
        return res.json({ id: existing.id, status: existing.status, total: Number(existing.total) || 0, duplicate: true });
      }
    }

    const { id: customerId, created: customerCreated } = await findOrCreateCustomer(customer);

    const who = customer.local || customer.name || customer.username;
    const userNote = clean(body.notes, 160);
    const notes = [`Catálogo web (${customer.username || who})`, userNote].filter(Boolean).join(' · ');

    const order = {
      customerId,
      date: todayYmdArgentina(),
      status: ORDER_STATUS,
      notes,
      items,
    } as unknown as Order;

    const created = await persistNewWholesaleOrder(order, null, externalId || undefined);
    // Para las alertas cuenta como pedido de cliente ("notificar pedidos de clientes").
    notifyOrderCreated({ ...created, createdByRole: 'CUSTOMER', createdByName: 'Catálogo web' });
    res.status(201).json({
      id: created.id,
      status: created.status,
      total: created.total,
      customerId,
      customerCreated,
      warnings: created.warnings || created.despachoWarnings || [],
    });
  } catch (err: any) {
    const code = err?.statusCode;
    if (code === 400) return res.status(422).json({ message: err.message || 'Pedido inválido' });
    console.error('createCatalogOrder', err);
    res.status(500).json({ message: 'No se pudo cargar el pedido' });
  }
};
