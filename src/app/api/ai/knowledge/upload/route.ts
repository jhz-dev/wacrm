// ============================================================
// /api/ai/knowledge/upload — sube PDF/texto/Markdown a la KB (S4a).
//
// POST multipart/form-data (agent+), campo `file`:
//   - Solo .pdf/.txt/.md, ≤2 MB, máximo 6 uploads por cuenta.
//   - Extrae el texto en memoria (unpdf para PDF), lo sanitiza y lo
//     guarda en el bucket privado `ai-knowledge` (path account-<id>/...).
//   - Crea `ai_knowledge_documents` con source='upload',
//     source_ref=storage path y status='needs_review' (contenido
//     externo parseado: requiere aprobación admin vía PATCH status
//     active antes de entrar al retrieval).
//   - Reutiliza ingestDocument + resolveEmbeddingsConfig.
// accountId SIEMPRE de la sesión.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/ai/admin-client";
import { resolveEmbeddingsConfig } from "@/lib/ai/config";
import { ingestDocument, type IngestResult } from "@/lib/ai/knowledge";
import {
  extractUploadText,
  UploadTextExtractionError,
} from "@/lib/ai/upload-parse";
import { AiError } from "@/lib/ai/types";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  buildKnowledgeUploadPath,
  contentTypeForUpload,
  KNOWLEDGE_UPLOAD_BUCKET,
  KNOWLEDGE_UPLOAD_MAX_BYTES,
  KNOWLEDGE_UPLOAD_MAX_FILES,
  sanitizeUploadFilename,
  validateKnowledgeUpload,
} from "@/lib/onboarding/business";
import {
  checkRateLimit,
  RATE_LIMITS,
  rateLimitResponse,
} from "@/lib/rate-limit";

const t = getT("Api");

interface UploadedFileLike {
  name: string;
  type: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

function isUploadedFileLike(value: unknown): value is UploadedFileLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.size === "number" &&
    typeof candidate.type === "string" &&
    typeof candidate.arrayBuffer === "function"
  );
}

export async function POST(request: Request) {
  try {
    const { userId, accountId } = await requireRole("agent");
    const limit = checkRateLimit(
      `ai-kb-upload:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const form = await request.formData().catch(() => null);
    if (!form) {
      return NextResponse.json(
        { error: t("ai.knowledge.uploadInvalidForm") },
        { status: 400 },
      );
    }
    const file = form.get("file");
    if (!isUploadedFileLike(file)) {
      return NextResponse.json(
        { error: t("ai.knowledge.uploadMissingFile") },
        { status: 400 },
      );
    }

    const validation = validateKnowledgeUpload({
      filename: file.name,
      mime: file.type,
      size: file.size,
    });
    if (!validation.ok) {
      if (validation.code === "unsupported_type") {
        return NextResponse.json(
          { error: t("ai.knowledge.uploadUnsupportedType") },
          { status: 415 },
        );
      }
      if (validation.code === "too_large") {
        return NextResponse.json(
          {
            error: t("ai.knowledge.uploadTooLarge", {
              maxMb: Math.round(
                (validation.maxBytes ?? KNOWLEDGE_UPLOAD_MAX_BYTES) /
                  (1024 * 1024),
              ),
            }),
          },
          { status: 413 },
        );
      }
      return NextResponse.json(
        { error: t("ai.knowledge.uploadEmptyFile") },
        { status: 400 },
      );
    }

    const admin = supabaseAdmin();

    const { count, error: countErr } = await admin
      .from("ai_knowledge_documents")
      .select("id", { count: "exact", head: true })
      .eq("account_id", accountId)
      .eq("source", "upload");
    if (countErr) {
      console.error("[ai/knowledge/upload] count error:", countErr);
      return NextResponse.json(
        { error: t("ai.knowledge.loadDocsFailed") },
        { status: 500 },
      );
    }
    if ((count ?? 0) >= KNOWLEDGE_UPLOAD_MAX_FILES) {
      return NextResponse.json(
        {
          error: t("ai.knowledge.uploadLimitReached", {
            max: KNOWLEDGE_UPLOAD_MAX_FILES,
          }),
        },
        { status: 400 },
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      return NextResponse.json(
        { error: t("ai.knowledge.uploadEmptyFile") },
        { status: 400 },
      );
    }
    if (bytes.byteLength > KNOWLEDGE_UPLOAD_MAX_BYTES) {
      return NextResponse.json(
        {
          error: t("ai.knowledge.uploadTooLarge", {
            maxMb: Math.round(KNOWLEDGE_UPLOAD_MAX_BYTES / (1024 * 1024)),
          }),
        },
        { status: 413 },
      );
    }

    let text: string;
    try {
      text = await extractUploadText({ bytes, kind: validation.kind });
    } catch (err) {
      if (err instanceof UploadTextExtractionError) {
        return NextResponse.json(
          { error: t("ai.knowledge.uploadUnreadable") },
          { status: 422 },
        );
      }
      console.error("[ai/knowledge/upload] parse error:", err);
      return NextResponse.json(
        { error: t("ai.knowledge.uploadUnreadable") },
        { status: 422 },
      );
    }
    if (!text.trim()) {
      return NextResponse.json(
        { error: t("ai.knowledge.uploadEmptyText") },
        { status: 400 },
      );
    }

    const title = sanitizeUploadFilename(file.name);
    const path = buildKnowledgeUploadPath(accountId, file.name);
    const contentType = contentTypeForUpload(validation.kind, file.name);

    const { error: upErr } = await admin.storage
      .from(KNOWLEDGE_UPLOAD_BUCKET)
      .upload(path, bytes, {
        contentType,
        cacheControl: "3600",
        upsert: false,
      });
    if (upErr) {
      console.error("[ai/knowledge/upload] storage error:", upErr);
      return NextResponse.json(
        { error: t("ai.knowledge.uploadStorageFailed") },
        { status: 500 },
      );
    }

    const { data: doc, error: insErr } = await admin
      .from("ai_knowledge_documents")
      .insert({
        account_id: accountId,
        created_by: userId,
        title,
        content: text,
        source: "upload",
        source_ref: path,
        status: "needs_review",
      })
      .select("id")
      .single();
    if (insErr || !doc) {
      console.error("[ai/knowledge/upload] insert error:", insErr);
      try {
        await admin.storage.from(KNOWLEDGE_UPLOAD_BUCKET).remove([path]);
      } catch {
        // best-effort cleanup
      }
      return NextResponse.json(
        { error: t("ai.knowledge.saveDocFailed") },
        { status: 500 },
      );
    }

    const docId = (doc as { id: string }).id;
    const { config: embeddings } = await resolveEmbeddingsConfig(
      admin,
      accountId,
    );

    const baseResponse = {
      success: true,
      id: docId,
      title,
      source: "upload",
      source_ref: path,
      status: "needs_review",
    };

    let ingest: IngestResult;
    try {
      ingest = await ingestDocument(
        admin,
        accountId,
        { embeddings },
        docId,
        text,
      );
    } catch (err) {
      const message =
        err instanceof AiError ? err.message : t("ai.knowledge.indexingFailed");
      console.error("[ai/knowledge/upload] ingest error:", err);
      return NextResponse.json(
        {
          ...baseResponse,
          warning: t("ai.knowledge.savedNotIndexed", { message }),
        },
        { status: 200 },
      );
    }
    if (ingest.keywordOnly) {
      const message =
        ingest.embedError instanceof AiError
          ? ingest.embedError.message
          : t("ai.knowledge.indexingFailed");
      console.error("[ai/knowledge/upload] embedding error:", ingest.embedError);
      return NextResponse.json(
        {
          ...baseResponse,
          keyword_only: true,
          warning: t("ai.knowledge.savedIndexFailed", { message }),
        },
        { status: 200 },
      );
    }

    return NextResponse.json(baseResponse);
  } catch (err) {
    return toErrorResponse(err);
  }
}
