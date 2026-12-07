import { execute, get } from './db';

/** Importe de retenciones del recibo (parte del total que cancela saldo). */
export async function addPaymentRetentionColumn(): Promise<void> {
  console.log('[DB] Verificando columna retention_amount en payments...');
  try {
    const col = await get(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payments' AND COLUMN_NAME = 'retention_amount'`
    );
    if (col) {
      console.log('[DB] Columna payments.retention_amount ya existe');
      return;
    }
    await execute(
      `ALTER TABLE payments ADD COLUMN retention_amount DECIMAL(12,2) NOT NULL DEFAULT 0`
    );
    console.log('[DB] Columna payments.retention_amount agregada');
  } catch (e: any) {
    console.error('[DB] Error agregando payments.retention_amount:', e?.message);
  }
}
