import { execute, get } from './db';

/**
 * Pedido abierto del showroom (uno solo, compartido entre el celular y la PC).
 * order_id apunta a un pedido en Borrador; version sube con cada cambio para sincronizar pantallas.
 */
export async function addShowroomCart(): Promise<void> {
  console.log('[DB] Verificando tabla showroom_cart...');
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS showroom_cart (
        id TINYINT PRIMARY KEY,
        order_id VARCHAR(36) NULL,
        payment VARCHAR(20) NOT NULL DEFAULT 'transfer',
        version INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      )
    `);
    await execute(`INSERT IGNORE INTO showroom_cart (id, order_id, payment, version) VALUES (1, NULL, 'transfer', 0)`);

    // Marca de pedido del showroom: se listan en su propia pantalla, no en Pedidos Mayoristas.
    const col = await get(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'is_showroom'`
    );
    if (!col) {
      await execute(`ALTER TABLE orders ADD COLUMN is_showroom TINYINT(1) NOT NULL DEFAULT 0`);
      // Pedidos del cliente Showroom creados antes de la columna.
      await execute(
        `UPDATE orders o JOIN customers c ON c.id = o.customer_id
         SET o.is_showroom = 1
         WHERE c.name = 'Showroom' AND c.business_name = 'Venta showroom (consumidor final)'`
      );
      console.log('[DB] Columna orders.is_showroom agregada');
    }
  } catch (e: any) {
    console.error('[DB] Error creando showroom_cart:', e?.message);
  }
}
