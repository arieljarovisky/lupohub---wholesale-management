import { Request, Response } from 'express';
import { tryYmdArgentina } from '../utils/argentinaDate';
import { query, execute, get } from '../database/db';
import { v4 as uuidv4 } from 'uuid';
import * as XLSX from 'xlsx';
import {
  allocatePayment,
  getInvoicesOutstanding,
  getOrdersOutstanding,
  getPaymentAllocationLinksByPaymentIds,
  previewPaymentAllocation,
  relinkPaymentToInvoices,
  syncAllOrderPaymentStatusForCustomer,
  syncOrderPaymentStatus,
  validateOrdersForPayment,
  type PaymentAllocationResult
} from '../services/orderPaymentBalance.service';
import {
  findOrCreatePaymentFromImportedReceipt,
  findExistingPaymentIdForImportedEntry,
  getImportedReceiptEntry,
  getPaymentAllocationIds,
} from '../services/importedReceiptPayment.service';
import { allocateNextReceiptNumber, peekNextReceiptNumber } from '../services/receiptSequence.service';

const PAYMENT_METHODS = ['transferencia', 'echeq', 'efectivo', 'deposito'] as const;
type PaymentMethodValue = (typeof PAYMENT_METHODS)[number];

function normalizePaymentMethod(v: unknown): PaymentMethodValue | null {
  const raw = String(v ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!raw) return null;
  if (raw === 'transferencia' || raw === 'transfer' || raw === 'transf') return 'transferencia';
  if (raw === 'echeq' || raw === 'e-cheq' || raw === 'e cheq' || raw === 'cheque electronico') return 'echeq';
  if (raw === 'efectivo' || raw === 'cash') return 'efectivo';
  if (raw === 'deposito' || raw === 'dep') return 'deposito';
  return null;
}

function formatAllocationNote(
  alloc: PaymentAllocationResult,
  paymentAmount: number
): string | undefined {
  const allTargets = [
    ...alloc.invoiceAllocations.map((a) => ({ kind: 'factura' as const, ...a })),
    ...alloc.orderAllocations.map((a) => ({ kind: 'pedido' as const, ...a }))
  ];
  const parts: string[] = [];
  if (alloc.invoiceAllocations.length > 1) {
    parts.push(
      `Repartido en ${alloc.invoiceAllocations.length} facturas ($${alloc.appliedTotal.toLocaleString('es-AR')}).`
    );
  } else if (alloc.orderAllocations.length > 1 && alloc.invoiceAllocations.length === 0) {
    parts.push(
      `Repartido en ${alloc.orderAllocations.length} pedidos ($${alloc.appliedTotal.toLocaleString('es-AR')}).`
    );
  } else if (alloc.invoiceAllocations.length === 1 && alloc.orderAllocations.length === 0) {
    if (alloc.invoiceAllocations[0].outstandingAfter <= 0.01) {
      parts.push('Factura cobrada en su totalidad.');
    }
  } else if (alloc.orderAllocations.length === 1 && alloc.invoiceAllocations.length === 0) {
    if (alloc.orderAllocations[0].outstandingAfter <= 0.01) {
      parts.push('Pedido cobrado en su totalidad.');
    }
  }
  const withBalance = allTargets.filter((a) => a.outstandingAfter > 0.01);
  if (withBalance.length === 1 && parts.length === 0) {
    parts.push(
      `Queda pendiente $${withBalance[0].outstandingAfter.toLocaleString('es-AR')} en un ${withBalance[0].kind}.`
    );
  } else if (withBalance.length > 1) {
    const sum = withBalance.reduce((s, a) => s + a.outstandingAfter, 0);
    parts.push(`Queda pendiente $${sum.toLocaleString('es-AR')} en ${withBalance.length} comprobantes.`);
  }
  if (alloc.remainingUnallocated > 0.01) {
    parts.push(
      `Del recibo sobran $${alloc.remainingUnallocated.toLocaleString('es-AR')} sin imputar a lo elegido.`
    );
  }
  if (parts.length === 0 && alloc.appliedTotal + 0.01 < paymentAmount) {
    return `Imputados $${alloc.appliedTotal.toLocaleString('es-AR')}.`;
  }
  return parts.length ? parts.join(' ') : undefined;
}

const canManagePayments = (role?: string) =>
  role === 'ADMIN' || role === 'SELLER' || role === 'WAREHOUSE' || role === 'DEPOSITO';

let paymentInvoicesTableReady: boolean | null = null;
let paymentOrdersTableReady: boolean | null = null;
let paymentInvoiceRefsTableReady: boolean | null = null;
async function ensurePaymentInvoicesTable(): Promise<boolean> {
  if (paymentInvoicesTableReady === true) return true;
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS payment_invoices (
        payment_id VARCHAR(36) NOT NULL,
        invoice_id VARCHAR(36) NOT NULL,
        amount_applied DECIMAL(12,2) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (payment_id, invoice_id),
        INDEX idx_payment_invoices_invoice (invoice_id),
        CONSTRAINT fk_payment_invoices_payment
          FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE,
        CONSTRAINT fk_payment_invoices_invoice
          FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE
      )
    `);
    await execute(`
      INSERT IGNORE INTO payment_invoices (payment_id, invoice_id)
      SELECT p.id, p.invoice_id
      FROM payments p
      WHERE p.invoice_id IS NOT NULL AND TRIM(p.invoice_id) <> ''
    `);
    paymentInvoicesTableReady = true;
    return true;
  } catch (e: any) {
    console.error('[payments] ensurePaymentInvoicesTable:', e?.message || e);
    paymentInvoicesTableReady = false;
    return false;
  }
}

async function ensurePaymentOrdersTable(): Promise<boolean> {
  if (paymentOrdersTableReady === true) return true;
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS payment_orders (
        payment_id VARCHAR(36) NOT NULL,
        order_id VARCHAR(36) NOT NULL,
        amount_applied DECIMAL(12,2) NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (payment_id, order_id),
        INDEX idx_payment_orders_order (order_id),
        CONSTRAINT fk_payment_orders_payment
          FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE,
        CONSTRAINT fk_payment_orders_order
          FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
      )
    `);
    await execute(`
      INSERT IGNORE INTO payment_orders (payment_id, order_id, amount_applied)
      SELECT p.id, p.order_id, ROUND(COALESCE(p.amount, 0), 2)
      FROM payments p
      WHERE p.order_id IS NOT NULL AND TRIM(p.order_id) <> ''
        AND (p.invoice_id IS NULL OR TRIM(p.invoice_id) = '')
        AND NOT EXISTS (SELECT 1 FROM payment_invoices pi WHERE pi.payment_id = p.id)
    `);
    paymentOrdersTableReady = true;
    return true;
  } catch (e: any) {
    console.error('[payments] ensurePaymentOrdersTable:', e?.message || e);
    paymentOrdersTableReady = false;
    return false;
  }
}

async function ensurePaymentInvoiceRefsTable(): Promise<boolean> {
  if (paymentInvoiceRefsTableReady === true) return true;
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS payment_invoice_refs (
        payment_id VARCHAR(36) NOT NULL,
        invoice_ref VARCHAR(255) NOT NULL,
        source VARCHAR(40) NOT NULL DEFAULT 'IMPORTED',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (payment_id, invoice_ref),
        INDEX idx_payment_invoice_refs_ref (invoice_ref),
        CONSTRAINT fk_payment_invoice_refs_payment
          FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
      )
    `);
    paymentInvoiceRefsTableReady = true;
    return true;
  } catch (e: any) {
    console.error('[payments] ensurePaymentInvoiceRefsTable:', e?.message || e);
    paymentInvoiceRefsTableReady = false;
    return false;
  }
}

/** Listar pagos con filtros opcionales (cliente, factura, pedido, desde/hasta). */
export const listPayments = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const paymentInvoicesEnabled = await ensurePaymentInvoicesTable();
    const paymentOrdersEnabled = await ensurePaymentOrdersTable();
    const paymentInvoiceRefsEnabled = await ensurePaymentInvoiceRefsTable();
    const { customerId, invoiceId, orderId, desde, hasta, province } = req.query as any;
    const where: string[] = [];
    const params: any[] = [];
    if (customerId) { where.push('p.customer_id = ?'); params.push(customerId); }
    if (invoiceId && paymentInvoicesEnabled) {
      where.push(`(
        p.invoice_id = ?
        OR EXISTS (
          SELECT 1
          FROM payment_invoices pi2
          WHERE pi2.payment_id = p.id AND pi2.invoice_id = ?
        )
      )`);
      params.push(invoiceId, invoiceId);
    } else if (invoiceId) {
      where.push('p.invoice_id = ?');
      params.push(invoiceId);
    }
    if (orderId) {
      where.push(`(
        p.order_id = ?
        ${paymentOrdersEnabled ? `OR EXISTS (
          SELECT 1 FROM payment_orders po2 WHERE po2.payment_id = p.id AND po2.order_id = ?
        )` : ''}
      )`);
      params.push(orderId);
      if (paymentOrdersEnabled) params.push(orderId);
    }
    if (desde) { where.push('p.date >= ?'); params.push(desde); }
    if (hasta) { where.push('p.date <= ?'); params.push(hasta); }
    if (province && String(province).trim()) {
      where.push('LOWER(COALESCE(c.city, \'\')) LIKE ?');
      params.push(`%${String(province).trim().toLowerCase()}%`);
    }

    // Para SELLER: solo pagos de clientes asignados a ese vendedor
    if (user.role === 'SELLER') {
      where.push('c.seller_id = ?');
      params.push(user.id);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await query(
      paymentInvoicesEnabled
        ? `
      SELECT
        p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id,
        p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
        c.business_name AS customer_business_name, c.name AS customer_name,
        u.name AS seller_name,
        i.punto_venta AS invoice_punto_venta, i.cbte_tipo AS invoice_cbte_tipo, i.cbte_desde AS invoice_cbte_desde,
        GROUP_CONCAT(DISTINCT pi.invoice_id) AS invoice_ids,
        ${paymentOrdersEnabled ? `GROUP_CONCAT(DISTINCT po.order_id) AS order_ids` : `NULL AS order_ids`},
        ${paymentInvoiceRefsEnabled ? `GROUP_CONCAT(DISTINCT pir.invoice_ref) AS invoice_refs` : `NULL AS invoice_refs`}
      FROM payments p
      JOIN customers c ON c.id = p.customer_id
      LEFT JOIN users u ON u.id = p.seller_id
      LEFT JOIN invoices i ON i.id = p.invoice_id
      LEFT JOIN payment_invoices pi ON pi.payment_id = p.id
      ${paymentOrdersEnabled ? `LEFT JOIN payment_orders po ON po.payment_id = p.id` : ``}
      ${paymentInvoiceRefsEnabled ? `LEFT JOIN payment_invoice_refs pir ON pir.payment_id = p.id` : ``}
      ${whereSql}
      GROUP BY p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id,
               p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
               c.business_name, c.name, u.name,
               i.punto_venta, i.cbte_tipo, i.cbte_desde
      ORDER BY p.created_at DESC, p.date DESC
      `
        : `
      SELECT
        p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id,
        p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
        c.business_name AS customer_business_name, c.name AS customer_name,
        u.name AS seller_name,
        i.punto_venta AS invoice_punto_venta, i.cbte_tipo AS invoice_cbte_tipo, i.cbte_desde AS invoice_cbte_desde,
        NULL AS invoice_ids,
        ${paymentInvoiceRefsEnabled ? `(SELECT GROUP_CONCAT(DISTINCT pir.invoice_ref) FROM payment_invoice_refs pir WHERE pir.payment_id = p.id) AS invoice_refs` : `NULL AS invoice_refs`}
      FROM payments p
      JOIN customers c ON c.id = p.customer_id
      LEFT JOIN users u ON u.id = p.seller_id
      LEFT JOIN invoices i ON i.id = p.invoice_id
      ${whereSql}
      ORDER BY p.created_at DESC, p.date DESC
      `,
      params
    );
    const systemPayments = (rows || []).map((r: any) => ({
      id: r.id,
      customerId: r.customer_id,
      sellerId: r.seller_id ?? undefined,
      sellerName: r.seller_name ?? undefined,
      orderId: r.order_id ?? undefined,
      orderIds: String(r.order_ids || r.order_id || '')
        .split(',')
        .map((x: string) => x.trim())
        .filter(Boolean),
      invoiceId: r.invoice_id ?? undefined,
      invoiceIds: Array.from(new Set([
        ...String(r.invoice_ids || r.invoice_id || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean),
        ...String(r.invoice_refs || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean),
      ])),
      receiptNumber: r.receipt_number,
      date: r.date,
      amount: Number(r.amount) || 0,
      retentionAmount: Number(r.retention_amount) || 0,
      notes: r.notes ?? undefined,
      paymentMethod: r.payment_method ?? undefined,
      createdAt: r.created_at,
      customerBusinessName: r.customer_business_name ?? r.customer_name ?? '',
      invoice: r.invoice_id ? {
        puntoVta: r.invoice_punto_venta ?? undefined,
        cbteTipo: r.invoice_cbte_tipo ?? undefined,
        cbteDesde: r.invoice_cbte_desde ?? undefined
      } : undefined,
      invoiceLinks: [] as Array<{
        invoiceId: string;
        label: string;
        amountApplied: number;
        invoiceOutstanding: number;
      }>,
      orderLinks: [] as Array<{
        orderId: string;
        label: string;
        amountApplied: number;
        orderOutstanding: number;
      }>
    }));

    try {
      const linksByPayment = await getPaymentAllocationLinksByPaymentIds(
        systemPayments.map((p) => p.id)
      );
      for (const p of systemPayments) {
        const links = linksByPayment.get(p.id);
        if (!links) continue;
        p.invoiceLinks = links.invoiceLinks;
        p.orderLinks = links.orderLinks;
        if (links.invoiceLinks.length > 0) {
          p.invoiceIds = Array.from(
            new Set([
              ...p.invoiceIds,
              ...links.invoiceLinks.map((l) => l.invoiceId)
            ])
          );
        }
        if (links.orderLinks.length > 0) {
          p.orderIds = Array.from(
            new Set([
              ...p.orderIds,
              ...links.orderLinks.map((l) => l.orderId)
            ])
          );
        }
      }
    } catch (enrichErr: any) {
      console.warn('listPayments allocation links:', enrichErr?.message || enrichErr);
    }

    // Integrar recibos importados desde Tango/Multimedias como parte del mismo "sistema".
    // Se omiten si ya existe pago equivalente en tabla payments (fecha + nro + importe).
    const includeImportedReceipts = !invoiceId && !orderId;
    if (!includeImportedReceipts) {
      return res.json(systemPayments);
    }

    const mmWhere: string[] = [`UPPER(TRIM(COALESCE(e.tipo, ''))) LIKE 'REC%'`];
    const mmParams: any[] = [];
    if (customerId) { mmWhere.push('e.customer_id = ?'); mmParams.push(customerId); }
    if (user.role === 'SELLER') {
      mmWhere.push('c.seller_id = ?');
      mmParams.push(user.id);
    }

    const importedRows = await query(
      `
      SELECT
        e.customer_id,
        e.line_order,
        e.line_date,
        e.numero,
        e.importe,
        e.detalle,
        c.business_name AS customer_business_name,
        c.name AS customer_name,
        c.seller_id,
        u.name AS seller_name
      FROM customer_multimedia_entries e
      JOIN customers c ON c.id = e.customer_id
      LEFT JOIN users u ON u.id = c.seller_id
      WHERE ${mmWhere.join(' AND ')}
      ORDER BY e.line_date DESC, e.line_order DESC
      `,
      mmParams
    ) as any[];

    const parseMoney = (v: any): number => {
      if (v == null) return 0;
      if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
      const s = String(v).trim().replace(/\s/g, '').replace(/\$/g, '');
      if (!s) return 0;
      const hasComma = s.includes(',');
      const hasDot = s.includes('.');
      if (hasComma && hasDot) {
        const n = Number(s.replace(/\./g, '').replace(',', '.'));
        return Number.isFinite(n) ? n : 0;
      }
      if (hasComma) {
        const n = Number(s.replace(',', '.'));
        return Number.isFinite(n) ? n : 0;
      }
      const n = Number(s);
      return Number.isFinite(n) ? n : 0;
    };
    const normalizeDate = (v: any) => {
      if (typeof v === 'string') {
        const raw = v.trim();
        const m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m) {
          const dd = m[1].padStart(2, '0');
          const mm = m[2].padStart(2, '0');
          const yyyy = m[3];
          return `${yyyy}-${mm}-${dd}`;
        }
      }
      return tryYmdArgentina(v) ?? String(v || '').slice(0, 10);
    };
    const normalizeNumber = (v: any) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const normalizeAmount = (v: any) => parseMoney(v).toFixed(2);

    const existingKeys = new Set(
      systemPayments.map((p) => [
        normalizeDate(p.date),
        normalizeNumber(p.receiptNumber),
        normalizeAmount(p.amount),
        p.customerId
      ].join('|'))
    );

    const importedAsPayments = importedRows
      .filter((r) => {
        const d = normalizeDate(r.line_date);
        if (desde && d < String(desde)) return false;
        if (hasta && d > String(hasta)) return false;
        const key = [
          d,
          normalizeNumber(r.numero),
          normalizeAmount(r.importe),
          r.customer_id
        ].join('|');
        if (existingKeys.has(key)) return false;
        existingKeys.add(key);
        return true;
      })
      .map((r) => ({
        id: `mm-${r.customer_id}-${String(r.line_order ?? 'x')}-${normalizeDate(r.line_date)}-${normalizeNumber(r.numero)}`,
        customerId: r.customer_id,
        source: 'imported',
        importedLineOrder: Number(r.line_order) || 0,
        sellerId: r.seller_id ?? undefined,
        sellerName: r.seller_name ?? undefined,
        orderId: undefined,
        invoiceId: undefined,
        receiptNumber: String(r.numero || ''),
        date: normalizeDate(r.line_date),
        amount: parseMoney(r.importe),
        notes: r.detalle ? `Importado Tango: ${r.detalle}` : 'Importado Tango',
        createdAt: undefined,
        customerBusinessName: r.customer_business_name ?? r.customer_name ?? '',
        invoice: undefined
      }));

    const allPayments = [...systemPayments, ...importedAsPayments].sort((a, b) => {
      const ca = a.createdAt ? (new Date(a.createdAt).getTime() || 0) : 0;
      const cb = b.createdAt ? (new Date(b.createdAt).getTime() || 0) : 0;
      if (cb !== ca) return cb - ca;
      const da = new Date(a.date).getTime() || 0;
      const db = new Date(b.date).getTime() || 0;
      return db - da;
    });

    res.json(allPayments);
  } catch (e: any) {
    console.error('listPayments:', e);
    res.status(500).json({ message: 'Error listando pagos', detail: e?.message });
  }
};

/** Editar fecha de un recibo histórico importado (customer_multimedia_entries tipo REC*). */
export const updateImportedPaymentDate = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const customerId = String(req.body?.customerId || '').trim();
    const importedLineOrder = Number(req.body?.importedLineOrder);
    const nextDate = String(req.body?.date || '').trim();

    if (!customerId) return res.status(400).json({ message: 'Falta customerId' });
    if (!Number.isFinite(importedLineOrder) || importedLineOrder <= 0) {
      return res.status(400).json({ message: 'Falta importedLineOrder válido' });
    }
    if (!nextDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      return res.status(400).json({ message: 'Fecha inválida. Formato esperado: YYYY-MM-DD' });
    }

    const cust = await get('SELECT id, seller_id FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cust) return res.status(404).json({ message: 'Cliente no encontrado' });
    if (user.role === 'SELLER' && cust.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés editar recibos de tus clientes' });
    }

    const entry = await get(
      `SELECT customer_id, line_order, tipo
       FROM customer_multimedia_entries
       WHERE customer_id = ? AND line_order = ?
       LIMIT 1`,
      [customerId, importedLineOrder]
    );
    if (!entry) return res.status(404).json({ message: 'Recibo importado no encontrado' });
    if (!String(entry.tipo || '').trim().toUpperCase().startsWith('REC')) {
      return res.status(400).json({ message: 'La línea indicada no es un recibo importado' });
    }

    await execute(
      `UPDATE customer_multimedia_entries
       SET line_date = ?
       WHERE customer_id = ? AND line_order = ?`,
      [nextDate, customerId, importedLineOrder]
    );

    return res.json({ ok: true, customerId, importedLineOrder, date: nextDate });
  } catch (e: any) {
    console.error('updateImportedPaymentDate:', e);
    return res.status(500).json({ message: 'Error actualizando fecha del recibo importado', detail: e?.message });
  }
};

/** Elimina un recibo del sistema o una línea REC importada de Tango. */
export const deletePayment = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const routeId = String(req.params?.id || '').trim();
    const customerId = String(req.body?.customerId || '').trim();
    const importedLineOrder = Number(req.body?.importedLineOrder);

    if (routeId.startsWith('mm-') || (Number.isFinite(importedLineOrder) && importedLineOrder > 0)) {
      if (!customerId || !Number.isFinite(importedLineOrder) || importedLineOrder <= 0) {
        return res.status(400).json({
          message: 'Para un recibo importado de Tango indicá customerId e importedLineOrder',
        });
      }
      const cust = (await get('SELECT id, seller_id FROM customers WHERE id = ? LIMIT 1', [
        customerId,
      ])) as { id: string; seller_id?: string } | undefined;
      if (!cust) return res.status(404).json({ message: 'Cliente no encontrado' });
      if (user.role === 'SELLER' && cust.seller_id !== user.id) {
        return res.status(403).json({ message: 'Solo podés eliminar recibos de tus clientes' });
      }
      const entry = await getImportedReceiptEntry(customerId, importedLineOrder);
      if (!entry) return res.status(404).json({ message: 'Recibo importado no encontrado' });

      const linkedPaymentId = await findExistingPaymentIdForImportedEntry(entry);
      if (linkedPaymentId) {
        const orderRows = (await query(
          `SELECT DISTINCT COALESCE(i.order_id, po.order_id, p.order_id) AS order_id
           FROM payments p
           LEFT JOIN payment_invoices pi ON pi.payment_id = p.id
           LEFT JOIN payment_orders po ON po.payment_id = p.id
           LEFT JOIN invoices i ON i.id = COALESCE(pi.invoice_id, p.invoice_id)
           WHERE p.id = ?
             AND COALESCE(i.order_id, po.order_id, p.order_id) IS NOT NULL`,
          [linkedPaymentId]
        )) as Array<{ order_id: string }>;
        await execute('DELETE FROM payment_invoices WHERE payment_id = ?', [linkedPaymentId]);
        try {
          await execute('DELETE FROM payment_orders WHERE payment_id = ?', [linkedPaymentId]);
        } catch {
          /* tabla opcional */
        }
        try {
          await execute('DELETE FROM payment_invoice_refs WHERE payment_id = ?', [linkedPaymentId]);
        } catch {
          /* tabla opcional */
        }
        await execute('DELETE FROM payments WHERE id = ?', [linkedPaymentId]);
        for (const r of orderRows) {
          if (r.order_id) await syncOrderPaymentStatus(r.order_id);
        }
      }

      await execute(
        `DELETE FROM customer_multimedia_entries WHERE customer_id = ? AND line_order = ?`,
        [customerId, importedLineOrder]
      );
      await syncAllOrderPaymentStatusForCustomer(customerId);
      return res.json({ ok: true, customerId, importedLineOrder });
    }

    const paymentId = routeId;
    if (!paymentId) return res.status(400).json({ message: 'ID de recibo requerido' });

    const payment = (await get(
      `SELECT p.id, p.customer_id, c.seller_id
       FROM payments p
       JOIN customers c ON c.id = p.customer_id
       WHERE p.id = ?`,
      [paymentId]
    )) as { id: string; customer_id: string; seller_id?: string } | undefined;
    if (!payment) return res.status(404).json({ message: 'Recibo no encontrado' });
    if (user.role === 'SELLER' && payment.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés eliminar recibos de tus clientes' });
    }

    const orderRows = (await query(
      `SELECT DISTINCT COALESCE(i.order_id, po.order_id, p.order_id) AS order_id
       FROM payments p
       LEFT JOIN payment_invoices pi ON pi.payment_id = p.id
       LEFT JOIN payment_orders po ON po.payment_id = p.id
       LEFT JOIN invoices i ON i.id = COALESCE(pi.invoice_id, p.invoice_id)
       WHERE p.id = ?
         AND COALESCE(i.order_id, po.order_id, p.order_id) IS NOT NULL`,
      [paymentId]
    )) as Array<{ order_id: string }>;

    await execute('DELETE FROM payment_invoices WHERE payment_id = ?', [paymentId]);
    try {
      await execute('DELETE FROM payment_orders WHERE payment_id = ?', [paymentId]);
    } catch {
      /* tabla opcional */
    }
    try {
      await execute('DELETE FROM payment_invoice_refs WHERE payment_id = ?', [paymentId]);
    } catch {
      /* tabla opcional */
    }
    await execute('DELETE FROM payments WHERE id = ?', [paymentId]);

    const orderIds = new Set(orderRows.map((r) => r.order_id).filter(Boolean));
    for (const oid of orderIds) {
      await syncOrderPaymentStatus(oid);
    }
    await syncAllOrderPaymentStatusForCustomer(payment.customer_id);

    return res.json({ ok: true, id: paymentId });
  } catch (e: any) {
    console.error('deletePayment:', e);
    return res.status(500).json({ message: 'Error eliminando recibo', detail: e?.message });
  }
};

/** Próximo Nº de recibo (no lo consume). */
export const getNextReceiptNumber = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const receiptNumber = await peekNextReceiptNumber();
    return res.json({ receiptNumber });
  } catch (e: any) {
    console.error('getNextReceiptNumber:', e);
    return res.status(500).json({ message: 'Error calculando el próximo recibo', detail: e?.message });
  }
};

/** Crear pago/recibo. El número es siempre el siguiente al último recibo. */
export const createPayment = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const paymentInvoicesEnabled = await ensurePaymentInvoicesTable();
    const paymentOrdersEnabled = await ensurePaymentOrdersTable();
    const paymentInvoiceRefsEnabled = await ensurePaymentInvoiceRefsTable();
    const body = req.body as {
      customerId?: string;
      sellerId?: string | null;
      orderId?: string | null;
      orderIds?: string[];
      invoiceId?: string | null;
      invoiceIds?: string[];
      receiptNumber?: string;
      date?: string;
      amount?: number;
      retentionAmount?: number;
      notes?: string;
      paymentMethod?: string | null;
    };

    const customerId = (body.customerId || '').toString().trim();
    const date = (body.date || '').toString().trim();
    const amount = body.amount != null ? Number(body.amount) : 0;
    const retentionAmountRaw = body.retentionAmount != null ? Number(body.retentionAmount) : 0;
    const paymentMethod = normalizePaymentMethod(body.paymentMethod);

    if (!customerId) return res.status(400).json({ message: 'Falta customerId' });
    if (!date) return res.status(400).json({ message: 'Falta fecha' });
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ message: 'Monto inválido' });
    if (!Number.isFinite(retentionAmountRaw) || retentionAmountRaw < 0) {
      return res.status(400).json({ message: 'Retenciones inválidas' });
    }
    const retentionAmount = Math.round(retentionAmountRaw * 100) / 100;
    if (retentionAmount - amount > 0.009) {
      return res.status(400).json({ message: 'Las retenciones no pueden superar el importe del recibo' });
    }
    if (body.paymentMethod != null && String(body.paymentMethod).trim() && !paymentMethod) {
      return res.status(400).json({
        message: 'Medio de cobro inválido. Usá: transferencia, echeq, efectivo o deposito',
      });
    }

    const cust = await get('SELECT id, seller_id FROM customers WHERE id = ?', [customerId]);
    if (!cust) return res.status(404).json({ message: 'Cliente no encontrado' });
    if (user.role === 'SELLER' && cust.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés cargar pagos para tus clientes' });
    }

    const sellerId = user.role === 'SELLER'
      ? user.id
      : (body.sellerId ? String(body.sellerId).trim() : null);
    const orderId = body.orderId ? String(body.orderId).trim() : null;
    const orderIds: string[] = Array.isArray(body.orderIds)
      ? Array.from(
          new Set(
            (body.orderIds as unknown[])
              .map((x: unknown) => String(x || '').trim())
              .filter((s: string) => s.length > 0)
          )
        )
      : [];
    if (orderId && !orderIds.includes(orderId)) orderIds.unshift(orderId);
    const invoiceId = body.invoiceId ? String(body.invoiceId).trim() : null;
    const invoiceIds: string[] = Array.isArray(body.invoiceIds)
      ? Array.from(
          new Set(
            (body.invoiceIds as unknown[])
              .map((x: unknown) => String(x || '').trim())
              .filter((s: string) => s.length > 0)
          )
        )
      : [];
    const notes = body.notes != null && String(body.notes).trim() ? String(body.notes).trim() : null;

    if (invoiceId && !invoiceIds.includes(invoiceId)) invoiceIds.unshift(invoiceId);
    const systemInvoiceIds = invoiceIds.filter((id: string) => !id.startsWith('mm-fac-'));
    const systemOrderIds = orderIds.filter((id: string) => id && !id.startsWith('mm-'));
    const importedInvoiceRefs = invoiceIds.filter((id: string) => id.startsWith('mm-fac-'));
    const primaryInvoiceId = systemInvoiceIds[0] || null;
    const primaryOrderId = systemOrderIds[0] || orderId || null;

    if (systemInvoiceIds.length > 0) {
      const rows = await query(
        `SELECT i.id, o.customer_id
         FROM invoices i
         JOIN orders o ON o.id = i.order_id
         WHERE i.id IN (${systemInvoiceIds.map(() => '?').join(',')})`,
        systemInvoiceIds
      ) as Array<{ id: string; customer_id: string }>;
      if (rows.length !== systemInvoiceIds.length) {
        return res.status(400).json({ message: 'Hay facturas inválidas en la selección del recibo' });
      }
      const invalidByCustomer = rows.find((r) => r.customer_id !== customerId);
      if (invalidByCustomer) {
        return res.status(400).json({ message: 'Solo podés relacionar facturas del mismo cliente del recibo' });
      }
    }

    try {
      await validateOrdersForPayment(systemOrderIds, customerId);
    } catch (e: any) {
      return res.status(e?.statusCode || 400).json({ message: e.message });
    }

    const receiptNumber = await allocateNextReceiptNumber();
    const receiptStrict = normalizeReceiptNumberStrict(receiptNumber);
    const existing = await get(
      `SELECT id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount, created_at
       FROM payments
       WHERE customer_id = ?
         AND ABS(amount - ?) < 0.01
         AND (
           (receipt_number = ? AND date = ?)
           OR (
             UPPER(
               REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(receipt_number, '-', ''), ' ', ''), '/', ''), '.', ''), '_', '')
             ) = ?
             AND ABS(DATEDIFF(date, ?)) <= 1
           )
         )
       LIMIT 1`,
      [customerId, amount, receiptNumber, date, receiptStrict, date]
    );
    if (existing) {
      const row = existing;
      return res.status(200).json({
        id: row.id,
        customerId: row.customer_id,
        sellerId: row.seller_id ?? undefined,
        orderId: row.order_id ?? undefined,
        invoiceId: row.invoice_id ?? undefined,
        invoiceIds: row.invoice_id ? [row.invoice_id] : [],
        receiptNumber: row.receipt_number,
        date: row.date,
        amount: Number(row.amount) || 0,
        retentionAmount: Number(row.retention_amount) || 0,
        notes: row.notes ?? undefined,
        paymentMethod: row.payment_method ?? undefined,
        createdAt: row.created_at
      });
    }

    const id = uuidv4();
    let allocationResult: PaymentAllocationResult | null = null;
    try {
      await execute(
        `INSERT INTO payments (id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, customerId, sellerId, primaryOrderId, primaryInvoiceId, receiptNumber, date, amount, notes, paymentMethod, retentionAmount]
      );
      let resolvedOrderId = primaryOrderId;
      if (systemInvoiceIds.length > 0) {
        const invRow = (await get('SELECT order_id FROM invoices WHERE id = ? LIMIT 1', [
          systemInvoiceIds[0]
        ])) as { order_id?: string } | undefined;
        if (invRow?.order_id) resolvedOrderId = invRow.order_id;
        if (resolvedOrderId && resolvedOrderId !== primaryOrderId) {
          await execute('UPDATE payments SET order_id = ? WHERE id = ?', [resolvedOrderId, id]);
        }
      }
      if (
        (systemInvoiceIds.length > 0 || systemOrderIds.length > 0) &&
        (paymentInvoicesEnabled || paymentOrdersEnabled)
      ) {
        allocationResult = await allocatePayment(id, amount, systemInvoiceIds, systemOrderIds);
      } else if (resolvedOrderId) {
        await syncOrderPaymentStatus(resolvedOrderId);
      } else {
        await syncAllOrderPaymentStatusForCustomer(customerId);
      }
      if (importedInvoiceRefs.length > 0 && paymentInvoiceRefsEnabled) {
        for (const invRef of importedInvoiceRefs) {
          await execute(
            `INSERT IGNORE INTO payment_invoice_refs (payment_id, invoice_ref, source) VALUES (?, ?, 'IMPORTED')`,
            [id, invRef]
          );
        }
      }
    } catch (e: any) {
      const dup =
        e?.code === 'ER_DUP_ENTRY' || String(e?.message || '').includes('Duplicate entry');
      if (dup) {
        const rowDup = await get(
          `SELECT id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount, created_at
           FROM payments
           WHERE customer_id = ?
             AND ABS(amount - ?) < 0.01
             AND (
               (receipt_number = ? AND date = ?)
               OR (
                 UPPER(
                   REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(receipt_number, '-', ''), ' ', ''), '/', ''), '.', ''), '_', '')
                 ) = ?
                 AND ABS(DATEDIFF(date, ?)) <= 1
               )
             )
           LIMIT 1`,
          [customerId, amount, receiptNumber, date, receiptStrict, date]
        );
        if (rowDup) {
          return res.status(200).json({
            id: rowDup.id,
            customerId: rowDup.customer_id,
            sellerId: rowDup.seller_id ?? undefined,
            orderId: rowDup.order_id ?? undefined,
            invoiceId: rowDup.invoice_id ?? undefined,
            invoiceIds: rowDup.invoice_id ? [rowDup.invoice_id] : [],
            receiptNumber: rowDup.receipt_number,
            date: rowDup.date,
            amount: Number(rowDup.amount) || 0,
            retentionAmount: Number(rowDup.retention_amount) || 0,
            notes: rowDup.notes ?? undefined,
            paymentMethod: rowDup.payment_method ?? undefined,
            createdAt: rowDup.created_at
          });
        }
      }
      throw e;
    }

    const row = await get(
      paymentInvoicesEnabled
        ? `SELECT
         p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id, p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
         GROUP_CONCAT(DISTINCT pi.invoice_id) AS invoice_ids,
         ${paymentOrdersEnabled ? `GROUP_CONCAT(DISTINCT po.order_id) AS order_ids` : `NULL AS order_ids`},
         ${paymentInvoiceRefsEnabled ? `GROUP_CONCAT(DISTINCT pir.invoice_ref) AS invoice_refs` : `NULL AS invoice_refs`}
       FROM payments p
       LEFT JOIN payment_invoices pi ON pi.payment_id = p.id
       ${paymentOrdersEnabled ? `LEFT JOIN payment_orders po ON po.payment_id = p.id` : ``}
       ${paymentInvoiceRefsEnabled ? `LEFT JOIN payment_invoice_refs pir ON pir.payment_id = p.id` : ``}
       WHERE p.id = ?
       GROUP BY p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id, p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at`
        : `SELECT
         p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id, p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
         NULL AS invoice_ids,
         ${paymentInvoiceRefsEnabled ? `(SELECT GROUP_CONCAT(DISTINCT pir.invoice_ref) FROM payment_invoice_refs pir WHERE pir.payment_id = p.id) AS invoice_refs` : `NULL AS invoice_refs`}
       FROM payments p
       WHERE p.id = ?`,
      [id]
    );
    const allocationNote = allocationResult
      ? formatAllocationNote(allocationResult, amount)
      : undefined;

    res.status(201).json({
      id: row.id,
      customerId: row.customer_id,
      sellerId: row.seller_id ?? undefined,
      orderId: row.order_id ?? undefined,
      orderIds: String(row.order_ids || row.order_id || '')
        .split(',')
        .map((x: string) => x.trim())
        .filter(Boolean),
      invoiceId: row.invoice_id ?? undefined,
      invoiceIds: Array.from(new Set([
        ...String(row.invoice_ids || row.invoice_id || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean),
        ...String(row.invoice_refs || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean),
      ])),
      receiptNumber: row.receipt_number,
      date: row.date,
      amount: Number(row.amount) || 0,
      retentionAmount: Number(row.retention_amount) || 0,
      notes: row.notes ?? undefined,
      paymentMethod: row.payment_method ?? undefined,
      createdAt: row.created_at,
      allocationNote,
      invoiceAllocations: allocationResult?.invoiceAllocations ?? [],
      orderAllocations: allocationResult?.orderAllocations ?? []
    });
  } catch (e: any) {
    console.error('createPayment:', e);
    res.status(500).json({ message: 'Error creando pago', detail: e?.message });
  }
};

/** Saldo pendiente por factura (permite varios recibos sobre la misma). */
export const getInvoicesOutstandingHandler = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const raw = String(req.query.invoiceIds || req.query.invoiceId || '').trim();
    const invoiceIds = raw.split(',').map((x) => x.trim()).filter(Boolean);
    const excludePaymentId = String(req.query.excludePaymentId || '').trim() || undefined;
    if (!invoiceIds.length) {
      return res.status(400).json({ message: 'Indicá invoiceIds (separados por coma)' });
    }
    const rows = await getInvoicesOutstanding(invoiceIds, excludePaymentId);
    return res.json(rows);
  } catch (e: any) {
    console.error('getInvoicesOutstanding:', e);
    return res.status(500).json({ message: 'Error consultando saldos de facturas' });
  }
};

/** Saldo pendiente por pedido sin factura. */
export const getOrdersOutstandingHandler = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const raw = String(req.query.orderIds || req.query.orderId || '').trim();
    const orderIds = raw.split(',').map((x) => x.trim()).filter(Boolean);
    const excludePaymentId = String(req.query.excludePaymentId || '').trim() || undefined;
    if (!orderIds.length) {
      return res.status(400).json({ message: 'Indicá orderIds (separados por coma)' });
    }
    const rows = await getOrdersOutstanding(orderIds, excludePaymentId);
    return res.json(rows);
  } catch (e: any) {
    console.error('getOrdersOutstanding:', e);
    return res.status(500).json({ message: 'Error consultando saldos de pedidos' });
  }
};

/** Datos previos para asociar un recibo importado de Tango (sin crear el pago hasta guardar). */
export const getImportedReceiptLinkInfo = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const customerId = String(req.query?.customerId || '').trim();
    const importedLineOrder = Number(req.query?.importedLineOrder);
    if (!customerId) return res.status(400).json({ message: 'Falta customerId' });
    if (!Number.isFinite(importedLineOrder) || importedLineOrder <= 0) {
      return res.status(400).json({ message: 'Falta importedLineOrder válido' });
    }

    const cust = await get('SELECT id, seller_id FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cust) return res.status(404).json({ message: 'Cliente no encontrado' });
    if (user.role === 'SELLER' && cust.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés ver recibos de tus clientes' });
    }

    const entry = await getImportedReceiptEntry(customerId, importedLineOrder);
    if (!entry) return res.status(404).json({ message: 'Recibo importado no encontrado' });

    const paymentId = await findExistingPaymentIdForImportedEntry(entry);
    const { invoiceIds, orderIds } = paymentId
      ? await getPaymentAllocationIds(paymentId)
      : { invoiceIds: [], orderIds: [] };

    return res.json({
      customerId,
      importedLineOrder,
      paymentId: paymentId ?? undefined,
      receiptNumber: String(entry.numero || ''),
      date: toSqlDate(entry.line_date),
      amount: Math.round(parseImportedAmountForApi(entry.importe) * 100) / 100,
      invoiceIds,
      orderIds,
    });
  } catch (e: any) {
    const code = e?.statusCode;
    if (code === 400 || code === 404) {
      return res.status(code).json({ message: e.message });
    }
    console.error('getImportedReceiptLinkInfo:', e);
    return res.status(500).json({ message: 'Error consultando recibo importado', detail: e?.message });
  }
};

function parseImportedAmountForApi(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.abs(v) : 0;
  const s = String(v).trim().replace(/\s/g, '').replace(/\$/g, '');
  if (!s) return 0;
  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  let n = 0;
  if (hasComma && hasDot) n = Number(s.replace(/\./g, '').replace(',', '.'));
  else if (hasComma) n = Number(s.replace(',', '.'));
  else n = Number(s);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

/** Asocia un recibo ya cargado a facturas y/o pedidos sin factura del mismo cliente. */
export const patchPaymentInvoices = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const routePaymentId = String(req.params?.id || '').trim();
    if (!routePaymentId) return res.status(400).json({ message: 'ID de recibo requerido' });

    const invoiceIds: string[] = Array.isArray(req.body?.invoiceIds)
      ? (req.body.invoiceIds as unknown[])
          .map((x: unknown) => String(x || '').trim())
          .filter((s: string) => s.length > 0)
      : [];
    const orderIds: string[] = Array.isArray(req.body?.orderIds)
      ? (req.body.orderIds as unknown[])
          .map((x: unknown) => String(x || '').trim())
          .filter((s: string) => s.length > 0)
      : [];
    const importedInvoiceRefs = invoiceIds.filter((id: string) => id.startsWith('mm-fac-'));
    const systemInvoiceIds = invoiceIds.filter((id: string) => id && !id.startsWith('mm-'));
    const systemOrderIds = orderIds.filter((id: string) => id && !id.startsWith('mm-'));

    let paymentId = routePaymentId;

    if (routePaymentId.startsWith('mm-') || Number(req.body?.importedLineOrder) > 0) {
      const customerId = String(req.body?.customerId || '').trim();
      const importedLineOrder = Number(req.body?.importedLineOrder);
      if (!customerId || !Number.isFinite(importedLineOrder) || importedLineOrder <= 0) {
        return res.status(400).json({
          message:
            'Para un recibo importado de Tango indicá customerId e importedLineOrder al guardar la asociación.',
        });
      }
      const cust = (await get('SELECT id, seller_id FROM customers WHERE id = ? LIMIT 1', [
        customerId,
      ])) as { id: string; seller_id?: string } | undefined;
      if (!cust) return res.status(404).json({ message: 'Cliente no encontrado' });
      if (user.role === 'SELLER' && cust.seller_id !== user.id) {
        return res.status(403).json({ message: 'Solo podés modificar recibos de tus clientes' });
      }
      const sellerId = user.role === 'SELLER' ? user.id : cust.seller_id ?? null;
      paymentId = await findOrCreatePaymentFromImportedReceipt(customerId, importedLineOrder, sellerId);
    }

    const paymentOrdersEnabled = await ensurePaymentOrdersTable();
    const paymentInvoiceRefsEnabled = await ensurePaymentInvoiceRefsTable();

    const payment = (await get(
      `SELECT p.id, p.customer_id, c.seller_id
       FROM payments p
       JOIN customers c ON c.id = p.customer_id
       WHERE p.id = ?`,
      [paymentId]
    )) as { id: string; customer_id: string; seller_id?: string } | undefined;
    if (!payment) return res.status(404).json({ message: 'Recibo no encontrado' });
    if (user.role === 'SELLER' && payment.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés modificar recibos de tus clientes' });
    }

    const result = await relinkPaymentToInvoices(paymentId, systemInvoiceIds, systemOrderIds);

    if (paymentInvoiceRefsEnabled) {
      await execute('DELETE FROM payment_invoice_refs WHERE payment_id = ?', [paymentId]);
      if (importedInvoiceRefs.length > 0) {
        for (const invRef of importedInvoiceRefs) {
          await execute(
            `INSERT IGNORE INTO payment_invoice_refs (payment_id, invoice_ref, source) VALUES (?, ?, 'IMPORTED')`,
            [paymentId, invRef]
          );
        }
      }
    }

    const row = (await get(
      `SELECT
         p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id,
         p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at,
         GROUP_CONCAT(DISTINCT pi.invoice_id) AS invoice_ids,
         ${paymentOrdersEnabled ? `GROUP_CONCAT(DISTINCT po.order_id) AS order_ids` : `NULL AS order_ids`},
         ${paymentInvoiceRefsEnabled ? `GROUP_CONCAT(DISTINCT pir.invoice_ref) AS invoice_refs` : `NULL AS invoice_refs`}
       FROM payments p
       LEFT JOIN payment_invoices pi ON pi.payment_id = p.id
       ${paymentOrdersEnabled ? `LEFT JOIN payment_orders po ON po.payment_id = p.id` : ``}
       ${paymentInvoiceRefsEnabled ? `LEFT JOIN payment_invoice_refs pir ON pir.payment_id = p.id` : ``}
       WHERE p.id = ?
       GROUP BY p.id, p.customer_id, p.seller_id, p.order_id, p.invoice_id,
         p.receipt_number, p.date, p.amount, p.notes, p.payment_method, p.retention_amount, p.created_at`,
      [paymentId]
    )) as any;

    const allocationNote = formatAllocationNote(result, Number(row?.amount || 0));

    return res.json({
      id: row.id,
      customerId: row.customer_id,
      orderId: row.order_id ?? undefined,
      orderIds: String(row.order_ids || row.order_id || '')
        .split(',')
        .map((x: string) => x.trim())
        .filter(Boolean),
      invoiceId: row.invoice_id ?? undefined,
      invoiceIds: [
        ...String(row.invoice_ids || row.invoice_id || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean),
        ...String(row.invoice_refs || '')
          .split(',')
          .map((x: string) => x.trim())
          .filter(Boolean)
      ],
      receiptNumber: row.receipt_number,
      date: row.date,
      amount: Number(row.amount) || 0,
      retentionAmount: Number(row.retention_amount) || 0,
      notes: row.notes ?? undefined,
      paymentMethod: row.payment_method ?? undefined,
      allocationNote,
      invoiceAllocations: result.invoiceAllocations,
      orderAllocations: result.orderAllocations
    });
  } catch (e: any) {
    const code = e?.statusCode;
    if (code === 400 || code === 404) {
      return res.status(code).json({ message: e.message });
    }
    console.error('patchPaymentInvoices:', e);
    return res.status(500).json({ message: 'Error asociando comprobantes al recibo', detail: e?.message });
  }
};

/** Vista previa: un recibo repartido en varias facturas (sin guardar). */
export const postPaymentAllocatePreview = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    const amount = Number(req.body?.amount);
    const invoiceIds = Array.isArray(req.body?.invoiceIds)
      ? req.body.invoiceIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    const orderIds = Array.isArray(req.body?.orderIds)
      ? req.body.orderIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
      : [];
    if (!invoiceIds.length && !orderIds.length) {
      return res.status(400).json({ message: 'Seleccioná al menos una factura o un pedido sin factura' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Importe inválido' });
    }
    const excludePaymentId = String(req.body?.excludePaymentId || '').trim() || undefined;
    const preview = await previewPaymentAllocation(amount, invoiceIds, orderIds, excludePaymentId);
    return res.json(preview);
  } catch (e: any) {
    console.error('postPaymentAllocatePreview:', e);
    return res.status(500).json({ message: 'Error en vista previa de imputación' });
  }
};

/** Edita un recibo del sistema: importe, retenciones, fecha, medio, notas y comprobantes imputados. */
export const updatePayment = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const paymentId = String(req.params?.id || '').trim();
    if (!paymentId || paymentId.startsWith('mm-')) {
      return res.status(400).json({ message: 'Este recibo importado no se edita desde acá' });
    }

    const body = req.body as {
      date?: string;
      amount?: number;
      retentionAmount?: number;
      notes?: string | null;
      paymentMethod?: string | null;
      sellerId?: string | null;
      invoiceIds?: string[];
      orderIds?: string[];
    };

    const nextDate = String(body.date || '').trim();
    const amount = body.amount != null ? Number(body.amount) : NaN;
    const retentionAmountRaw = body.retentionAmount != null ? Number(body.retentionAmount) : 0;
    const paymentMethod = normalizePaymentMethod(body.paymentMethod);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      return res.status(400).json({ message: 'Fecha inválida. Formato esperado: YYYY-MM-DD' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Importe inválido (debe ser mayor a 0)' });
    }
    if (!Number.isFinite(retentionAmountRaw) || retentionAmountRaw < 0) {
      return res.status(400).json({ message: 'Retenciones inválidas' });
    }
    const retentionAmount = Math.round(retentionAmountRaw * 100) / 100;
    if (retentionAmount - amount > 0.009) {
      return res.status(400).json({ message: 'Las retenciones no pueden superar el importe del recibo' });
    }
    const collected = Math.round((amount - retentionAmount) * 100) / 100;
    if (collected > 0.009 && !paymentMethod) {
      return res.status(400).json({
        message: 'Seleccioná el medio de cobro (transferencia, echeq, efectivo o deposito)',
      });
    }
    if (body.paymentMethod != null && String(body.paymentMethod).trim() && !paymentMethod) {
      return res.status(400).json({
        message: 'Medio de cobro inválido. Usá: transferencia, echeq, efectivo o deposito',
      });
    }

    const row = await get(
      `SELECT p.id, p.customer_id, c.seller_id
       FROM payments p
       JOIN customers c ON c.id = p.customer_id
       WHERE p.id = ?`,
      [paymentId]
    );
    if (!row) return res.status(404).json({ message: 'Recibo no encontrado' });
    if (user.role === 'SELLER' && row.seller_id !== user.id) {
      return res.status(403).json({ message: 'Solo podés editar recibos de tus clientes' });
    }

    const sellerId = user.role === 'SELLER'
      ? user.id
      : (body.sellerId ? String(body.sellerId).trim() : null);
    const notes = body.notes != null && String(body.notes).trim() ? String(body.notes).trim() : null;

    const invoiceIds: string[] = Array.isArray(body.invoiceIds)
      ? body.invoiceIds.map((x) => String(x || '').trim()).filter((s) => s.length > 0)
      : [];
    const orderIds: string[] = Array.isArray(body.orderIds)
      ? body.orderIds.map((x) => String(x || '').trim()).filter((s) => s.length > 0)
      : [];
    const importedInvoiceRefs = invoiceIds.filter((id) => id.startsWith('mm-fac-'));
    const systemInvoiceIds = invoiceIds.filter((id) => id && !id.startsWith('mm-'));
    const systemOrderIds = orderIds.filter((id) => id && !id.startsWith('mm-'));

    try {
      await validateOrdersForPayment(systemOrderIds, row.customer_id);
    } catch (e: any) {
      return res.status(e?.statusCode || 400).json({ message: e.message });
    }

    try {
      await execute(
        `UPDATE payments
         SET date = ?, amount = ?, retention_amount = ?, notes = ?, payment_method = ?, seller_id = ?
         WHERE id = ?`,
        [nextDate, amount, retentionAmount, notes, paymentMethod, sellerId, paymentId]
      );
    } catch (e: any) {
      const dup = e?.code === 'ER_DUP_ENTRY' || String(e?.message || '').includes('Duplicate entry');
      if (dup) {
        return res.status(409).json({
          message: 'Ya existe un recibo con mismo cliente, número, fecha e importe',
        });
      }
      throw e;
    }

    const paymentInvoiceRefsEnabled = await ensurePaymentInvoiceRefsTable();
    const result = await relinkPaymentToInvoices(paymentId, systemInvoiceIds, systemOrderIds);
    if (paymentInvoiceRefsEnabled) {
      await execute('DELETE FROM payment_invoice_refs WHERE payment_id = ?', [paymentId]);
      for (const invRef of importedInvoiceRefs) {
        await execute(
          `INSERT IGNORE INTO payment_invoice_refs (payment_id, invoice_ref, source) VALUES (?, ?, 'IMPORTED')`,
          [paymentId, invRef]
        );
      }
    }

    const updated = await get(
      `SELECT id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount, created_at
       FROM payments
       WHERE id = ?`,
      [paymentId]
    );
    const allocationNote = formatAllocationNote(result, amount);

    return res.json({
      id: updated.id,
      customerId: updated.customer_id,
      sellerId: updated.seller_id ?? undefined,
      orderId: updated.order_id ?? undefined,
      invoiceId: updated.invoice_id ?? undefined,
      invoiceIds,
      orderIds: systemOrderIds,
      receiptNumber: updated.receipt_number,
      date: updated.date,
      amount: Number(updated.amount) || 0,
      retentionAmount: Number(updated.retention_amount) || 0,
      notes: updated.notes ?? undefined,
      paymentMethod: updated.payment_method ?? undefined,
      createdAt: updated.created_at,
      allocationNote,
      invoiceAllocations: result.invoiceAllocations,
      orderAllocations: result.orderAllocations,
    });
  } catch (e: any) {
    const code = e?.statusCode;
    if (code === 400 || code === 404) {
      return res.status(code).json({ message: e.message });
    }
    console.error('updatePayment:', e);
    return res.status(500).json({ message: 'Error actualizando el recibo', detail: e?.message });
  }
};

/** Editar fecha de un recibo/pago cargado en el sistema. */
export const updatePaymentDate = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const paymentId = String(req.params?.id || '').trim();
    const nextDate = String(req.body?.date || '').trim();
    if (!paymentId) return res.status(400).json({ message: 'Falta ID de pago' });
    if (!nextDate) return res.status(400).json({ message: 'Falta fecha' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      return res.status(400).json({ message: 'Fecha inválida. Formato esperado: YYYY-MM-DD' });
    }

    const row = await get(
      `SELECT p.id, p.customer_id, p.seller_id
       FROM payments p
       WHERE p.id = ?`,
      [paymentId]
    );
    if (!row) return res.status(404).json({ message: 'Recibo no encontrado' });

    if (user.role === 'SELLER') {
      const cust = await get('SELECT seller_id FROM customers WHERE id = ? LIMIT 1', [row.customer_id]);
      if (!cust || cust.seller_id !== user.id) {
        return res.status(403).json({ message: 'Solo podés editar recibos de tus clientes' });
      }
    }

    try {
      await execute(`UPDATE payments SET date = ? WHERE id = ?`, [nextDate, paymentId]);
    } catch (e: any) {
      const dup = e?.code === 'ER_DUP_ENTRY' || String(e?.message || '').includes('Duplicate entry');
      if (dup) {
        return res.status(409).json({
          message: 'Ya existe un recibo con mismo cliente, número, fecha e importe'
        });
      }
      throw e;
    }

    const updated = await get(
      `SELECT id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount, created_at
       FROM payments
       WHERE id = ?`,
      [paymentId]
    );

    return res.json({
      id: updated.id,
      customerId: updated.customer_id,
      sellerId: updated.seller_id ?? undefined,
      orderId: updated.order_id ?? undefined,
      invoiceId: updated.invoice_id ?? undefined,
      invoiceIds: updated.invoice_id ? [updated.invoice_id] : [],
      receiptNumber: updated.receipt_number,
      date: updated.date,
      amount: Number(updated.amount) || 0,
      retentionAmount: Number(updated.retention_amount) || 0,
      notes: updated.notes ?? undefined,
      paymentMethod: updated.payment_method ?? undefined,
      createdAt: updated.created_at
    });
  } catch (e: any) {
    console.error('updatePaymentDate:', e);
    return res.status(500).json({ message: 'Error actualizando fecha del recibo', detail: e?.message });
  }
};

/** Actualiza el medio de cobro (cargo banco) de un recibo del sistema. */
export const updatePaymentMethod = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }
    if (user.role === 'SELLER') {
      return res.status(403).json({ message: 'Solo administración puede editar el medio de cobro' });
    }

    const paymentId = String(req.params.id || '').trim();
    const paymentMethod = normalizePaymentMethod(req.body?.paymentMethod);
    if (!paymentId) return res.status(400).json({ message: 'Falta id de recibo' });
    if (!paymentMethod) {
      return res.status(400).json({
        message: 'Medio de cobro inválido. Usá: transferencia, echeq, efectivo o deposito',
      });
    }

    const row = await get(
      `SELECT id, customer_id FROM payments WHERE id = ? LIMIT 1`,
      [paymentId]
    );
    if (!row) return res.status(404).json({ message: 'Recibo no encontrado' });

    await execute(`UPDATE payments SET payment_method = ? WHERE id = ?`, [paymentMethod, paymentId]);

    const updated = await get(
      `SELECT id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes, payment_method, retention_amount, created_at
       FROM payments WHERE id = ?`,
      [paymentId]
    );

    return res.json({
      id: updated.id,
      customerId: updated.customer_id,
      sellerId: updated.seller_id ?? undefined,
      orderId: updated.order_id ?? undefined,
      invoiceId: updated.invoice_id ?? undefined,
      invoiceIds: updated.invoice_id ? [updated.invoice_id] : [],
      receiptNumber: updated.receipt_number,
      date: updated.date,
      amount: Number(updated.amount) || 0,
      retentionAmount: Number(updated.retention_amount) || 0,
      notes: updated.notes ?? undefined,
      paymentMethod: updated.payment_method ?? undefined,
      createdAt: updated.created_at
    });
  } catch (e: any) {
    console.error('updatePaymentMethod:', e);
    return res.status(500).json({ message: 'Error actualizando medio de cobro', detail: e?.message });
  }
};

function normalizeNameForMatch(v: unknown): string {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function normalizeReceiptNumber(v: unknown): string {
  return String(v ?? '').trim().replace(/\s+/g, '');
}

function normalizeReceiptNumberStrict(v: unknown): string {
  return String(v ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function toSqlDate(value: any): string | null {
  if (!value) return null;
  return tryYmdArgentina(value);
}

/** Importar pagos desde uno o más Excel (filas REC). */
export const importPaymentsFromExcel = async (req: any, res: Response) => {
  try {
    const user = req.user;
    if (!user || !canManagePayments(user.role)) {
      return res.status(403).json({ message: 'No autorizado' });
    }

    const files = (req.files as Express.Multer.File[]) || [];
    if (!files.length) {
      return res.status(400).json({ message: 'Subí al menos un archivo Excel (.xlsx/.xls)' });
    }

    const customers = (await query(
      `SELECT id, business_name, name, seller_id FROM customers`
    )) as { id: string; business_name?: string | null; name?: string | null; seller_id?: string | null }[];

    const customerByNorm = new Map<string, { id: string; seller_id?: string | null }>();
    for (const c of customers) {
      const k1 = normalizeNameForMatch(c.business_name);
      const k2 = normalizeNameForMatch(c.name);
      if (k1 && !customerByNorm.has(k1)) customerByNorm.set(k1, { id: c.id, seller_id: c.seller_id ?? null });
      if (k2 && !customerByNorm.has(k2)) customerByNorm.set(k2, { id: c.id, seller_id: c.seller_id ?? null });
    }

    let candidates = 0;
    let imported = 0;
    let duplicated = 0;
    const notFoundNames = new Map<string, number>();

    for (const f of files) {
      const wb = XLSX.read(f.buffer, { type: 'buffer', cellDates: true });
      for (const sheetName of wb.SheetNames) {
        const ws = wb.Sheets[sheetName];
        const rows = XLSX.utils.sheet_to_json<Record<string, any>>(ws, { defval: null });
        for (const r of rows) {
          const tComp = String(r.T_COMP ?? '').trim().toUpperCase();
          if (tComp !== 'REC') continue;
          candidates++;

          const customerName = String(r.RAZON_SOC ?? '').trim();
          const customer = customerByNorm.get(normalizeNameForMatch(customerName));
          if (!customer) {
            notFoundNames.set(customerName, (notFoundNames.get(customerName) || 0) + 1);
            continue;
          }

          const receiptNumber = normalizeReceiptNumber(r.N_COMP);
          const date = toSqlDate(r.FECHA_EMIS ?? r.FECHA_APL ?? r.FECHA);
          const amountRaw = Number(r.HABER) || Number(r.IMPORTE) || 0;
          const amount = Math.round(Math.abs(amountRaw) * 100) / 100;

          if (!receiptNumber || !date || !Number.isFinite(amount) || amount <= 0) continue;

          const receiptStrict = normalizeReceiptNumberStrict(receiptNumber);
          const exists = await get(
            `SELECT id FROM payments
             WHERE customer_id = ?
               AND ABS(amount - ?) < 0.01
               AND (
                 (receipt_number = ? AND date = ?)
                 OR (
                   UPPER(
                     REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(receipt_number, '-', ''), ' ', ''), '/', ''), '.', ''), '_', '')
                   ) = ?
                   AND ABS(DATEDIFF(date, ?)) <= 1
                 )
               )
             LIMIT 1`,
            [customer.id, amount, receiptNumber, date, receiptStrict, date]
          );
          if (exists) {
            duplicated++;
            continue;
          }

          await execute(
            `INSERT INTO payments (id, customer_id, seller_id, order_id, invoice_id, receipt_number, date, amount, notes)
             VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
            [
              uuidv4(),
              customer.id,
              customer.seller_id ?? null,
              receiptNumber,
              date,
              amount,
              `Importado desde Excel (${f.originalname})`,
            ]
          );
          imported++;
        }
      }
    }

    return res.json({
      message: 'Importación de pagos finalizada',
      files: files.length,
      candidates,
      imported,
      duplicated,
      notFound: Array.from(notFoundNames.entries()).map(([customerName, count]) => ({ customerName, count })),
    });
  } catch (e: any) {
    console.error('importPaymentsFromExcel:', e);
    res.status(500).json({ message: 'Error importando pagos desde Excel', detail: e?.message });
  }
};

