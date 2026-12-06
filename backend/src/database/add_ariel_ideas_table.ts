import { execute } from './db';

export async function addArielIdeasTable(): Promise<void> {
  await execute(`
    CREATE TABLE IF NOT EXISTS ariel_ideas (
      id VARCHAR(36) PRIMARY KEY,
      idea_text TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_ariel_ideas_created_at (created_at)
    )
  `);
}
