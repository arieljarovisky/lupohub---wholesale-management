import { execute, get, query } from '../database/db';

/** Registro de etiquetas de ventas de Tienda Nube impresas desde LupoHub (o marcadas a mano). */
let ready = false;
async function ensureTable(): Promise<void> {
  if (ready) return;
  await execute(`
    CREATE TABLE IF NOT EXISTS tiendanube_label_prints (
      external_order_id VARCHAR(40) NOT NULL PRIMARY KEY,
      tracking_code VARCHAR(40) NULL,
      printed TINYINT(1) NOT NULL DEFAULT 1,
      updated_by VARCHAR(120) NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  ready = true;
}

export async function setTnLabelPrinted(orderId: string, trackingCode: string | null, printed: boolean, user: string | null): Promise<void> {
  await ensureTable();
  await execute(
    `INSERT INTO tiendanube_label_prints (external_order_id, tracking_code, printed, updated_by, updated_at) VALUES (?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE tracking_code = VALUES(tracking_code), printed = VALUES(printed), updated_by = VALUES(updated_by), updated_at = NOW()`,
    [orderId, trackingCode, printed ? 1 : 0, user]
  );
}

/** Marca como impresas las ventas de esos códigos. Los códigos de cambios no son ventas y se ignoran. */
export async function recordUrbanCityLabelsPrinted(codes: string[], user: string | null): Promise<void> {
  for (const code of codes) {
    const sale = await get(`SELECT external_order_id FROM urbancity_sales WHERE tracking_code = ?`, [code]);
    if (sale?.external_order_id) await setTnLabelPrinted(String(sale.external_order_id), code, true, user);
  }
}

export async function getTnLabelPrints(orderIds: string[]): Promise<Map<string, any>> {
  if (!orderIds.length) return new Map();
  await ensureTable();
  const rows = (await query(
    `SELECT * FROM tiendanube_label_prints WHERE external_order_id IN (${orderIds.map(() => '?').join(',')})`,
    orderIds
  )) as any[];
  return new Map(rows.map((r) => [String(r.external_order_id), r]));
}

export const requestUserName = (req: any): string | null =>
  String(req?.user?.name || req?.user?.email || req?.user?.id || '').slice(0, 120) || null;
