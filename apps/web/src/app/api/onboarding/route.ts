// ============================================================
// /api/onboarding — estado del wizard self-serve (T5.2).
//
//   GET  (viewer+) → estado persistido (accounts.onboarding_state,
//          071) + detección EN VIVO de los pasos 1 y 2:
//            whatsapp → whatsapp_config.status='connected' (mismo
//                      criterio que dashboard_overview, 059),
//            payments → credenciales Wompi BYOA 'connected'.
//          Las detecciones fallan a `false` (fail-closed: el wizard
//          muestra el paso pendiente, nunca un check mentiroso).
//   POST (agent+)  → tres bodies posibles:
//            { vertical, businessName? } — confirma la vertical:
//              seedVerticalKnowledge best-effort (un fallo de KB NO
//              impide marcar el paso; la siembra es idempotente y se
//              completa después) + persiste la transición.
//            { skipped: true } — cierra el wizard sin pasos.
//            { templatesCompleted: true } — marca el paso opcional de
//              plantillas como completado/omitido (templatesCompletedAt).
//          La escritura va por service role (RLS de accounts pide
//          admin+ para UPDATE; el rol mínimo agent se exige acá,
//          mismo patrón que POST /api/flows). accountId SIEMPRE de
//          la sesión, nunca de input.
//
// El clonado de la plantilla de flow de la vertical NO vive acá: el
// wizard lo dispara contra la API existente (POST /api/flows con
// template_slug) — ver src/lib/onboarding/confirm-vertical.ts.
// ============================================================

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/ai/admin-client";
import { getAiPlanQuota, isQuotaEnforcementEnabled } from "@/lib/ai/quota";
import {
  isVertical,
  seedVerticalKnowledge,
  type SeedVerticalKnowledgeResult,
} from "@/lib/ai/vertical-knowledge";
import { getCurrentAccount, requireRole, toErrorResponse } from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";
import { detectOnboardingSteps } from "@/lib/onboarding/detect";
import {
  isOnboardingFinished,
  normalizeOnboardingState,
  withSkipped,
  withTemplatesCompleted,
  withVerticalCompleted,
  type OnboardingState,
} from "@/lib/onboarding/state";
import { checkRateLimit, RATE_LIMITS, rateLimitResponse } from "@/lib/rate-limit";

const t = getT("Api");

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    // Detección en vivo (fail-closed a false) — delegada en
    // lib/onboarding/detect para respetar la frontera server-only de
    // byoa-config (byoa-boundary.test.ts).
    const detected = await detectOnboardingSteps(ctx.supabase, ctx.accountId);

    const { data: account } = await ctx.supabase
      .from("accounts")
      .select("name, onboarding_state")
      .eq("id", ctx.accountId)
      .maybeSingle();
    const state = normalizeOnboardingState(
      (account as { onboarding_state?: unknown } | null)?.onboarding_state,
    );

    const planQuota = await getAiPlanQuota(supabaseAdmin(), ctx.accountId);
    const quotaEnforcementEnabled = await isQuotaEnforcementEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    });
    const plan =
      planQuota.plan_id !== null
        ? {
            id: planQuota.plan_id,
            name: planQuota.plan_name ?? planQuota.plan_id,
            is_business: planQuota.plan_id === "business",
            enforcement_enabled: quotaEnforcementEnabled,
            plan_max_per_conversation: planQuota.plan_max ?? 10,
            max_per_conversation_override: planQuota.override,
            effective_max_per_conversation:
              planQuota.effective_max ?? planQuota.plan_max ?? 10,
          }
        : null;

    return NextResponse.json({
      state,
      detected,
      accountName:
        (account as { name?: string } | null)?.name ?? ctx.account.name,
      finished: isOnboardingFinished(state, detected),
      plan,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { userId, accountId, account } = await requireRole("agent");

    const limit = checkRateLimit(
      `onboarding:${userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      vertical?: unknown;
      businessName?: unknown;
      skipped?: unknown;
      templatesCompleted?: unknown;
    } | null;
    if (!body) {
      return NextResponse.json(
        { error: t("common.invalidJson") },
        { status: 400 },
      );
    }

    const admin = supabaseAdmin();
    const { data: row } = await admin
      .from("accounts")
      .select("name, onboarding_state")
      .eq("id", accountId)
      .maybeSingle();
    const current = normalizeOnboardingState(
      (row as { onboarding_state?: unknown } | null)?.onboarding_state,
    );
    const nowIso = new Date().toISOString();

    let next: OnboardingState;
    let seed: SeedVerticalKnowledgeResult | null = null;

    if (isVertical(body.vertical)) {
      const fromBody =
        typeof body.businessName === "string" ? body.businessName.trim() : "";
      const accountName =
        (row as { name?: string } | null)?.name ?? account.name;
      const nombreNegocio = fromBody || accountName;
      try {
        // Best-effort: seedVerticalKnowledge ya no lanza por contrato
        // (fallos por documento viajan en `errors`); el catch es el
        // cinturón extra para que NADA impida marcar el paso.
        seed = await seedVerticalKnowledge({
          db: admin,
          accountId,
          vertical: body.vertical,
          nombreNegocio,
        });
      } catch (err) {
        console.error("[onboarding] seed de la vertical falló:", err);
        seed = null;
      }
      next = withVerticalCompleted(current, body.vertical, nombreNegocio, nowIso);
    } else if (body.skipped === true) {
      next = withSkipped(current, nowIso);
    } else if (body.templatesCompleted === true) {
      next = withTemplatesCompleted(current, nowIso);
    } else {
      return NextResponse.json(
        { error: t("onboarding.invalidBody") },
        { status: 400 },
      );
    }

    const { error } = await admin
      .from("accounts")
      .update({ onboarding_state: next })
      .eq("id", accountId);
    if (error) {
      console.error("[onboarding] persistencia del estado falló:", error);
      return NextResponse.json(
        { error: t("common.insertFailed") },
        { status: 500 },
      );
    }

    return NextResponse.json({ state: next, seed });
  } catch (err) {
    return toErrorResponse(err);
  }
}
