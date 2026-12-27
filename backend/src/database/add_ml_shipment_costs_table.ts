import { execute } from './db';

/** Costo de envío que Mercado Libre le cobró al vendedor, para no volver a pedirlo en cada resumen. */
export async function addMlShipmentCostsTable(): Promise<void> {
  await execute(`
    CREATE TABLE IF NOT EXISTS ml_shipment_costs (
      shipment_id VARCHAR(32) PRIMARY KEY,
      seller_cost DECIMAL(14, 2) NOT NULL,
      fetched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}
