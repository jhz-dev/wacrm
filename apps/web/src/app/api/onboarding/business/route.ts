// ============================================================
// /api/onboarding/business — captura "tu negocio" (S4a).
//
// POST (agent+):
//   body: { businessDescription?, businessProfile?{ whatYouSell?,
//           prices?, hours?, shipping?, policies?, faq?: string[] },
//           websiteUrl?, knowledgeDocIds?: string[] }
//   - Valida con lib/onboarding/business (descripción ≤4000, respuestas
//     ≤500, ≤6 FAQs, websiteUrl http/https ≤2048, al menos un dato).
//   - Crea `ai_knowledge_documents` con source/status + ingesta chunks
//     vía ingestDocument (precios → needs_review; ver business.ts).
//   - Si hay websiteUrl: crawl acotado (lib/ai/web-ingest, server-only)
//     y un documento source='web' needs_review por página (best-effort).
//   - Asocia ids de documentos ya existentes SOLO si pertenecen a la
//     cuenta en sesión.
//   - Persiste `accounts.onboarding_state` (service role, mismo patrón
//     que /api/onboarding) con kbCapturedAt.
// accountId SIEMPRE de la sesión, nunca de input.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/ai/admin-client";
import { resolveEmbeddingsConfig } from "@/lib/ai/config";
import { ingestDocument } from "@/lib/ai/knowledge";
import { getAiPlanQuota, isQuotaEnforcementEnabled } from "@/lib/ai/quota";
import { ingestWebKnowledge } from "@/lib/ai/web-ingest";
import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import {
  ingestBusinessKnowledge,
  validateBusinessPayload,
  type BusinessValidationErrorCode,
} from "@/lib/onboarding/business";
import {
  normalizeOnboardingState,
  withBusinessCaptured,
} from "@/lib/onboarding/state";
import {
  checkRateLimit,
  RATE_LIMITS,
  rateLimitResponse,
} from "@/lib/rate-limit";

const t = getT("Api");

const VALIDATION_ERROR_KEYS: Record<BusinessValidationErrorCode, string> = {
  invalid_body: "onboarding.businessInvalid",
  description_too_long: "onboarding.businessDescriptionTooLong",
  answer_too_long: "onboarding.businessAnswerTooLong",
  faq_too_many: "onboarding.businessFaqTooMany",
  invalid_website_url: "onboarding.businessInvalidWebsiteUrl",
  invalid_ai_max_per_conversation: "onboarding.businessAiMaxInvalid",
  empty: "onboarding.businessEmpty",
};

export async function POST(request: Request) {
  try {
    const { userId, accountId } = await requireRole("agent");

    const limit = checkRateLimit(
      `onboarding-business:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as unknown;
    if (body === null || body === undefined) {
      return NextResponse.json(
        { error: t("common.invalidJson") },
        { status: 400 },
      );
    }

    const validation = validateBusinessPayload(body);
    if (!validation.ok) {
      const key = VALIDATION_ERROR_KEYS[validation.code];
      const error =
        validation.max !== undefined
          ? t(key, { max: validation.max })
          : t(key);
      return NextResponse.json({ error }, { status: 400 });
    }
    const value = validation.value;

    const admin = supabaseAdmin();

    // Override de respuestas por conversación: solo Business con
    // enforcement ON. Se valida antes de tocar documentos/estado para
    // que un intento no autorizado no deje efectos parciales.
    if (value.aiMaxPerConversation !== undefined) {
      const planQuota = await getAiPlanQuota(admin, accountId);
      const quotaEnforcementEnabled = await isQuotaEnforcementEnabled({
        userId,
        accountId,
      });
      if (
        !quotaEnforcementEnabled ||
        planQuota.plan_id !== "business" ||
        !planQuota.can_override
      ) {
        return NextResponse.json(
          { error: t("onboarding.businessAiMaxNotAllowed") },
          { status: 403 },
        );
      }
    }

    const { data: row, error: rowErr } = await admin
      .from("accounts")
      .select("onboarding_state")
      .eq("id", accountId)
      .maybeSingle();
    if (rowErr) {
      console.error("[onboarding/business] state read failed:", rowErr);
      return NextResponse.json(
        { error: t("common.internalServerError") },
        { status: 500 },
      );
    }
    const current = normalizeOnboardingState(
      (row as { onboarding_state?: unknown } | null)?.onboarding_state,
    );

    // Ids provistos por el cliente (p. ej. uploads previos): solo se
    // asocian los que existen en ESTA cuenta (aislamiento estricto).
    let ownedProvidedIds: string[] = [];
    if (value.knowledgeDocIds && value.knowledgeDocIds.length > 0) {
      const { data: owned, error: ownedErr } = await admin
        .from("ai_knowledge_documents")
        .select("id")
        .eq("account_id", accountId)
        .in("id", value.knowledgeDocIds);
      if (ownedErr) {
        console.error("[onboarding/business] doc ownership read failed:", ownedErr);
        return NextResponse.json(
          { error: t("ai.knowledge.loadDocsFailed") },
          { status: 500 },
        );
      }
      const ownedSet = new Set(
        ((owned ?? []) as { id: string }[]).map((doc) => doc.id),
      );
      ownedProvidedIds = value.knowledgeDocIds.filter((id) => ownedSet.has(id));
    }

    const hasContent = Boolean(
      value.businessDescription || value.businessProfile,
    );
    const hasWebsite = Boolean(value.websiteUrl);
    let documents: Awaited<
      ReturnType<typeof ingestBusinessKnowledge>
    >["documents"] = [];
    let keywordOnly = false;
    let errors: string[] = [];
    let webCrawl: { pages: number; failed: number } | null = null;

    let embeddings: Awaited<
      ReturnType<typeof resolveEmbeddingsConfig>
    >["config"] = null;
    if (hasContent || hasWebsite) {
      const resolved = await resolveEmbeddingsConfig(admin, accountId);
      embeddings = resolved.config;
    }

    if (hasContent) {
      const result = await ingestBusinessKnowledge({
        db: admin,
        accountId,
        userId,
        embeddings,
        payload: {
          businessDescription: value.businessDescription,
          businessProfile: value.businessProfile,
        },
        ingestDocument,
      });
      documents = result.documents;
      keywordOnly = result.keywordOnly;
      errors = result.errors;
    }

    if (value.websiteUrl) {
      const webResult = await ingestWebKnowledge({
        db: admin,
        accountId,
        userId,
        embeddings,
        rootUrl: value.websiteUrl,
        ingestDocument,
      });
      documents = [...documents, ...webResult.documents];
      keywordOnly = keywordOnly || webResult.keywordOnly;
      errors = [...errors, ...webResult.errors];
      webCrawl = {
        pages: webResult.documents.length,
        failed: webResult.errors.length,
      };
    }

    const allDocIds = [
      ...ownedProvidedIds,
      ...documents.map((doc) => doc.id),
    ];
    if (allDocIds.length === 0) {
      return NextResponse.json(
        { error: t("onboarding.businessSaveFailed"), errors },
        { status: 500 },
      );
    }

    const next = withBusinessCaptured(
      current,
      {
        businessDescription: value.businessDescription,
        businessProfile: value.businessProfile,
        websiteUrl: value.websiteUrl,
      },
      allDocIds,
      new Date().toISOString(),
    );

    const accountPatch: Record<string, unknown> = { onboarding_state: next };
    if (value.aiMaxPerConversation !== undefined) {
      accountPatch.ai_max_per_conversation_override =
        value.aiMaxPerConversation;
    }
    const { error: updateErr } = await admin
      .from("accounts")
      .update(accountPatch)
      .eq("id", accountId);
    if (updateErr) {
      console.error("[onboarding/business] state persist failed:", updateErr);
      return NextResponse.json(
        { error: t("common.insertFailed") },
        { status: 500 },
      );
    }

    return NextResponse.json({
      state: next,
      documents,
      attached_document_ids: ownedProvidedIds,
      keyword_only: keywordOnly,
      errors,
      web_crawl: webCrawl,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
