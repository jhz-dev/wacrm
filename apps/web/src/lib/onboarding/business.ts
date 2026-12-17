// ============================================================
// Onboarding "tu negocio" — validación y armado de documentos de KB.
//
// Módulo CLIENT-SAFE: lo importa el wizard (S4b) para validar la
// descripción y las respuestas guiadas antes de enviar. Por eso no
// importa runtime de Supabase ni el pipeline de embeddings (solo
// `import type`); `ingestBusinessKnowledge` recibe `ingestDocument`
// inyectado por la API route (server-side), que sí vive en el borde
// server-only.
//
// Reglas:
//  - Descripción libre ≤4000 chars; respuestas guiadas ≤500 c/u;
//    hasta 6 FAQs.
//  - Cada captures crea documentos de `ai_knowledge_documents` con
//    `source` + `source_ref` + `status`.
//  - Precios: heurística determinística grounded en el diseño. Queda
//    `needs_review` (y `retrieveKnowledge` lo excluye hasta que un
//    admin lo aprueba con PATCH status='active'):
//      * el campo explícito de precios (`prices`), y
//      * cualquier contenido de onboarding que mencione precios/plata
//        (descripción, otras respuestas, FAQ), porque si la extracción
//        no es explícitamente confiable preferimos revisión humana.
//    Los uploads (PDF/texto/MD) siempre nacen `needs_review`: son
//    contenido externo parseado, no escrito directamente en el Q&A.
//  - Uploads: `.pdf` / `.txt` / `.md`, ≤2 MB, máximo 6 archivos por
//    cuenta. El parse real vive en `upload-parse.ts` (server-only).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { EmbeddingsConfig } from '@/lib/ai/types';
import type {
  KnowledgeDocumentSource,
  KnowledgeDocumentStatus,
} from '@/lib/ai/knowledge-status';

export const BUSINESS_DESCRIPTION_MAX = 4000;
export const BUSINESS_ANSWER_MAX = 500;
export const BUSINESS_FAQ_MAX_ITEMS = 6;
export const BUSINESS_WEBSITE_URL_MAX = 2048;
export const AI_MAX_PER_CONVERSATION_MIN = 1;
export const AI_MAX_PER_CONVERSATION_MAX = 50;
export const AI_MAX_PER_CONVERSATION_DEFAULT = 10;

export const KNOWLEDGE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;
export const KNOWLEDGE_UPLOAD_MAX_FILES = 6;
export const KNOWLEDGE_UPLOAD_BUCKET = 'ai-knowledge';

export const BUSINESS_PROFILE_STRING_KEYS = [
  'whatYouSell',
  'prices',
  'hours',
  'shipping',
  'policies',
] as const;
export type BusinessProfileStringKey =
  (typeof BUSINESS_PROFILE_STRING_KEYS)[number];

export interface BusinessProfile {
  whatYouSell?: string;
  prices?: string;
  hours?: string;
  shipping?: string;
  policies?: string;
  faq?: string[];
}

export interface BusinessInput {
  businessDescription?: string;
  businessProfile?: BusinessProfile;
  /** URL del sitio web a crawlear (opcional, http/https). */
  websiteUrl?: string;
  /** Ids de documentos ya creados (p. ej. uploads) que se asocian al paso. */
  knowledgeDocIds?: string[];
  /** Override Business de respuestas por conversación (1..50). */
  aiMaxPerConversation?: number;
}

export type BusinessValidationErrorCode =
  | 'invalid_body'
  | 'description_too_long'
  | 'answer_too_long'
  | 'faq_too_many'
  | 'invalid_website_url'
  | 'invalid_ai_max_per_conversation'
  | 'empty';

export type BusinessValidationResult =
  | { ok: true; value: BusinessInput }
  | { ok: false; code: BusinessValidationErrorCode; max?: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function trimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : '';
}

/**
 * Normaliza una URL de sitio web: trim, ≤2048 y http/https válida.
 * Devuelve undefined si es inválida (usado por validación y estado).
 */
export function normalizeBusinessWebsiteUrl(
  raw: unknown,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BUSINESS_WEBSITE_URL_MAX) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    if (!url.hostname) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function isValidBusinessWebsiteUrl(value: string): boolean {
  return normalizeBusinessWebsiteUrl(value) !== undefined;
}

/**
 * Valida el body de POST /api/onboarding/business. En devuelve el
 * payload normalizado (strings trimeados, vacíos omitidos). No lanza.
 */
export function validateBusinessPayload(raw: unknown): BusinessValidationResult {
  if (!isRecord(raw)) return { ok: false, code: 'invalid_body' };

  const value: BusinessInput = {};

  if (raw.businessDescription !== undefined && raw.businessDescription !== null) {
    const description = trimmedString(raw.businessDescription);
    if (description === null) return { ok: false, code: 'invalid_body' };
    if (description.length > BUSINESS_DESCRIPTION_MAX) {
      return {
        ok: false,
        code: 'description_too_long',
        max: BUSINESS_DESCRIPTION_MAX,
      };
    }
    if (description) value.businessDescription = description;
  }

  if (raw.businessProfile !== undefined && raw.businessProfile !== null) {
    if (!isRecord(raw.businessProfile)) return { ok: false, code: 'invalid_body' };
    const profile: BusinessProfile = {};
    for (const key of BUSINESS_PROFILE_STRING_KEYS) {
      const rawValue = raw.businessProfile[key];
      if (rawValue === undefined || rawValue === null) continue;
      const answer = trimmedString(rawValue);
      if (answer === null) return { ok: false, code: 'invalid_body' };
      if (answer.length > BUSINESS_ANSWER_MAX) {
        return { ok: false, code: 'answer_too_long', max: BUSINESS_ANSWER_MAX };
      }
      if (answer) profile[key] = answer;
    }

    const rawFaq = raw.businessProfile.faq;
    if (rawFaq !== undefined && rawFaq !== null) {
      if (!Array.isArray(rawFaq)) return { ok: false, code: 'invalid_body' };
      const faq: string[] = [];
      for (const item of rawFaq) {
        const answer = trimmedString(item);
        if (answer === null) return { ok: false, code: 'invalid_body' };
        if (answer.length > BUSINESS_ANSWER_MAX) {
          return { ok: false, code: 'answer_too_long', max: BUSINESS_ANSWER_MAX };
        }
        if (answer) faq.push(answer);
      }
      if (faq.length > BUSINESS_FAQ_MAX_ITEMS) {
        return {
          ok: false,
          code: 'faq_too_many',
          max: BUSINESS_FAQ_MAX_ITEMS,
        };
      }
      if (faq.length > 0) profile.faq = faq;
    }

    if (Object.keys(profile).length > 0) value.businessProfile = profile;
  }

  if (raw.websiteUrl !== undefined && raw.websiteUrl !== null) {
    const websiteUrl = trimmedString(raw.websiteUrl);
    if (websiteUrl === null) return { ok: false, code: 'invalid_body' };
    if (websiteUrl) {
      if (!isValidBusinessWebsiteUrl(websiteUrl)) {
        return { ok: false, code: 'invalid_website_url' };
      }
      value.websiteUrl = websiteUrl;
    }
  }

  if (raw.knowledgeDocIds !== undefined && raw.knowledgeDocIds !== null) {
    if (!Array.isArray(raw.knowledgeDocIds)) {
      return { ok: false, code: 'invalid_body' };
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of raw.knowledgeDocIds) {
      if (typeof item !== 'string') return { ok: false, code: 'invalid_body' };
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= 50) break;
    }
    if (ids.length > 0) value.knowledgeDocIds = ids;
  }

  if (
    raw.aiMaxPerConversation !== undefined &&
    Object.prototype.hasOwnProperty.call(raw, 'aiMaxPerConversation')
  ) {
    const rawMax = raw.aiMaxPerConversation;
    if (
      typeof rawMax !== 'number' ||
      !Number.isInteger(rawMax) ||
      rawMax < AI_MAX_PER_CONVERSATION_MIN ||
      rawMax > AI_MAX_PER_CONVERSATION_MAX
    ) {
      return { ok: false, code: 'invalid_ai_max_per_conversation' };
    }
    value.aiMaxPerConversation = rawMax;
  }

  if (
    !value.businessDescription &&
    !value.businessProfile &&
    !value.websiteUrl &&
    !value.knowledgeDocIds
  ) {
    return { ok: false, code: 'empty' };
  }

  return { ok: true, value };
}

/**
 * Normalización tolerante para `normalizeOnboardingState`: descarta
 * campos con tipos/largos inválidos en lugar de rechazar todo el estado.
 */
export function normalizeBusinessProfileValue(
  raw: unknown,
): BusinessProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const profile: BusinessProfile = {};
  for (const key of BUSINESS_PROFILE_STRING_KEYS) {
    const value = raw[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > BUSINESS_ANSWER_MAX) continue;
    profile[key] = trimmed;
  }
  if (Array.isArray(raw.faq)) {
    const faq = raw.faq
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(
        (item) => item.length > 0 && item.length <= BUSINESS_ANSWER_MAX,
      )
      .slice(0, BUSINESS_FAQ_MAX_ITEMS);
    if (faq.length > 0) profile.faq = faq;
  }
  return Object.keys(profile).length > 0 ? profile : undefined;
}

const PRICE_SIGNAL_PATTERNS: RegExp[] = [
  /[$€£₡]/,
  /\b(?:cop|usd|eur|ars|mxn|clp|pen)\b/i,
  /\b(?:precio|precios|tarifa|tarifas|cuesta|cuestan|vale|valen|valor|valores|pesos|mil|descuento|promoci[oó]n)\b/i,
  /\d{1,3}(?:[.,]\d{3})+/,
];

/**
 * Heurística determinística de señales de precio. Cualquier documento
 * con match queda en `needs_review`; ver banner del módulo.
 */
export function containsPriceSignals(text: string): boolean {
  return PRICE_SIGNAL_PATTERNS.some((pattern) => pattern.test(text));
}

export interface BusinessDocumentSpec {
  title: string;
  content: string;
  source: KnowledgeDocumentSource;
  source_ref: string;
  status: KnowledgeDocumentStatus;
}

const PROFILE_DOCUMENTS: Record<
  BusinessProfileStringKey,
  { title: string; label: string }
> = {
  whatYouSell: { title: 'Negocio: qué vende', label: 'Qué vende el negocio' },
  prices: { title: 'Negocio: precios', label: 'Precios y tarifas' },
  hours: { title: 'Negocio: horarios', label: 'Horarios de atención' },
  shipping: { title: 'Negocio: envíos', label: 'Envíos y entregas' },
  policies: { title: 'Negocio: políticas', label: 'Políticas del negocio' },
};

/** Arma los documentos de KB del onboarding (puro, testeable). */
export function buildBusinessDocuments(input: BusinessInput): BusinessDocumentSpec[] {
  const docs: BusinessDocumentSpec[] = [];

  if (input.businessDescription) {
    docs.push({
      title: 'Negocio: descripción',
      content: `Descripción del negocio:\n${input.businessDescription}`,
      source: 'onboarding_description',
      source_ref: 'business-description',
      status: containsPriceSignals(input.businessDescription)
        ? 'needs_review'
        : 'active',
    });
  }

  const profile = input.businessProfile;
  if (profile) {
    for (const key of BUSINESS_PROFILE_STRING_KEYS) {
      const answer = profile[key];
      if (!answer) continue;
      const meta = PROFILE_DOCUMENTS[key];
      docs.push({
        title: meta.title,
        content: `${meta.label}:\n${answer}`,
        source: 'onboarding_qa',
        source_ref: `qa:${key}`,
        status:
          key === 'prices' || containsPriceSignals(answer)
            ? 'needs_review'
            : 'active',
      });
    }
    if (profile.faq && profile.faq.length > 0) {
      docs.push({
        title: 'Negocio: preguntas frecuentes',
        content: `Preguntas frecuentes:\n${profile.faq
          .map((item) => `- ${item}`)
          .join('\n')}`,
        source: 'onboarding_qa',
        source_ref: 'qa:faq',
        status: profile.faq.some((item) => containsPriceSignals(item))
          ? 'needs_review'
          : 'active',
      });
    }
  }

  return docs;
}

export interface BusinessDocumentRecord {
  id: string;
  title: string;
  source: KnowledgeDocumentSource;
  source_ref: string;
  status: KnowledgeDocumentStatus;
}

export type BusinessIngestDocumentFn = (
  db: SupabaseClient,
  accountId: string,
  config: { embeddings: EmbeddingsConfig | null },
  documentId: string,
  content: string,
) => Promise<{ keywordOnly: boolean; embedError: unknown }>;

export interface BusinessIngestResult {
  documents: BusinessDocumentRecord[];
  keywordOnly: boolean;
  errors: string[];
}

/**
 * Persiste + indexa (chunk + embed opcional) los documentos del
 * onboarding. Best-effort por documento: un fallo se reporta en
 * `errors` y el resto sigue. No loguea contenido.
 */
export async function ingestBusinessKnowledge(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string | null;
  embeddings: EmbeddingsConfig | null;
  payload: BusinessInput;
  ingestDocument: BusinessIngestDocumentFn;
}): Promise<BusinessIngestResult> {
  const specs = buildBusinessDocuments(args.payload);
  const documents: BusinessDocumentRecord[] = [];
  const errors: string[] = [];
  let keywordOnly = false;

  for (const spec of specs) {
    try {
      const { data: doc, error: insErr } = await args.db
        .from('ai_knowledge_documents')
        .insert({
          account_id: args.accountId,
          created_by: args.userId,
          title: spec.title,
          content: spec.content,
          source: spec.source,
          source_ref: spec.source_ref,
          status: spec.status,
        })
        .select('id')
        .single();
      if (insErr || !doc) {
        errors.push(
          `${spec.source_ref}: ${insErr ? insErr.message : 'insert devolvió fila vacía'}`,
        );
        continue;
      }
      const record: BusinessDocumentRecord = {
        id: doc.id as string,
        title: spec.title,
        source: spec.source,
        source_ref: spec.source_ref,
        status: spec.status,
      };
      documents.push(record);
      try {
        const ingest = await args.ingestDocument(
          args.db,
          args.accountId,
          { embeddings: args.embeddings },
          record.id,
          spec.content,
        );
        if (ingest.keywordOnly) keywordOnly = true;
      } catch (err) {
        errors.push(
          `${spec.source_ref}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      errors.push(
        `${spec.source_ref}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!args.embeddings && documents.length > 0) keywordOnly = true;
  return { documents, keywordOnly, errors };
}

// ============================================================
// Upload validation + helpers (client-safe)
// ============================================================

export type KnowledgeUploadKind = 'pdf' | 'text' | 'markdown';

export type UploadValidationErrorCode =
  | 'unsupported_type'
  | 'too_large'
  | 'empty_file';

export type UploadValidationResult =
  | { ok: true; kind: KnowledgeUploadKind }
  | { ok: false; code: UploadValidationErrorCode; maxBytes?: number };

function fileExtension(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1).toLowerCase();
}

function normalizedMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

/** Clasifica el upload por extensión + MIME; null si no soportado. */
export function detectKnowledgeUploadKind(
  filename: string,
  mime: string,
): KnowledgeUploadKind | null {
  const ext = fileExtension(filename);
  const type = normalizedMime(mime);
  if (ext === 'pdf' && (type === '' || type === 'application/pdf')) return 'pdf';
  if (ext === 'txt' && (type === '' || type === 'text/plain')) return 'text';
  if (
    (ext === 'md' || ext === 'markdown') &&
    (type === '' ||
      type === 'text/markdown' ||
      type === 'text/x-markdown' ||
      type === 'text/plain')
  ) {
    return 'markdown';
  }
  return null;
}

/** Valida tipo y tamaño de un archivo de la KB. No lanza. */
export function validateKnowledgeUpload(args: {
  filename: string;
  mime: string;
  size: number;
}): UploadValidationResult {
  const kind = detectKnowledgeUploadKind(args.filename, args.mime);
  if (!kind) return { ok: false, code: 'unsupported_type' };
  if (!Number.isFinite(args.size) || args.size <= 0) {
    return { ok: false, code: 'empty_file' };
  }
  if (args.size > KNOWLEDGE_UPLOAD_MAX_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      maxBytes: KNOWLEDGE_UPLOAD_MAX_BYTES,
    };
  }
  return { ok: true, kind };
}

/** MIME a guardar en Storage cuando el archivo vino sin tipo. */
export function contentTypeForUpload(
  kind: KnowledgeUploadKind,
  filename: string,
): string {
  if (kind === 'pdf') return 'application/pdf';
  if (kind === 'markdown') return 'text/markdown';
  const ext = fileExtension(filename);
  return ext === 'md' || ext === 'markdown' ? 'text/markdown' : 'text/plain';
}

/** Limpia título/nombre de archivo para mostrar (sin path ni controles). */
export function sanitizeUploadFilename(filename: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? filename)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return base.slice(0, 200) || 'documento';
}

/** Ruta account-scoped en el bucket privado `ai-knowledge`. */
export function buildKnowledgeUploadPath(
  accountId: string,
  filename: string,
  now: number = Date.now(),
): string {
  const base = sanitizeUploadFilename(filename);
  const ext = fileExtension(base) || 'txt';
  const stem =
    base
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40) || 'documento';
  return `account-${accountId}/${now}-${stem}.${ext}`;
}

/**
 * Normaliza texto extraído (TXT/MD/PDF): Unicode NFC, sin BOM, sin
 * caracteres de control (conserva \n y \t), línea nueva canónica,
 * espacios finales recortados y como máximo una línea en blanco.
 */
export function sanitizeKnowledgeText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
