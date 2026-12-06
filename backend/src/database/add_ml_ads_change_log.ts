import { execute } from './db';

/**
 * Historial de cambios de Mercado Ads (Product Ads).
 * - ml_ads_state: última foto conocida de cada campaña/anuncio (para comparar).
 * - ml_ads_change_log: un registro por cada cambio detectado o nota manual, con fecha.
 */
export async function addMlAdsChangeLog(): Promise<void> {
  try {
    await execute(`
      CREATE TABLE IF NOT EXISTS ml_ads_state (
        entity_type VARCHAR(20) NOT NULL,
        entity_id VARCHAR(40) NOT NULL,
        data JSON NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (entity_type, entity_id)
      )
    `);
    await execute(`
      CREATE TABLE IF NOT EXISTS ml_ads_change_log (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        entity_type VARCHAR(20) NOT NULL,
        entity_id VARCHAR(40) NULL,
        campaign_id VARCHAR(40) NULL,
        campaign_name VARCHAR(255) NULL,
        item_id VARCHAR(40) NULL,
        title VARCHAR(255) NULL,
        change_type VARCHAR(30) NOT NULL,
        field VARCHAR(60) NULL,
        old_value VARCHAR(255) NULL,
        new_value VARCHAR(255) NULL,
        origin VARCHAR(20) NOT NULL DEFAULT 'usuario',
        note TEXT NULL,
        created_by VARCHAR(255) NULL,
        INDEX idx_ml_ads_change_log_date (detected_at),
        INDEX idx_ml_ads_change_log_item (item_id),
        INDEX idx_ml_ads_change_log_campaign (campaign_id)
      )
    `);
    console.log('[DB] ml_ads_change_log lista');
  } catch (e: any) {
    console.error('[DB] Error creando ml_ads_change_log:', e?.message);
  }
}
