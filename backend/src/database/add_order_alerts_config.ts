import { execute, get } from './db';

export async function addOrderAlertsConfig(): Promise<void> {
  await execute(`
    CREATE TABLE IF NOT EXISTS order_alerts_config (
      id INT PRIMARY KEY DEFAULT 1,
      enabled TINYINT(1) NOT NULL DEFAULT 0,
      webhook_url VARCHAR(500) NULL,
      webhook_secret VARCHAR(80) NULL,
      notify_on_seller_order TINYINT(1) NOT NULL DEFAULT 1,
      notify_on_customer_order TINYINT(1) NOT NULL DEFAULT 0,
      notify_on_admin_order TINYINT(1) NOT NULL DEFAULT 0,
      email_recipients TEXT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CHECK (id = 1)
    )
  `);

  const existing = await get('SELECT id FROM order_alerts_config WHERE id = 1');
  if (!existing) {
    await execute(
      `INSERT INTO order_alerts_config
        (id, enabled, notify_on_seller_order, notify_on_customer_order, notify_on_admin_order)
       VALUES (1, 0, 1, 0, 0)`
    );
  }
}
