// ============================================================
// Knowledge-base UI client helpers (S4b).
//
// Client-safe: talks HTTP to /api/ai/knowledge and its sub-routes,
// never imports Supabase, embeddings, config or SSRF modules. Each
// helper takes an injectable `fetchImpl` so tests run in node.
// ============================================================

import {
  KNOWLEDGE_UPLOAD_MAX_BYTES,
  validateKnowledgeUpload,
} from '@/lib/onboarding/business';
import {
  isKnowledgeDocumentStatus,
  type KnowledgeDocumentStatus,
} from '@/lib/ai/knowledge-status';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export type KnowledgeUploadErrorCode =
  | 'unsupported_type'
  | 'too_large'
  | 'empty_file'
  | 'limit_reached'
  | 'unreadable'
  | 'invalid_file'
  | 'failed';

export interface KnowledgeUploadedDoc {
  id: string;
  title: string;
  status: KnowledgeDocumentStatus;
  keywordOnly: boolean;
  warning?: string;
}

export type KnowledgeUploadSuccess = { ok: true } & KnowledgeUploadedDoc;

export interface KnowledgeUploadFailure {
  ok: false;
  code: KnowledgeUploadErrorCode;
  maxBytes?: number;
  maxFiles?: number;
}

export type KnowledgeUploadResult =
  | KnowledgeUploadSuccess
  | KnowledgeUploadFailure;

/** Maps a failed upload HTTP response to a stable UI error code. */
export function mapKnowledgeUploadError(
  status: number,
  body?: unknown,
): KnowledgeUploadFailure {
  if (status === 415) return { ok: false, code: 'unsupported_type' };
  if (status === 413) {
    return {
      ok: false,
      code: 'too_large',
      maxBytes: KNOWLEDGE_UPLOAD_MAX_BYTES,
    };
  }
  if (status === 422) return { ok: false, code: 'unreadable' };
  if (status === 400) {
    // Empty file, unreadable text, or per-account upload limit: the
    // endpoint uses 400 for these; show a generic invalid-file message.
    const rec = isRecord(body) ? body : null;
    const error = typeof rec?.error === 'string' ? rec.error : '';
    if (/archivos|files|upload/i.test(error)) {
      return { ok: false, code: 'limit_reached' };
    }
    return { ok: false, code: 'invalid_file' };
  }
  return { ok: false, code: 'failed' };
}

/**
 * Uploads one file to POST /api/ai/knowledge/upload (multipart `file`).
 * Validates type/size locally first (same rules as the server) so bad
 * files fail fast; server rejections map through mapKnowledgeUploadError.
 */
export async function uploadKnowledgeFile(
  file: File,
  fetchImpl: typeof fetch = fetch,
): Promise<KnowledgeUploadResult> {
  const validation = validateKnowledgeUpload({
    filename: file.name,
    mime: file.type,
    size: file.size,
  });
  if (!validation.ok) {
    if (validation.code === 'unsupported_type') {
      return { ok: false, code: 'unsupported_type' };
    }
    if (validation.code === 'too_large') {
      return {
        ok: false,
        code: 'too_large',
        maxBytes: validation.maxBytes ?? KNOWLEDGE_UPLOAD_MAX_BYTES,
      };
    }
    return { ok: false, code: 'empty_file' };
  }

  const form = new FormData();
  form.append('file', file);

  let res: Response;
  try {
    res = await fetchImpl('/api/ai/knowledge/upload', {
      method: 'POST',
      body: form,
    });
  } catch {
    return { ok: false, code: 'failed' };
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) return mapKnowledgeUploadError(res.status, body);

  const rec = isRecord(body) ? body : {};
  const id = typeof rec.id === 'string' ? rec.id : '';
  if (!id) return { ok: false, code: 'failed' };
  const status = isKnowledgeDocumentStatus(rec.status)
    ? rec.status
    : 'needs_review';
  return {
    ok: true,
    id,
    title: typeof rec.title === 'string' ? rec.title : file.name,
    status,
    keywordOnly: rec.keyword_only === true,
    warning: typeof rec.warning === 'string' ? rec.warning : undefined,
  };
}

export interface KnowledgeDocPatch {
  title?: string;
  content?: string;
  status?: KnowledgeDocumentStatus;
}

export type KnowledgeDocUpdateResult =
  | { ok: true; warning?: string; keywordOnly: boolean }
  | { ok: false; error?: string };

/** PATCH /api/ai/knowledge/[id] (title/content/status + reindex). */
export async function updateKnowledgeDoc(
  id: string,
  patch: KnowledgeDocPatch,
  fetchImpl: typeof fetch = fetch,
): Promise<KnowledgeDocUpdateResult> {
  try {
    const res = await fetchImpl(`/api/ai/knowledge/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const rec = isRecord(body) ? body : {};
      return {
        ok: false,
        error: typeof rec.error === 'string' ? rec.error : undefined,
      };
    }
    const rec = isRecord(body) ? body : {};
    return {
      ok: true,
      warning: typeof rec.warning === 'string' ? rec.warning : undefined,
      keywordOnly: rec.keyword_only === true,
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Builds the PATCH body for approving a needs_review doc. Always sets
 * status='active'; includes title/content only when edited so an
 * untouched approval skips re-chunking/re-embedding.
 */
export function buildReviewPatch(
  original: { title: string; content: string },
  edited: { title: string; content: string },
): KnowledgeDocPatch {
  const patch: KnowledgeDocPatch = { status: 'active' };
  const title = edited.title.trim();
  const content = edited.content.trim();
  if (title && title !== original.title) patch.title = title;
  if (content && content !== original.content) patch.content = content;
  return patch;
}

/** Formats reviewed_at for display; empty string when invalid. */
export function formatReviewedAt(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date);
}
