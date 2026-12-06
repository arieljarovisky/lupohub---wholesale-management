import { Request, Response } from 'express';
import { get, query, execute } from '../database/db';
import { v4 as uuidv4 } from 'uuid';

const IDEAS_OWNER_EMAIL = 'ariel@lupo.ar';
const MAX_IDEA_LENGTH = 4000;

function normalizeEmail(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function isIdeasOwner(req: Request): boolean {
  return normalizeEmail((req as any)?.user?.email) === IDEAS_OWNER_EMAIL;
}

function mapRow(row: any) {
  if (!row) return row;
  return {
    id: row.id,
    text: row.text,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const SELECT_IDEA = `SELECT id, idea_text AS text, created_at AS createdAt, updated_at AS updatedAt FROM ariel_ideas`;

export const listArielIdeas = async (req: Request, res: Response) => {
  try {
    if (!isIdeasOwner(req)) return res.status(403).json({ message: 'Sin permiso' });
    const rows = await query(`${SELECT_IDEA} ORDER BY created_at DESC`);
    res.json(Array.isArray(rows) ? rows.map(mapRow) : []);
  } catch (error: any) {
    console.error('listArielIdeas:', error);
    res.status(500).json({ message: 'Error listando ideas' });
  }
};

export const createArielIdea = async (req: Request, res: Response) => {
  try {
    if (!isIdeasOwner(req)) return res.status(403).json({ message: 'Sin permiso' });
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ message: 'La idea no puede estar vacía' });
    if (text.length > MAX_IDEA_LENGTH) {
      return res.status(400).json({ message: `La idea no puede superar ${MAX_IDEA_LENGTH} caracteres` });
    }
    const id = uuidv4();
    await execute(`INSERT INTO ariel_ideas (id, idea_text) VALUES (?, ?)`, [id, text]);
    const created = await get(`${SELECT_IDEA} WHERE id = ?`, [id]);
    res.status(201).json(mapRow(created));
  } catch (error: any) {
    console.error('createArielIdea:', error);
    res.status(500).json({ message: 'Error guardando la idea' });
  }
};

export const updateArielIdea = async (req: Request, res: Response) => {
  try {
    if (!isIdeasOwner(req)) return res.status(403).json({ message: 'Sin permiso' });
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: 'ID inválido' });
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ message: 'La idea no puede estar vacía' });
    if (text.length > MAX_IDEA_LENGTH) {
      return res.status(400).json({ message: `La idea no puede superar ${MAX_IDEA_LENGTH} caracteres` });
    }
    const existing = await get(`SELECT id FROM ariel_ideas WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: 'Idea no encontrada' });
    await execute(`UPDATE ariel_ideas SET idea_text = ? WHERE id = ?`, [text, id]);
    const updated = await get(`${SELECT_IDEA} WHERE id = ?`, [id]);
    res.json(mapRow(updated));
  } catch (error: any) {
    console.error('updateArielIdea:', error);
    res.status(500).json({ message: 'Error actualizando la idea' });
  }
};

export const deleteArielIdea = async (req: Request, res: Response) => {
  try {
    if (!isIdeasOwner(req)) return res.status(403).json({ message: 'Sin permiso' });
    const { id } = req.params;
    if (!id) return res.status(400).json({ message: 'ID inválido' });
    await execute(`DELETE FROM ariel_ideas WHERE id = ?`, [id]);
    res.json({ id });
  } catch (error: any) {
    console.error('deleteArielIdea:', error);
    res.status(500).json({ message: 'Error eliminando la idea' });
  }
};
