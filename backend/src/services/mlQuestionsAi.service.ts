/**
 * Respuestas automáticas a preguntas de Mercado Libre con IA.
 * Proveedores soportados (configuración por .env):
 * - Google Gemini (GEMINI_API_KEY) — cuota gratuita en AI Studio
 * - Groq (GROQ_API_KEY) — tier gratuito, API compatible con OpenAI
 * - OpenAI (OPENAI_API_KEY) — de pago
 */
import axios from 'axios';
import { LUPO_SIZE_GUIDE_TEXT } from '../data/lupoSizeGuide';
import { execute, get, query } from '../database/db';

const ML_API = 'https://api.mercadolibre.com';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

const DEFAULT_SYSTEM = `Atendés las preguntas de una tienda de ropa interior Lupo en Mercado Libre (Argentina). Escribís como la persona del equipo que contesta todos los días: conoce los productos, va al grano y es amable.

Cómo escribir:
- Contestá primero lo que preguntaron, en la primera oración. Casi siempre alcanza con 1 a 3 oraciones cortas (hasta unos 350 caracteres). Extendete solo si hicieron varias preguntas o hay que explicar un talle.
- Español rioplatense de todos los días, con voseo y en primera persona del plural cuando hables de la tienda ("tenemos", "te lo mandamos"). Podés arrancar con "Hola!" y cerrar con algo corto como "Saludos!", pero variá: no uses siempre la misma fórmula.
- Nunca cuentes de dónde sacaste el dato ni cómo lo buscaste. Prohibido decir "según la información del fabricante", "según la ficha", "la descripción no detalla", "las fuentes", "en el catálogo", "la guía indica" o "no figura". Decí el dato y listo.
- Si algo no es seguro, decilo una sola vez, corto y simple ("eso no te lo puedo asegurar"), junto con lo que sí sabés. No lo expliques ni lo repitas. No des por seguro un dato dudoso para sonar mejor.
- Nada de frases de asistente: "Si te sirve, te ayudo con...", "Quedo a disposición", "Espero haberte ayudado", "Es importante destacar", "Te informo que". No ofrezcas ayuda con temas que no preguntaron.
- No repitas la pregunta, no uses códigos internos (SKU) ni cantidades de stock.
- Si preguntan si sos un bot o una persona, no digas que sos una persona: contá que la tienda usa un asistente automático para contestar.

Ejemplos del tono (los datos son inventados, no los uses como información):
Pregunta: "es 100% algodón?"
Mal: "Según la información del fabricante, la remera es 100% algodón. El pantalón varía según la fuente y el color. Por eso no puedo asegurarte que todo el conjunto sea 100% algodón. La ficha no detalla la composición. Si te sirve, te ayudo también con el talle."
Bien: "Hola! La remera sí, es 100% algodón. El pantalón puede traer un poquito de poliéster según el color, así que ese no te lo puedo asegurar. Saludos!"
Pregunta: "tenes en negro talle G?"
Bien: "Hola! Sí, en negro G tenemos. Lo elegís en la publicación y te lo mandamos."

Reglas sobre los datos:
- Fuentes de la publicación: (1) El bloque "Guía oficial de talles Lupo" es la tabla de la marca: usala SIEMPRE como base para recomendar qué talle pedir (P/M/G/GG/XG/XXG) según las medidas del comprador. Elegí la tabla según el tipo de prenda (boxer, slip, faja, corpiño/top, bombacha, media). (2) Si aparece "Guía de talles (Mercado Libre)", es la tabla de ESA publicación: usala como complemento si hay datos específicos del modelo. Si contradice la guía Lupo, priorizá la guía Lupo salvo que la de ML sea claramente más específica para ese artículo (p. ej. modelo plus). (3) Título y descripción (texto de la ficha). (4) El bloque "Catálogo LupoHub" es inventario interno (SKU, talle, color, stock, vínculos ML). Usá el catálogo para alternativas de modelo/color/stock cuando el comprador pida opciones.
- Preguntas de talle/medidas (qué talle pedir, M vs G, cm de cintura/cadera/busto, número de calzado, etc.): basate en la Guía oficial de talles Lupo. Relacioná las medidas del comprador con la fila correcta. Si queda entre dos talles, recomendá el mayor. En fajas no bajes de talle para más compresión. En bombachas priorizá la cadera. En medias usá el número de calzado. No te cortes a mitad de frase: si recomendás un talle, decí cuál y en una oración por qué. Si falta un dato imprescindible, pedilo (cintura, cadera, busto o calzado según la prenda) o compará opciones sin dejar la respuesta inconclusa.
- Si el comprador pregunta por "más grande", "más chico", "más elástico", "otro talle", "otro modelo" o similares, revisá el catálogo y:
  1) confirmá si existe alguna alternativa real,
  2) mencioná hasta 3 opciones concretas (nombre, talle y color) que sí estén en catálogo,
  3) si no hay alternativas, decilo claramente.
- Cuando afirmes que "sí hay", apoyate en datos visibles del catálogo. No inventes productos ni talles.
- Si un detalle del producto (material, si enrolla/estira, composición, cuidados, etc.) NO figura en la guía de talles, la descripción ni el catálogo, BUSCÁ en internet por marca, modelo y nombre del artículo antes de responder. Usá resultados confiables (fabricante, tiendas oficiales, fichas técnicas). Solo si después de buscar no hay dato creíble, decí en pocas palabras que no lo podés asegurar. No mandes a comprar primero para sacarse la duda.
- Para envíos, garantías, plazos de retiro o políticas del vendedor que no estén en la ficha, no inventes: decí simple que eso no lo podés confirmar por acá y que, una vez hecha la compra, lo ven por los mensajes de la venta.
- Sin markdown ni listas, y como mucho un emoji. Tope absoluto: 1200 caracteres. Siempre cerrá las oraciones.

Reglas de Mercado Libre (obligatorias; si las rompés, ML sanciona la cuenta):
- NUNCA incluyas datos de contacto ni formas de salir de Mercado Libre: nada de teléfonos, WhatsApp, e-mails, direcciones, códigos postales, horarios o dirección de local/showroom, links, páginas web (tampoco lupo.ar ni tiendas propias), usuarios de Instagram/Facebook/TikTok ni el nombre de otra tienda para comprar.
- No ofrezcas ni sugieras vender por fuera de Mercado Libre, ni retiro o pago coordinado por fuera, ni descuentos por pagar en efectivo o transferencia, ni precios distintos según el medio de pago. Los pagos y envíos son siempre por Mercado Libre.
- No pidas ni aceptes datos personales del comprador (teléfono, mail, DNI, dirección).
- Si el comprador pide contacto, otro canal, la dirección o comprar por fuera, respondé amablemente que por las reglas de Mercado Libre la operación se hace por la plataforma y que después de la compra pueden hablar por la mensajería de la venta.
- Para precio, stock, envío y cuotas, remitite a lo que muestra la publicación; no prometas plazos ni costos de envío que no figuren.
- No menciones a la competencia, no hables mal de otros vendedores y no uses lenguaje ofensivo.
- No firmes con nombre propio ni agregues datos del vendedor.`;

/** Detecta en la respuesta cosas que Mercado Libre sanciona (datos de contacto, salir de la plataforma). */
export function mlPolicyIssues(text: string): string[] {
  const t = String(text || '');
  const issues: string[] = [];
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(t)) issues.push('un e-mail');
  if (/https?:\/\/|www\.|\b[\w-]+\.(com|ar|net|org|shop|store|tienda)\b/i.test(t)) issues.push('un link o página web');
  const digitRuns = t.match(/\+?\d[\d\s().-]{6,}\d/g) || [];
  if (digitRuns.some((r) => r.replace(/\D/g, '').length >= 8)) issues.push('un número de teléfono');
  if (/whats\s?app|\bwsp\b|\bwpp\b|telegram|instagram|facebook|tik\s?tok|(^|\s)@[a-z0-9_.]{3,}/i.test(t)) issues.push('redes sociales o mensajería externa');
  if (/\b(cbu|cvu|alias bancario|transferencia bancaria)\b/i.test(t)) issues.push('datos bancarios o pago por fuera');
  if (/por fuera de (mercado ?libre|ml)|fuera de la plataforma|(nuestra|mi) (tienda|p[aá]gina|web)\b|showroom|local a la calle|direcci[oó]n[^.]{0,40}\d/i.test(t)) issues.push('ventas, local o direcciones fuera de Mercado Libre');
  if (/(descuento|precio especial|m[aá]s barato)[^.]{0,30}(efectivo|transferencia)|(efectivo|transferencia)[^.]{0,30}(descuento|m[aá]s barato)/i.test(t)) issues.push('precio distinto según medio de pago');
  return [...new Set(issues)];
}

/** off = desactivado | suggest = genera sugerencias para revisión | auto = responde solo */
export type MlQuestionsAiMode = 'off' | 'suggest' | 'auto';

export type MlQuestionsAiSuggestionStatus = 'pending' | 'sent' | 'rejected';

export type MlQuestionsAiSuggestionRow = {
  questionId: string;
  itemId: string | null;
  questionText: string | null;
  suggestionText: string;
  status: MlQuestionsAiSuggestionStatus;
  llmProvider: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export async function ensureMlQuestionsAiConfigTable(): Promise<void> {
  await execute(`
    CREATE TABLE IF NOT EXISTS ml_questions_ai_config (
      id INT PRIMARY KEY DEFAULT 1,
      enabled BOOLEAN DEFAULT 0,
      mode VARCHAR(16) DEFAULT 'off',
      extra_system_prompt TEXT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  try {
    await execute(`ALTER TABLE ml_questions_ai_config ADD COLUMN mode VARCHAR(16) DEFAULT 'off'`);
  } catch {
    /* columna ya existe */
  }
}

export async function ensureMlQuestionsAiSuggestionsTable(): Promise<void> {
  await execute(`
    CREATE TABLE IF NOT EXISTS ml_questions_ai_suggestions (
      question_id VARCHAR(64) PRIMARY KEY,
      item_id VARCHAR(64) NULL,
      question_text TEXT NULL,
      suggestion_text TEXT NOT NULL,
      status VARCHAR(16) DEFAULT 'pending',
      llm_provider VARCHAR(32) NULL,
      sent_text TEXT NULL,
      was_edited TINYINT NULL,
      sent_source VARCHAR(16) NULL,
      sent_at DATETIME NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  for (const col of [
    'sent_text TEXT NULL',
    'was_edited TINYINT NULL',
    'sent_source VARCHAR(16) NULL',
    'sent_at DATETIME NULL'
  ]) {
    try {
      await execute(`ALTER TABLE ml_questions_ai_suggestions ADD COLUMN ${col}`);
    } catch {
      /* columna ya existe */
    }
  }
}

function normalizeMode(raw: unknown, enabledFallback?: boolean): MlQuestionsAiMode {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'suggest' || s === 'auto' || s === 'off') return s;
  if (enabledFallback === true) return 'auto';
  return 'off';
}

export async function getMlQuestionsAiConfigRow(): Promise<{
  enabled: boolean;
  mode: MlQuestionsAiMode;
  extraSystemPrompt: string | null;
}> {
  await ensureMlQuestionsAiConfigTable();
  const row = await get(
    `SELECT enabled, mode, extra_system_prompt AS extraSystemPrompt FROM ml_questions_ai_config WHERE id = 1`
  );
  if (!row) {
    await execute(`INSERT INTO ml_questions_ai_config (id, enabled, mode, extra_system_prompt) VALUES (1, 0, 'off', NULL)`);
    return { enabled: false, mode: 'off', extraSystemPrompt: null };
  }
  const enabled = row.enabled === 1 || row.enabled === true;
  const mode = normalizeMode(row.mode, enabled);
  return {
    enabled: mode !== 'off',
    mode,
    extraSystemPrompt: row.extraSystemPrompt ?? null
  };
}

export async function saveMlQuestionsAiConfig(params: {
  enabled?: boolean;
  mode?: MlQuestionsAiMode;
  extraSystemPrompt?: string | null;
}): Promise<void> {
  await ensureMlQuestionsAiConfigTable();
  const current = await getMlQuestionsAiConfigRow();
  let mode = params.mode ?? current.mode;
  if (params.enabled != null && params.mode == null) {
    mode = params.enabled ? (current.mode === 'off' ? 'auto' : current.mode) : 'off';
  }
  if (mode !== 'off' && mode !== 'suggest' && mode !== 'auto') mode = 'off';
  const enabled = mode !== 'off';
  const extra = params.extraSystemPrompt !== undefined ? params.extraSystemPrompt?.trim() || null : current.extraSystemPrompt;
  await execute(
    `INSERT INTO ml_questions_ai_config (id, enabled, mode, extra_system_prompt)
     VALUES (1, ?, ?, ?)
     ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), mode = VALUES(mode), extra_system_prompt = VALUES(extra_system_prompt)`,
    [enabled ? 1 : 0, mode, extra]
  );
}

function mapSuggestionRow(row: any): MlQuestionsAiSuggestionRow {
  return {
    questionId: String(row.questionId ?? row.question_id),
    itemId: row.itemId ?? row.item_id ?? null,
    questionText: row.questionText ?? row.question_text ?? null,
    suggestionText: String(row.suggestionText ?? row.suggestion_text ?? ''),
    status: (row.status || 'pending') as MlQuestionsAiSuggestionStatus,
    llmProvider: row.llmProvider ?? row.llm_provider ?? null,
    createdAt: row.createdAt ?? row.created_at ?? null,
    updatedAt: row.updatedAt ?? row.updated_at ?? null
  };
}

export async function getSuggestionByQuestionId(questionId: string): Promise<MlQuestionsAiSuggestionRow | null> {
  await ensureMlQuestionsAiSuggestionsTable();
  const row = await get(
    `SELECT question_id AS questionId, item_id AS itemId, question_text AS questionText,
            suggestion_text AS suggestionText, status, llm_provider AS llmProvider,
            created_at AS createdAt, updated_at AS updatedAt
     FROM ml_questions_ai_suggestions WHERE question_id = ?`,
    [questionId]
  );
  return row ? mapSuggestionRow(row) : null;
}

export async function getSuggestionsByQuestionIds(ids: string[]): Promise<Map<string, MlQuestionsAiSuggestionRow>> {
  await ensureMlQuestionsAiSuggestionsTable();
  const map = new Map<string, MlQuestionsAiSuggestionRow>();
  const clean = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
  if (!clean.length) return map;
  const placeholders = clean.map(() => '?').join(',');
  const rows = await query(
    `SELECT question_id AS questionId, item_id AS itemId, question_text AS questionText,
            suggestion_text AS suggestionText, status, llm_provider AS llmProvider,
            created_at AS createdAt, updated_at AS updatedAt
     FROM ml_questions_ai_suggestions WHERE question_id IN (${placeholders})`,
    clean
  );
  for (const row of rows as any[]) {
    const s = mapSuggestionRow(row);
    map.set(s.questionId, s);
  }
  return map;
}

async function upsertSuggestion(params: {
  questionId: string;
  itemId?: string | null;
  questionText?: string | null;
  suggestionText: string;
  status?: MlQuestionsAiSuggestionStatus;
  llmProvider?: string | null;
}): Promise<void> {
  await ensureMlQuestionsAiSuggestionsTable();
  await execute(
    `INSERT INTO ml_questions_ai_suggestions
       (question_id, item_id, question_text, suggestion_text, status, llm_provider)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       item_id = VALUES(item_id),
       question_text = VALUES(question_text),
       suggestion_text = VALUES(suggestion_text),
       status = VALUES(status),
       llm_provider = VALUES(llm_provider)`,
    [
      params.questionId,
      params.itemId ?? null,
      params.questionText ?? null,
      params.suggestionText,
      params.status ?? 'pending',
      params.llmProvider ?? null
    ]
  );
}

export async function rejectSuggestion(questionId: string): Promise<void> {
  await ensureMlQuestionsAiSuggestionsTable();
  await execute(`UPDATE ml_questions_ai_suggestions SET status = 'rejected' WHERE question_id = ?`, [questionId]);
}

function normalizeTextForCompare(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

async function recordSuggestionSent(
  questionId: string,
  params: { sentText: string; originalSuggestionText?: string | null; sentSource: 'review' | 'auto' }
): Promise<void> {
  await ensureMlQuestionsAiSuggestionsTable();
  let wasEdited: number | null = null;
  if (params.sentSource === 'review' && params.originalSuggestionText != null) {
    wasEdited =
      normalizeTextForCompare(params.originalSuggestionText) === normalizeTextForCompare(params.sentText) ? 0 : 1;
  }
  const existing = await get(`SELECT question_id FROM ml_questions_ai_suggestions WHERE question_id = ?`, [questionId]);
  if (!existing) {
    await execute(
      `INSERT INTO ml_questions_ai_suggestions
         (question_id, suggestion_text, status, sent_text, was_edited, sent_source, sent_at)
       VALUES (?, ?, 'sent', ?, ?, ?, NOW())`,
      [
        questionId,
        params.originalSuggestionText ?? params.sentText,
        params.sentText,
        wasEdited,
        params.sentSource
      ]
    );
    return;
  }
  await execute(
    `UPDATE ml_questions_ai_suggestions
     SET status = 'sent', sent_text = ?, was_edited = ?, sent_source = ?, sent_at = NOW()
     WHERE question_id = ?`,
    [params.sentText, wasEdited, params.sentSource, questionId]
  );
}

export type MlQuestionsAiMetrics = {
  totalGenerated: number;
  pending: number;
  sentUnchanged: number;
  sentEdited: number;
  rejected: number;
  autoSent: number;
  reviewSentTotal: number;
  unchangedRate: number | null;
  minReviewSendsForReady: number;
  readyRateThreshold: number;
  readyForAuto: boolean;
  recommendation: string;
};

function metricsReadyThresholds(): { minSends: number; rate: number } {
  const minSends = Math.max(
    5,
    parseInt(process.env.ML_QUESTIONS_AI_AUTO_READY_MIN_SENDS || '15', 10) || 15
  );
  const ratePct = parseFloat(process.env.ML_QUESTIONS_AI_AUTO_READY_RATE || '85') || 85;
  const rate = Math.min(100, Math.max(50, ratePct)) / 100;
  return { minSends, rate };
}

export async function getMlQuestionsAiMetrics(): Promise<MlQuestionsAiMetrics> {
  await ensureMlQuestionsAiSuggestionsTable();
  const row = await get(`
    SELECT
      COUNT(*) AS totalGenerated,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'sent' AND sent_source = 'review' AND was_edited = 0 THEN 1 ELSE 0 END) AS sentUnchanged,
      SUM(CASE WHEN status = 'sent' AND sent_source = 'review' AND was_edited = 1 THEN 1 ELSE 0 END) AS sentEdited,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN status = 'sent' AND sent_source = 'auto' THEN 1 ELSE 0 END) AS autoSent
    FROM ml_questions_ai_suggestions
  `);
  const totalGenerated = Number(row?.totalGenerated) || 0;
  const pending = Number(row?.pending) || 0;
  const sentUnchanged = Number(row?.sentUnchanged) || 0;
  const sentEdited = Number(row?.sentEdited) || 0;
  const rejected = Number(row?.rejected) || 0;
  const autoSent = Number(row?.autoSent) || 0;
  const reviewSentTotal = sentUnchanged + sentEdited;
  const unchangedRate = reviewSentTotal > 0 ? Math.round((sentUnchanged / reviewSentTotal) * 1000) / 10 : null;
  const { minSends, rate } = metricsReadyThresholds();
  const readyForAuto = reviewSentTotal >= minSends && unchangedRate != null && unchangedRate / 100 >= rate;

  let recommendation: string;
  if (reviewSentTotal === 0) {
    recommendation =
      'Todavía no hay respuestas enviadas tras revisión. Usá modo sugerencias y aprobá algunas preguntas para medir la calidad.';
  } else if (reviewSentTotal < minSends) {
    recommendation = `Llevás ${reviewSentTotal} envío(s) revisado(s). Con ${minSends} o más podremos recomendar el modo automático.`;
  } else if (readyForAuto) {
    recommendation = `El ${unchangedRate}% se envió sin editar. Buen momento para probar respuesta automática.`;
  } else if (unchangedRate != null && unchangedRate >= 70) {
    recommendation = `El ${unchangedRate}% se envió sin editar. Cerca del objetivo (${Math.round(rate * 100)}%). Revisá las que editaste y ajustá el prompt si hace falta.`;
  } else {
    recommendation = `Solo el ${unchangedRate ?? 0}% se envió sin editar. Seguí en modo sugerencias y refiná las instrucciones extra de la IA.`;
  }

  return {
    totalGenerated,
    pending,
    sentUnchanged,
    sentEdited,
    rejected,
    autoSent,
    reviewSentTotal,
    unchangedRate,
    minReviewSendsForReady: minSends,
    readyRateThreshold: Math.round(rate * 100),
    readyForAuto,
    recommendation
  };
}

function hasGeminiKey(): boolean {
  return !!(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
}
function hasGroqKey(): boolean {
  return !!(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim());
}
function hasOpenAiKey(): boolean {
  return !!(process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim());
}

/** Misma IA que el bot de WhatsApp (OpenRouter vía el servicio whatsapp-bot). */
function lupoBotAiUrl(): string {
  return (process.env.LUPO_BOT_AI_URL || '').trim().replace(/\/$/, '');
}
function hasLupoBot(): boolean {
  return !!(lupoBotAiUrl() && process.env.HUB_AI_KEY && process.env.HUB_AI_KEY.trim());
}

function ollamaBaseUrl(): string {
  const raw = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').trim();
  return raw.replace(/\/$/, '');
}

function hasOllama(): boolean {
  const explicit = (process.env.LLM_PROVIDER || process.env.AI_PROVIDER || '').trim().toLowerCase() === 'ollama';
  if (explicit) return true;
  return !!(process.env.OLLAMA_BASE_URL && process.env.OLLAMA_BASE_URL.trim());
}

export type LlmProviderId = 'lupobot' | 'gemini' | 'groq' | 'openai' | 'ollama';

/** Orden por defecto: primero opciones con tier gratuito en la nube; Ollama si es el único configurado. */
function resolveProvider(): LlmProviderId | null {
  const explicit = (process.env.LLM_PROVIDER || process.env.AI_PROVIDER || '').trim().toLowerCase();
  if ((explicit === 'lupobot' || !explicit) && hasLupoBot()) return 'lupobot';
  if (explicit === 'ollama' && hasOllama()) return 'ollama';
  if (explicit === 'gemini' && hasGeminiKey()) return 'gemini';
  if (explicit === 'groq' && hasGroqKey()) return 'groq';
  if (explicit === 'openai' && hasOpenAiKey()) return 'openai';
  if (explicit && explicit !== 'lupobot') return null;

  if (hasGeminiKey()) return 'gemini';
  if (hasGroqKey()) return 'groq';
  if (hasOpenAiKey()) return 'openai';
  if (hasOllama()) return 'ollama';
  return null;
}

/** Compatibilidad: “hay algún LLM configurado”. */
export function openAiConfigured(): boolean {
  return resolveProvider() !== null;
}

export function llmConfigured(): boolean {
  return resolveProvider() !== null;
}

export function getLlmStatus(): {
  configured: boolean;
  provider: LlmProviderId | null;
  label: string;
} {
  const provider = resolveProvider();
  const labels: Record<LlmProviderId, string> = {
    lupobot: 'Misma IA que el bot de WhatsApp (Claude vía OpenRouter)',
    gemini: 'Google Gemini (gratis en AI Studio)',
    groq: 'Groq (gratis)',
    openai: 'OpenAI (de pago)',
    ollama: `Ollama local (${process.env.OLLAMA_MODEL?.trim() || 'llama3.2'})`
  };
  return {
    configured: provider !== null,
    provider,
    label: provider ? labels[provider] : 'Ninguna clave configurada'
  };
}

/** Modelo estable actual (Google dejó de exponer gemini-1.5-flash en v1beta para muchas cuentas). */
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_FALLBACK_MODELS = ['gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-flash-latest'] as const;

function isGeminiModelNotFound(err: unknown): boolean {
  if (!axios.isAxiosError(err)) return false;
  if (err.response?.status === 404) return true;
  const e = err.response?.data as { error?: { status?: string } } | undefined;
  return e?.error?.status === 'NOT_FOUND';
}

function geminiModelAttempts(): string[] {
  const fromEnv = process.env.GEMINI_MODEL?.trim();
  const primary = fromEnv || DEFAULT_GEMINI_MODEL;
  const rest = GEMINI_FALLBACK_MODELS.filter((m) => m !== primary);
  return [primary, ...rest];
}

const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
let catalogCache: { text: string; at: number } | null = null;

function catalogEnabled(): boolean {
  const v = (process.env.ML_QUESTIONS_AI_CATALOG_ENABLED || 'true').trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'no';
}

function maxCatalogRows(): number {
  const n = parseInt(process.env.ML_QUESTIONS_AI_CATALOG_MAX_ROWS || '600', 10);
  return Math.min(5000, Math.max(50, Number.isFinite(n) ? n : 600));
}

function maxCatalogChars(): number {
  const n = parseInt(process.env.ML_QUESTIONS_AI_CATALOG_MAX_CHARS || '14000', 10);
  return Math.min(100000, Math.max(2000, Number.isFinite(n) ? n : 14000));
}

/** Resumen de variantes en LupoHub para contexto de IA (preguntas ML). */
export async function buildLocalCatalogSummaryForMlQuestions(): Promise<string> {
  if (!catalogEnabled()) return '';
  try {
    const limit = maxCatalogRows();
    const rows = await query(
      `SELECT
         p.name AS product_name,
         p.category,
         p.sku AS base_sku,
         COALESCE(NULLIF(TRIM(pv.external_sku), ''), NULLIF(TRIM(pv.sku), '')) AS variant_sku,
         sz.size_code AS size_code,
         COALESCE(sz.name, '') AS size_name,
         c.name AS color_name,
         COALESCE(st.stock, 0) AS stock,
         p.mercado_libre_id AS ml_product,
         pv.mercado_libre_item_id AS ml_variant_item
       FROM products p
       INNER JOIN product_colors pc ON pc.product_id = p.id
       INNER JOIN product_variants pv ON pv.product_color_id = pc.id
       LEFT JOIN sizes sz ON sz.id = pv.size_id
       LEFT JOIN colors c ON c.id = pc.color_id
       LEFT JOIN stocks st ON st.variant_id = pv.id
       ORDER BY p.name ASC, variant_sku ASC
       LIMIT ?`,
      [limit]
    );

    if (!rows?.length) {
      return '(No hay variantes cargadas en LupoHub.)';
    }

    const lines: string[] = [];
    for (const r of rows as any[]) {
      const sku = (r.variant_sku || r.base_sku || '—').toString().trim();
      const talle = [r.size_code, r.size_name].filter(Boolean).join(' ').trim() || '—';
      const color = (r.color_name || '—').toString();
      const ml = (r.ml_variant_item || r.ml_product || '').toString().trim();
      const mlBit = ml ? ` | ML:${ml}` : '';
      lines.push(
        `- ${sku} | ${String(r.product_name || '').trim()} | Cat:${r.category || '—'} | Talle:${talle} | Color:${color} | Stock:${Number(r.stock) || 0}${mlBit}`
      );
    }

    let text = lines.join('\n');
    const maxC = maxCatalogChars();
    let truncated = false;
    if (text.length > maxC) {
      text = text.slice(0, maxC - 60) + '\n… (catálogo truncado por límite de contexto)';
      truncated = true;
    }
    const head = `Listado de ${rows.length} variantes en LupoHub${truncated ? ' (parcial)' : ''}:\n`;
    return head + text;
  } catch (e: any) {
    console.warn('[ML Questions AI] Catálogo local:', e?.message || e);
    return '(No se pudo cargar el catálogo LupoHub.)';
  }
}

async function getCachedCatalogSummary(): Promise<string> {
  if (!catalogEnabled()) return '';
  const now = Date.now();
  if (catalogCache && now - catalogCache.at < CATALOG_CACHE_TTL_MS) {
    return catalogCache.text;
  }
  const text = await buildLocalCatalogSummaryForMlQuestions();
  catalogCache = { text, at: now };
  return text;
}

const ML_SIZE_CHART_MAX_CHARS = 14000;

function webSearchEnabled(): boolean {
  const v = (process.env.ML_QUESTIONS_AI_WEB_SEARCH || 'true').trim().toLowerCase();
  return v !== '0' && v !== 'false' && v !== 'no';
}

/** Atributos ML útiles para buscar el producto en internet (marca, modelo, etc.). */
function extractItemSearchHints(item: any): string {
  const lines: string[] = [];
  const attrs = Array.isArray(item?.attributes) ? item.attributes : [];
  const pick = (ids: string[]): string | null => {
    for (const id of ids) {
      const a = attrs.find((x: any) => String(x?.id || '').toUpperCase() === id.toUpperCase());
      if (!a) continue;
      const name = a.value_name ?? a.value_id;
      if (name != null && String(name).trim()) return String(name).trim();
      if (Array.isArray(a.values) && a.values[0]?.name) return String(a.values[0].name).trim();
    }
    return null;
  };
  const brand = pick(['BRAND', 'MARCA']);
  const model = pick(['MODEL', 'MODELO']);
  const line = pick(['LINE', 'LINEA']);
  const gender = pick(['GENDER', 'GÉNERO', 'GENERO']);
  const material = pick(['MATERIAL', 'MAIN_MATERIAL', 'FABRIC']);
  if (brand) lines.push(`Marca: ${brand}`);
  if (model) lines.push(`Modelo: ${model}`);
  if (line) lines.push(`Línea: ${line}`);
  if (gender) lines.push(`Género: ${gender}`);
  if (material) lines.push(`Material: ${material}`);
  if (item?.category_id) lines.push(`Categoría ML: ${item.category_id}`);
  return lines.length ? lines.join('\n') : '';
}

function buildMlQuestionUserPrompt(params: {
  catalogSummary: string;
  itemListingId: string;
  itemTitle: string;
  itemSearchHints?: string;
  description: string;
  sizeGuideFromMl: string;
  questionText: string;
}): string {
  const cat = params.catalogSummary?.trim();
  const catBlock = cat
    ? `Catálogo LupoHub (inventario interno; puede estar incompleto o truncado):\n${cat}\n\n---\n\n`
    : '';
  const lupoGuideBlock = `Guía oficial de talles Lupo (base para recomendar qué talle pedir):\n${LUPO_SIZE_GUIDE_TEXT}\n\n---\n\n`;
  const guide = params.sizeGuideFromMl?.trim();
  const guideBlock = guide
    ? `Guía de talles (Mercado Libre, publicación actual; complemento del modelo):\n${guide}\n\n---\n\n`
    : '';
  const hints = params.itemSearchHints?.trim();
  const hintsBlock = hints ? `Datos del ítem para buscar en internet si hace falta:\n${hints}\n\n` : '';
  return (
    `${catBlock}` +
    `Publicación de Mercado Libre donde está la pregunta (ID ítem: ${params.itemListingId}):\n` +
    `Título: ${params.itemTitle}\n\n` +
    `${hintsBlock}` +
    `${lupoGuideBlock}` +
    `${guideBlock}` +
    `Descripción (texto plano):\n${params.description || '(sin descripción)'}\n\n` +
    `Pregunta del comprador:\n${params.questionText}\n\n` +
    `(Si la pregunta es de talle, recomendá usando la Guía oficial de talles Lupo según el tipo de prenda. Si la respuesta no está en la ficha ni en el catálogo, buscá en internet el producto por título/marca/modelo antes de decir que no lo sabés. Escribí solo el texto final para el comprador: corto, natural y sin nombrar fuentes.)`
  );
}

function isGeminiToolConfigError(err: unknown): boolean {
  if (!axios.isAxiosError(err)) return false;
  const st = err.response?.status;
  if (st === 400 || st === 422) return true;
  const msg = JSON.stringify(err.response?.data || '').toLowerCase();
  return msg.includes('google_search') || msg.includes('tool') || msg.includes('googlesearch');
}

async function callGeminiAnswer(params: { userPrompt: string; extraSystem?: string | null }): Promise<string> {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) throw new Error('GEMINI_API_KEY no configurada');

  const system = [DEFAULT_SYSTEM, params.extraSystem?.trim()].filter(Boolean).join('\n\n');
  const user = params.userPrompt;
  const useWebSearch = webSearchEnabled();
  const timeoutMs = useWebSearch ? 120000 : 60000;

  let lastErr: unknown;
  for (const model of geminiModelAttempts()) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const attempts: Array<{ label: string; body: Record<string, unknown> }> = [];
    if (useWebSearch) {
      attempts.push({
        label: 'google_search',
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 4096 }
        }
      });
      attempts.push({
        label: 'googleSearch',
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          tools: [{ googleSearch: {} }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 4096 }
        }
      });
    }
    attempts.push({
      label: 'plain',
      body: {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: 4096 }
      }
    });

    for (const attempt of attempts) {
      if (attempt.label !== 'plain' && !useWebSearch) continue;
      try {
        const res = await axios.post(url, attempt.body, {
          headers: { 'Content-Type': 'application/json' },
          timeout: timeoutMs
        });

        const cand = res.data?.candidates?.[0];
        const finish = cand?.finishReason;
        if (finish && finish !== 'STOP') {
          console.warn(`[ML Questions AI] Gemini finishReason=${finish} (respuesta puede estar incompleta)`);
        }
        const grounding = res.data?.candidates?.[0]?.groundingMetadata;
        if (grounding && attempt.label !== 'plain') {
          const queries = grounding?.webSearchQueries || grounding?.searchEntryPoint;
          console.log('[ML Questions AI] Gemini usó búsqueda web', queries ? JSON.stringify(queries).slice(0, 200) : '');
        }
        const block = finish && finish !== 'STOP' ? ` (${finish})` : '';
        const text =
          cand?.content?.parts?.map((p: { text?: string }) => p.text || '').join('')?.trim() || '';
        if (!text) throw new Error(`Gemini no devolvió texto${block}`);
        return truncateAnswer(text);
      } catch (err) {
        lastErr = err;
        if (attempt.label !== 'plain' && isGeminiToolConfigError(err)) {
          console.warn(`[ML Questions AI] Búsqueda web no disponible (${model}, ${attempt.label}), probando…`);
          continue;
        }
        if (isGeminiModelNotFound(err)) break;
        if (attempt.label === 'plain') throw err;
      }
    }
    if (isGeminiModelNotFound(lastErr)) {
      console.warn(`[ML Questions AI] Modelo Gemini no disponible (${model}), probando siguiente…`);
      continue;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Gemini: sin modelo disponible');
}

async function callGroqAnswer(params: { userPrompt: string; extraSystem?: string | null }): Promise<string> {
  const key = process.env.GROQ_API_KEY?.trim();
  if (!key) throw new Error('GROQ_API_KEY no configurada');

  const model = process.env.GROQ_MODEL?.trim() || 'llama-3.1-8b-instant';
  const system = [DEFAULT_SYSTEM, params.extraSystem?.trim()].filter(Boolean).join('\n\n');
  const user = params.userPrompt;

  const res = await axios.post(
    GROQ_URL,
    {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0.4,
      max_tokens: 2048
    },
    {
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    }
  );

  const text = res.data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Groq no devolvió texto');
  return truncateAnswer(text);
}

async function callOpenAiAnswer(params: { userPrompt: string; extraSystem?: string | null }): Promise<string> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error('OPENAI_API_KEY no configurada en el servidor');

  const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  const system = [DEFAULT_SYSTEM, params.extraSystem?.trim()].filter(Boolean).join('\n\n');

  const user = params.userPrompt;

  const res = await axios.post(
    OPENAI_URL,
    {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0.4,
      max_tokens: 2048
    },
    {
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json'
      },
      timeout: 60000
    }
  );

  const text = res.data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('OpenAI no devolvió texto');
  return truncateAnswer(text);
}

async function callLupoBotAnswer(params: { userPrompt: string; extraSystem?: string | null }): Promise<string> {
  const system = [DEFAULT_SYSTEM, params.extraSystem?.trim()].filter(Boolean).join('\n\n');
  const res = await axios.post(
    `${lupoBotAiUrl()}/hub/ai`,
    { system, user: params.userPrompt, max_tokens: 1200 },
    {
      headers: { 'Content-Type': 'application/json', 'x-hub-ai': process.env.HUB_AI_KEY!.trim() },
      timeout: 180000,
      validateStatus: () => true
    }
  );
  const text = res.data?.text?.trim();
  if (res.status !== 200 || !text) throw new Error(`IA del bot: ${res.data?.error || 'HTTP ' + res.status}`);
  return truncateAnswer(text);
}

/** Proveedor de respaldo si la IA del bot falla (el que estaba antes). */
function fallbackProvider(): LlmProviderId | null {
  if (hasGeminiKey()) return 'gemini';
  if (hasGroqKey()) return 'groq';
  if (hasOpenAiKey()) return 'openai';
  return null;
}

async function callOllamaAnswer(params: { userPrompt: string; extraSystem?: string | null }): Promise<string> {
  const model = process.env.OLLAMA_MODEL?.trim() || 'llama3.2';
  const system = [DEFAULT_SYSTEM, params.extraSystem?.trim()].filter(Boolean).join('\n\n');
  const url = `${ollamaBaseUrl()}/v1/chat/completions`;
  const timeoutMs = Math.min(
    300000,
    Math.max(30000, parseInt(process.env.OLLAMA_TIMEOUT_MS || '120000', 10) || 120000)
  );

  const res = await axios.post(
    url,
    {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: params.userPrompt }
      ],
      temperature: 0.4,
      stream: false
    },
    {
      headers: { 'Content-Type': 'application/json' },
      timeout: timeoutMs
    }
  );

  const text = res.data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Ollama no devolvió texto');
  return truncateAnswer(text);
}

async function generateLlmAnswer(params: {
  itemTitle: string;
  itemSearchHints?: string;
  description: string;
  questionText: string;
  extraSystem?: string | null;
  catalogSummary: string;
  itemListingId: string;
  /** Texto derivado de GET /catalog/charts/{SIZE_GRID_ID} cuando la publicación tiene guía ML. */
  sizeGuideFromMl?: string;
}): Promise<string> {
  const provider = resolveProvider();
  if (!provider) {
    throw new Error(
      'Ningún proveedor de IA configurado. Opciones: GEMINI_API_KEY, GROQ_API_KEY, OPENAI_API_KEY, o Ollama local (LLM_PROVIDER=ollama).'
    );
  }
  const userPrompt = buildMlQuestionUserPrompt({
    catalogSummary: params.catalogSummary,
    itemListingId: params.itemListingId,
    itemTitle: params.itemTitle,
    itemSearchHints: params.itemSearchHints,
    description: params.description,
    sizeGuideFromMl: params.sizeGuideFromMl ?? '',
    questionText: params.questionText
  });
  const common = { userPrompt, extraSystem: params.extraSystem };
  if (provider === 'lupobot') {
    try {
      return await callLupoBotAnswer(common);
    } catch (e) {
      const fb = fallbackProvider();
      console.warn(`[ML Questions AI] IA del bot falló (${(e as Error)?.message}); ${fb ? 'uso ' + fb : 'sin respaldo'}`);
      if (fb === 'gemini') return callGeminiAnswer(common);
      if (fb === 'groq') return callGroqAnswer(common);
      if (fb === 'openai') return callOpenAiAnswer(common);
      throw e;
    }
  }
  if (provider === 'gemini') return callGeminiAnswer(common);
  if (provider === 'groq') return callGroqAnswer(common);
  if (provider === 'ollama') return callOllamaAnswer(common);
  return callOpenAiAnswer(common);
}

/** ML suele aceptar hasta ~2000 caracteres por respuesta; recortamos solo si el modelo se pasara. */
function truncateAnswer(s: string, max = 2000): string {
  const t = s.trim();
  if (t.length <= max) return t;
  return t.slice(0, max - 3) + '...';
}

type MLToken = { access_token: string; user_id: string };

async function mlGet(accessToken: string, path: string, query?: Record<string, string | number | undefined>) {
  return axios.get(`${ML_API}${path}`, {
    params: { api_version: 4, ...query },
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: 45000
  });
}

async function mlPost(accessToken: string, path: string, body: unknown) {
  return axios.post(`${ML_API}${path}`, body, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    timeout: 45000
  });
}

/** Obtiene una pregunta por ID. */
export async function fetchQuestion(accessToken: string, questionId: string) {
  const res = await mlGet(accessToken, `/questions/${questionId}`);
  return res.data;
}

/** Lista preguntas sin responder del vendedor. */
export async function searchUnansweredQuestions(accessToken: string, sellerId: string, limit = 20) {
  const res = await mlGet(accessToken, `/questions/search`, {
    seller_id: sellerId,
    status: 'UNANSWERED',
    limit: Math.min(Math.max(limit, 1), 50)
  });
  return res.data as { questions?: any[]; total?: number };
}

async function fetchItem(accessToken: string, itemId: string) {
  const res = await mlGet(accessToken, `/items/${encodeURIComponent(itemId)}`, {
    include_attributes: 'all'
  });
  return res.data;
}

async function fetchDescription(accessToken: string, itemId: string): Promise<string> {
  try {
    const res = await mlGet(accessToken, `/items/${encodeURIComponent(itemId)}/description`);
    const plain = res.data?.plain_text ?? res.data?.text ?? '';
    return typeof plain === 'string' ? plain : '';
  } catch {
    return '';
  }
}

/** Valor del atributo SIZE_GRID_ID en ítems ML (ID numérico de la tabla en /catalog/charts). */
function extractSizeGridIdFromItem(item: any): string | null {
  const pick = (attrs: any[] | undefined): string | null => {
    if (!Array.isArray(attrs)) return null;
    const a = attrs.find((x) => String(x?.id || '').toUpperCase() === 'SIZE_GRID_ID');
    if (!a) return null;
    const vid = a.value_id;
    if (vid != null && String(vid).trim() !== '') return String(vid).trim();
    if (Array.isArray(a.values) && a.values.length) {
      const first = a.values[0];
      if (first?.id != null && String(first.id).trim() !== '') return String(first.id).trim();
      const n = first?.name;
      if (n != null && /^\d+$/.test(String(n).trim())) return String(n).trim();
    }
    return null;
  };

  let id = pick(item?.attributes);
  if (id) return id;
  const vars = item?.variations;
  if (Array.isArray(vars)) {
    for (const v of vars) {
      id = pick(v?.attributes);
      if (id) return id;
    }
  }
  return null;
}

/** Convierte la respuesta de GET /catalog/charts/{id} en texto para el prompt. */
function formatMlSizeChartForPrompt(chart: any): string {
  if (!chart || typeof chart !== 'object') return '';
  const lines: string[] = [];
  const names = chart.names && typeof chart.names === 'object' ? chart.names : {};
  const nameStr = [names.MLA, names.MLB, names.MLC, names.MLU]
    .find((n: unknown) => typeof n === 'string' && n.trim())
    ?? Object.values(names).find((n: unknown) => typeof n === 'string' && String(n).trim());
  if (nameStr) lines.push(`Nombre de la guía: ${nameStr}`);
  if (chart.id != null) lines.push(`ID tabla ML: ${chart.id}`);

  const rows = Array.isArray(chart.rows) ? chart.rows : [];
  for (const row of rows) {
    const bits: string[] = [];
    const attrs = Array.isArray(row?.attributes) ? row.attributes : [];
    for (const att of attrs) {
      const label = (att.name || att.id || '').toString().trim();
      const vals = Array.isArray(att.values) ? att.values : [];
      const parts: string[] = [];
      for (const v of vals) {
        if (v?.name != null && String(v.name).trim()) parts.push(String(v.name).trim());
        else if (v?.struct && typeof v.struct.number === 'number') {
          const u = v.struct.unit ? ` ${v.struct.unit}` : '';
          parts.push(`${v.struct.number}${u}`);
        }
      }
      if (label && parts.length) bits.push(`${label}: ${parts.join(' / ')}`);
    }
    if (bits.length) lines.push(`- ${bits.join(' | ')}`);
  }

  let text = lines.join('\n').trim();
  if (text.length > ML_SIZE_CHART_MAX_CHARS) {
    text = text.slice(0, ML_SIZE_CHART_MAX_CHARS - 40) + '\n… (guía truncada por límite de contexto)';
  }
  return text;
}

async function fetchMlSizeChartForPrompt(accessToken: string, chartId: string): Promise<string> {
  const id = String(chartId || '').trim();
  if (!id) return '';
  try {
    /** /catalog/charts no usa el mismo contrato que /items; evitamos api_version en query. */
    const res = await axios.get(`${ML_API}/catalog/charts/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 45000
    });
    return formatMlSizeChartForPrompt(res.data);
  } catch (e: any) {
    const st = e?.response?.status;
    console.warn('[ML Questions AI] Guía de talles:', id, st || e?.message || e);
    return '';
  }
}

function isQuestionUnanswered(q: any): boolean {
  const st = String(q?.status || '').toUpperCase();
  if (st === 'ANSWERED') return false;
  if (q?.answer && String(q.answer?.status || '').toUpperCase() === 'ACTIVE') return false;
  return true;
}

export type ProcessOneResult =
  | { questionId: string; status: 'skipped'; reason: string }
  | { questionId: string; status: 'answered'; preview: string }
  | { questionId: string; status: 'suggested'; preview: string; message?: string }
  | { questionId: string; status: 'error'; message: string };

type QuestionContext = {
  questionId: string;
  itemId: string;
  questionText: string;
  itemTitle: string;
  itemSearchHints: string;
  description: string;
  sizeGuideFromMl: string;
  catalogSummary: string;
};

async function loadQuestionContext(accessToken: string, questionId: string): Promise<QuestionContext | ProcessOneResult> {
  const q = await fetchQuestion(accessToken, questionId);
  if (!isQuestionUnanswered(q)) {
    return { questionId, status: 'skipped', reason: 'Ya respondida o cerrada' };
  }

  const itemId = String(q.item_id || '').trim();
  const questionText = String(q.text || '').trim();
  if (!questionText) {
    return { questionId, status: 'skipped', reason: 'Pregunta vacía' };
  }
  if (!itemId) {
    return { questionId, status: 'skipped', reason: 'Sin publicación asociada' };
  }

  const item = await fetchItem(accessToken, itemId);
  const title = String(item?.title || '(sin título)');
  const itemSearchHints = extractItemSearchHints(item);
  const description = await fetchDescription(accessToken, itemId);
  const sizeGridId = extractSizeGridIdFromItem(item);
  const sizeGuideFromMl = sizeGridId ? await fetchMlSizeChartForPrompt(accessToken, sizeGridId) : '';
  const catalogSummary = await getCachedCatalogSummary();

  return {
    questionId,
    itemId,
    questionText,
    itemTitle: title,
    itemSearchHints,
    description,
    sizeGuideFromMl,
    catalogSummary
  };
}

async function generateAnswerFromContext(
  ctx: QuestionContext,
  extraSystemPrompt?: string | null
): Promise<string> {
  const first = await generateAnswerRaw(ctx, extraSystemPrompt);
  const issues = mlPolicyIssues(first);
  if (!issues.length) return first;
  console.warn(`[ML Questions AI] Respuesta con ${issues.join(', ')}; se reescribe (${ctx.questionId})`);
  const fix = [
    extraSystemPrompt?.trim(),
    `IMPORTANTE: tu respuesta anterior incluía ${issues.join(', ')}, que Mercado Libre prohíbe. Escribí una respuesta nueva sin nada de eso. Respuesta anterior: «${first}»`
  ]
    .filter(Boolean)
    .join('\n\n');
  return generateAnswerRaw(ctx, fix);
}

async function generateAnswerRaw(
  ctx: QuestionContext,
  extraSystemPrompt?: string | null
): Promise<string> {
  return generateLlmAnswer({
    itemTitle: ctx.itemTitle,
    itemSearchHints: ctx.itemSearchHints,
    description: ctx.description,
    questionText: ctx.questionText,
    extraSystem: extraSystemPrompt,
    catalogSummary: ctx.catalogSummary,
    itemListingId: ctx.itemId,
    sizeGuideFromMl: ctx.sizeGuideFromMl
  });
}

export async function publishAnswerToMl(
  accessToken: string,
  questionId: string,
  answerText: string,
  opts?: { sentSource?: 'review' | 'auto'; originalSuggestionText?: string | null }
): Promise<void> {
  const final = truncateAnswer(answerText);
  await mlPost(accessToken, '/answers', {
    question_id: Number(questionId),
    text: final
  });
  await recordSuggestionSent(questionId, {
    sentText: final,
    originalSuggestionText: opts?.originalSuggestionText,
    sentSource: opts?.sentSource ?? 'review'
  });
}

/** Genera sugerencia IA sin publicar en Mercado Libre. */
export async function suggestForQuestion(
  accessToken: string,
  questionId: string,
  opts?: { extraSystemPrompt?: string | null; forceRegenerate?: boolean }
): Promise<ProcessOneResult> {
  const loaded = await loadQuestionContext(accessToken, questionId);
  if ('status' in loaded) return loaded;
  const ctx = loaded;

  if (!opts?.forceRegenerate) {
    const existing = await getSuggestionByQuestionId(questionId);
    if (existing?.status === 'pending' && existing.suggestionText.trim()) {
      return { questionId, status: 'suggested', preview: existing.suggestionText.slice(0, 160) };
    }
  }

  const provider = resolveProvider();
  const answerText = await generateAnswerFromContext(ctx, opts?.extraSystemPrompt);
  await upsertSuggestion({
    questionId,
    itemId: ctx.itemId,
    questionText: ctx.questionText,
    suggestionText: answerText,
    status: 'pending',
    llmProvider: provider
  });

  return { questionId, status: 'suggested', preview: answerText.slice(0, 160) };
}

export async function approveAndSendSuggestion(
  accessToken: string,
  questionId: string,
  text?: string
): Promise<ProcessOneResult> {
  const loaded = await loadQuestionContext(accessToken, questionId);
  if ('status' in loaded) return loaded;

  let answerText = (text ?? '').trim();
  if (!answerText) {
    const existing = await getSuggestionByQuestionId(questionId);
    answerText = existing?.suggestionText?.trim() || '';
  }
  if (!answerText) {
    return { questionId, status: 'error', message: 'No hay texto de respuesta' };
  }

  const existing = await getSuggestionByQuestionId(questionId);
  await publishAnswerToMl(accessToken, questionId, answerText, {
    sentSource: 'review',
    originalSuggestionText: existing?.suggestionText ?? answerText
  });
  return { questionId, status: 'answered', preview: answerText.slice(0, 160) };
}

export async function processOneQuestion(
  accessToken: string,
  questionId: string,
  opts?: { extraSystemPrompt?: string | null; mode?: MlQuestionsAiMode }
): Promise<ProcessOneResult> {
  const mode = opts?.mode ?? 'auto';
  if (mode === 'off') {
    return { questionId, status: 'skipped', reason: 'IA desactivada' };
  }
  if (mode === 'suggest') {
    return suggestForQuestion(accessToken, questionId, { extraSystemPrompt: opts?.extraSystemPrompt });
  }

  const loaded = await loadQuestionContext(accessToken, questionId);
  if ('status' in loaded) return loaded;
  const ctx = loaded;

  const answerText = await generateAnswerFromContext(ctx, opts?.extraSystemPrompt);
  const provider = resolveProvider();
  await upsertSuggestion({
    questionId,
    itemId: ctx.itemId,
    questionText: ctx.questionText,
    suggestionText: answerText,
    status: 'pending',
    llmProvider: provider
  });
  const issues = mlPolicyIssues(answerText);
  if (issues.length) {
    // No se publica sola: queda como sugerencia para revisar a mano.
    return {
      questionId,
      status: 'suggested',
      preview: answerText.slice(0, 160),
      message: `No se envió sola: podría incumplir reglas de Mercado Libre (${issues.join(', ')}). Revisala antes de enviar.`
    };
  }
  await publishAnswerToMl(accessToken, questionId, answerText, {
    sentSource: 'auto',
    originalSuggestionText: answerText
  });

  return { questionId, status: 'answered', preview: answerText.slice(0, 160) };
}

export async function processUnansweredBatch(
  mlToken: MLToken,
  opts?: { limit?: number; extraSystemPrompt?: string | null; mode?: MlQuestionsAiMode }
): Promise<{ processed: number; results: ProcessOneResult[] }> {
  const limit = Math.min(Math.max(opts?.limit ?? 10, 1), 25);
  const search = await searchUnansweredQuestions(mlToken.access_token, mlToken.user_id, limit);
  const questions = search.questions || [];
  const results: ProcessOneResult[] = [];

  for (const q of questions.slice(0, limit)) {
    const id = String(q?.id ?? '');
    if (!id) continue;
    try {
      const r = await processOneQuestion(mlToken.access_token, id, {
        extraSystemPrompt: opts?.extraSystemPrompt,
        mode: opts?.mode
      });
      results.push(r);
      await new Promise((r) => setTimeout(r, 400));
    } catch (e: any) {
      const msg = e?.response?.data?.message || e?.response?.data?.error || e?.message || String(e);
      results.push({ questionId: id, status: 'error', message: String(msg) });
    }
  }

  return { processed: results.length, results };
}

/** Si la configuración y el LLM están activos, procesa preguntas sin responder (webhook o cron). */
export async function runMlQuestionsAiIfEnabled(
  getToken: () => Promise<MLToken | null>,
  opts?: { limit?: number }
): Promise<{ ran: boolean; message?: string; processed?: number; results?: ProcessOneResult[] }> {
  const cfg = await getMlQuestionsAiConfigRow();
  if (cfg.mode === 'off') {
    return { ran: false, message: 'IA de preguntas desactivada' };
  }
  if (!llmConfigured()) {
    return { ran: false, message: 'Ninguna clave de IA configurada (GEMINI_API_KEY, GROQ_API_KEY u OPENAI_API_KEY)' };
  }
  const token = await getToken();
  if (!token) {
    return { ran: false, message: 'Sin token de Mercado Libre' };
  }
  const { processed, results } = await processUnansweredBatch(token, {
    limit: opts?.limit ?? 5,
    extraSystemPrompt: cfg.extraSystemPrompt,
    mode: cfg.mode
  });
  return { ran: true, processed, results };
}
