// ============================================================
// Metering / enforcement de cuota de IA por plan.
//
// Rollback: `ai_quota_enforcement` DB flag off preserva el camino
// legacy (`claim_ai_reply_slot` + `incrementUsage('ai_messages')`).
// On: `claim_ai_reply_quota` reserva cupo atómico ANTES de generar
// (fail-closed), `release_ai_reply_quota` compensa los turnos que no
// terminan en una respuesta saliente del bot, y solo una respuesta
// saliente exitosa queda contada. El tope por conversación es mensual
// (`ai_conversation_usage.replies` del período), no lifetime.
//
// Logs sin PII: solo ids de cuenta/conversación y códigos/mensajes de
// error de la RPC; nunca contenido de mensajes ni credenciales.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'
import {
  FLAG_REGISTRY,
  type EvaluationContext,
} from '@chatteo/feature-flags'

import {
  isFeatureEnabled,
  type FeatureFlagChecker,
} from '@/lib/feature-flags/server'
import {
  LIVE_SUBSCRIPTION_STATUSES,
  type BillingMetric,
} from '@/lib/billing/types'
import { currentPeriodKey } from '@/lib/billing/usage'
import {
  listRemainingAddonPacks,
  type RemainingAddonPack,
} from '@/lib/billing/addons'
import { getT } from '@/lib/i18n/translate'

const t = getT('Notifications')

export type AiQuotaReason =
  | 'allowed'
  | 'no_plan'
  | 'conversation_not_found'
  | 'assigned'
  | 'disabled'
  | 'conversation_limit'
  | 'messages_limit'
  | 'conversations_limit'
  | 'error'

export interface AiQuotaClaimResult {
  allowed: boolean
  reason: AiQuotaReason
  period: string
  messages_used: number
  messages_limit: number | null
  conversations_used: number
  conversations_limit: number | null
  conversation_replies: number
  conversation_limit: number | null
  /** True when this claim created the conversation's usage row for the
   *  period (so a release should also drop that row). */
  conversation_counted: boolean
}

export interface AiQuotaPerConversation {
  conversation_id: string
  /** Bot replies in the current monthly period (`ai_conversation_usage.replies`). */
  replies: number
  limit: number | null
  remaining: number | null
}

export interface AiPlanQuota {
  plan_id: string | null
  plan_name: string | null
  /** Default del plan para respuestas por conversación. */
  plan_max: number | null
  /** Override configurado en accounts (solo Business lo aplica). */
  override: number | null
  /** Límite efectivo tras aplicar (o ignorar) el override. */
  effective_max: number | null
  ai_conversations_mo: number | null
  ai_messages_mo: number | null
  can_override: boolean
  /** BYOK permitido por el plan (solo Business; fail-closed false). */
  allow_byok: boolean
}

export interface AiQuotaAddons {
  ai_conversations_remaining: number
  active_packs: RemainingAddonPack[]
}

export interface AiQuotaSnapshot {
  period: string
  plan_id: string | null
  plan_name: string | null
  enforcement_enabled: boolean
  /** Business: límites "ilimitados" con fair-use interno. */
  fair_use: boolean
  /** Primer día del período mensual de cuota (YYYY-MM-01). */
  renewal_period: string
  plan_max_per_conversation: number | null
  max_per_conversation_override: number | null
  can_override_max_per_conversation: boolean
  limits: {
    ai_messages_mo: number | null
    ai_conversations_mo: number | null
    ai_max_per_conversation: number | null
  }
  usage: {
    ai_messages: number
    ai_conversations: number
    per_conversation: AiQuotaPerConversation | null
  }
  remaining: {
    ai_messages: number | null
    ai_conversations: number | null
  }
  /** Paid, unexpired one-time AI conversation packs. */
  addons: AiQuotaAddons
  status: {
    messages_exhausted: boolean
    conversations_exhausted: boolean
    exhausted: boolean
  }
}

/** DB-backed `ai_quota_enforcement` flag; registry default OFF. */
export async function isQuotaEnforcementEnabled(
  ctx: EvaluationContext = {},
  deps: { isEnabled?: FeatureFlagChecker } = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled
  try {
    return (await checker('ai_quota_enforcement', ctx)) === true
  } catch {
    return FLAG_REGISTRY.ai_quota_enforcement.defaultEnabled
  }
}

/** Reasons that mean an account/conversation quota ran out. */
export function isQuotaExhaustedReason(reason: AiQuotaReason): boolean {
  return (
    reason === 'messages_limit' ||
    reason === 'conversations_limit' ||
    reason === 'conversation_limit'
  )
}

function emptyClaim(reason: AiQuotaReason, period: string): AiQuotaClaimResult {
  return {
    allowed: false,
    reason,
    period,
    messages_used: 0,
    messages_limit: null,
    conversations_used: 0,
    conversations_limit: null,
    conversation_replies: 0,
    conversation_limit: null,
    conversation_counted: false,
  }
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function numberOrZero(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function normalizeClaimRow(
  raw: Record<string, unknown>,
  fallbackPeriod: string,
): AiQuotaClaimResult {
  const rawReason =
    typeof raw.reason === 'string' ? (raw.reason as AiQuotaReason) : 'error'
  return {
    allowed: raw.allowed === true,
    reason: rawReason,
    period:
      typeof raw.period === 'string' && raw.period
        ? raw.period
        : fallbackPeriod,
    messages_used: numberOrZero(raw.messages_used),
    messages_limit: numberOrNull(raw.messages_limit),
    conversations_used: numberOrZero(raw.conversations_used),
    conversations_limit: numberOrNull(raw.conversations_limit),
    conversation_replies: numberOrZero(raw.conversation_replies),
    conversation_limit: numberOrNull(raw.conversation_limit),
    conversation_counted: raw.conversation_counted === true,
  }
}

/**
 * Atomic quota claim BEFORE generating. Fail-closed: any RPC error or
 * exception returns `allowed: false` with reason `error`, never throws.
 */
export async function claimAiReplyQuota(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<AiQuotaClaimResult> {
  const fallbackPeriod = currentPeriodKey()
  try {
    const { data, error } = await db.rpc('claim_ai_reply_quota', {
      p_account_id: accountId,
      p_conversation_id: conversationId,
    })
    if (error) {
      console.error(
        `[ai quota] claim_ai_reply_quota failed for account ${accountId}:`,
        error.message,
      )
      return emptyClaim('error', fallbackPeriod)
    }
    // PostgREST returns a TABLE RPC as an array of rows; tolerate a
    // bare object too for fakes/callers.
    const row = Array.isArray(data)
      ? (data[0] as Record<string, unknown> | undefined)
      : (data as Record<string, unknown> | null)
    if (!row || typeof row !== 'object') {
      console.error(
        `[ai quota] claim_ai_reply_quota returned no row for account ${accountId}`,
      )
      return emptyClaim('error', fallbackPeriod)
    }
    return normalizeClaimRow(row, fallbackPeriod)
  } catch (err) {
    console.error(
      `[ai quota] claim_ai_reply_quota threw for account ${accountId}:`,
      err instanceof Error ? err.message : err,
    )
    return emptyClaim('error', fallbackPeriod)
  }
}

/**
 * Compensate a claimed slot that did not produce an outbound bot reply.
 * Best-effort: logs and swallows; never throws into the webhook path.
 */
export async function releaseAiReplyQuota(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  releaseConversation: boolean,
): Promise<boolean> {
  try {
    const { data, error } = await db.rpc('release_ai_reply_quota', {
      p_account_id: accountId,
      p_conversation_id: conversationId,
      p_release_conversation: releaseConversation,
    })
    if (error) {
      console.error(
        `[ai quota] release_ai_reply_quota failed for account ${accountId}:`,
        error.message,
      )
      return false
    }
    return data === true
  } catch (err) {
    console.error(
      `[ai quota] release_ai_reply_quota threw for account ${accountId}:`,
      err instanceof Error ? err.message : err,
    )
    return false
  }
}

/**
 * Notify the account's admins (owner/admin profiles; falls back to the
 * account owner) that the AI quota was exhausted. Deduped to one
 * notification per account per billing period. Best-effort: never
 * throws and never blocks the webhook response.
 */
export async function notifyAiQuotaExhausted(
  db: SupabaseClient,
  accountId: string,
  period: string = currentPeriodKey(),
): Promise<number> {
  try {
    const periodStart = `${period}T00:00:00.000Z`
    const { data: existing, error: existingErr } = await db
      .from('notifications')
      .select('id')
      .eq('account_id', accountId)
      .eq('type', 'ai_quota_exhausted')
      .gte('created_at', periodStart)
      .limit(1)
    if (existingErr) {
      console.warn(
        `[ai quota] notification dedupe check failed for account ${accountId}:`,
        existingErr.message,
      )
      return 0
    }
    if (existing && existing.length > 0) return 0

    let recipients: string[] = []
    try {
      const { data: admins, error: adminsErr } = await db
        .from('profiles')
        .select('user_id')
        .eq('account_id', accountId)
        .in('account_role', ['owner', 'admin'])
      if (adminsErr) {
        console.warn(
          `[ai quota] admin lookup failed for account ${accountId}:`,
          adminsErr.message,
        )
      } else {
        recipients = [
          ...new Set(
            (admins ?? [])
              .map((row) =>
                typeof row.user_id === 'string' ? row.user_id : null,
              )
              .filter((id): id is string => Boolean(id)),
          ),
        ]
      }
    } catch (err) {
      console.warn(
        `[ai quota] admin lookup threw for account ${accountId}:`,
        err instanceof Error ? err.message : err,
      )
    }

    if (recipients.length === 0) {
      try {
        const { data: account } = await db
          .from('accounts')
          .select('owner_user_id')
          .eq('id', accountId)
          .maybeSingle()
        const ownerId = (account as { owner_user_id?: string | null } | null)
          ?.owner_user_id
        if (ownerId) recipients = [ownerId]
      } catch {
        // best-effort fallback only
      }
    }
    if (recipients.length === 0) return 0

    const title = t('aiQuotaTitle')
    const body = t('aiQuotaBody')
    let created = 0
    for (const userId of recipients) {
      try {
        const { error } = await db.from('notifications').insert({
          account_id: accountId,
          user_id: userId,
          type: 'ai_quota_exhausted',
          title,
          body,
        })
        if (error) {
          console.error(
            `[ai quota] notification insert failed for account ${accountId}:`,
            error.message,
          )
        } else {
          created += 1
        }
      } catch (err) {
        console.error(
          `[ai quota] notification insert threw for account ${accountId}:`,
          err instanceof Error ? err.message : err,
        )
      }
    }
    return created
  } catch (err) {
    console.error(
      `[ai quota] notifyAiQuotaExhausted failed for account ${accountId}:`,
      err instanceof Error ? err.message : err,
    )
    return 0
  }
}

interface PlanQuotaRow {
  id: string
  name?: string | null
  ai_conversations_mo: number | null
  ai_messages_mo: number | null
  ai_max_per_conversation: number | null
  allow_byok?: boolean | null
}

function emptyPlanQuota(): AiPlanQuota {
  return {
    plan_id: null,
    plan_name: null,
    plan_max: null,
    override: null,
    effective_max: null,
    ai_conversations_mo: null,
    ai_messages_mo: null,
    can_override: false,
    allow_byok: false,
  }
}

function validOverride(value: unknown): number | null {
  const n = numberOrNull(value)
  if (n === null || !Number.isInteger(n) || n < 1 || n > 50) return null
  return n
}

/**
 * Plan vivo de la cuenta (subscription LIVE + plans) y override por
 * cuenta de respuestas por conversación. Scoped siempre a `accountId`.
 * El override SOLO afecta el límite efectivo de Business; en
 * Starter/Pro se expone el valor crudo pero `effective_max` usa el
 * default del plan (misma defensa que `claim_ai_reply_quota`).
 */
export async function getAiPlanQuota(
  db: SupabaseClient,
  accountId: string,
): Promise<AiPlanQuota> {
  const empty = emptyPlanQuota()
  try {
    const { data: subRow, error: subErr } = await db
      .from('subscriptions')
      .select('plan_id')
      .eq('account_id', accountId)
      .in('status', [...LIVE_SUBSCRIPTION_STATUSES])
      .maybeSingle()
    if (subErr) {
      console.error('[ai quota] subscription lookup failed:', subErr.message)
    }
    const planId =
      typeof (subRow as { plan_id?: unknown } | null)?.plan_id === 'string'
        ? (subRow as { plan_id: string }).plan_id
        : null

    let plan: PlanQuotaRow | null = null
    if (planId) {
      const { data: planRow, error: planErr } = await db
        .from('plans')
        .select(
          'id, name, ai_conversations_mo, ai_messages_mo, ai_max_per_conversation, allow_byok',
        )
        .eq('id', planId)
        .maybeSingle()
      if (planErr) {
        console.error('[ai quota] plan lookup failed:', planErr.message)
      }
      plan = (planRow as PlanQuotaRow | null) ?? null
    }

    const { data: accountRow, error: accountErr } = await db
      .from('accounts')
      .select('ai_max_per_conversation_override')
      .eq('id', accountId)
      .maybeSingle()
    if (accountErr) {
      console.error(
        '[ai quota] account override lookup failed:',
        accountErr.message,
      )
    }
    const override = validOverride(
      (accountRow as { ai_max_per_conversation_override?: unknown } | null)
        ?.ai_max_per_conversation_override,
    )

    if (!planId || !plan) {
      return { ...empty, override }
    }

    const canOverride = plan.id === 'business'
    const planMax = numberOrNull(plan.ai_max_per_conversation) ?? 10
    const effectiveMax =
      canOverride && override !== null ? override : planMax

    return {
      plan_id: plan.id,
      plan_name: plan.name ?? null,
      plan_max: planMax,
      override,
      effective_max: effectiveMax,
      ai_conversations_mo: numberOrNull(plan.ai_conversations_mo),
      ai_messages_mo: numberOrNull(plan.ai_messages_mo),
      can_override: canOverride,
      // Fail-closed: any missing/non-true value denies BYOK.
      allow_byok: plan.allow_byok === true,
    }
  } catch (err) {
    console.error(
      '[ai quota] plan quota lookup failed:',
      err instanceof Error ? err.message : err,
    )
    return empty
  }
}

function emptySnapshot(
  period: string,
  enforcementEnabled: boolean,
): AiQuotaSnapshot {
  return {
    period,
    plan_id: null,
    plan_name: null,
    enforcement_enabled: enforcementEnabled,
    fair_use: false,
    renewal_period: period,
    plan_max_per_conversation: null,
    max_per_conversation_override: null,
    can_override_max_per_conversation: false,
    limits: {
      ai_messages_mo: null,
      ai_conversations_mo: null,
      ai_max_per_conversation: null,
    },
    usage: {
      ai_messages: 0,
      ai_conversations: 0,
      per_conversation: null,
    },
    remaining: { ai_messages: null, ai_conversations: null },
    addons: { ai_conversations_remaining: 0, active_packs: [] },
    status: {
      messages_exhausted: false,
      conversations_exhausted: false,
      exhausted: false,
    },
  }
}

/**
 * Plan limits + current-period usage for GET /api/ai/usage. Reads are
 * always scoped to `accountId` (tenancy filter on every table).
 */
export async function getAiQuotaSnapshot(
  db: SupabaseClient,
  accountId: string,
  opts: { now?: Date; conversationId?: string | null } = {},
): Promise<AiQuotaSnapshot> {
  const now = opts.now ?? new Date()
  const period = currentPeriodKey(now)
  const enforcementEnabled = await isQuotaEnforcementEnabled({ accountId })
  const empty = emptySnapshot(period, enforcementEnabled)

  try {
    const planQuota = await getAiPlanQuota(db, accountId)

    const { data: counterRow, error: counterErr } = await db
      .from('usage_counters')
      .select('used')
      .eq('account_id', accountId)
      .eq('period', period)
      .eq('metric', 'ai_messages' satisfies BillingMetric)
      .maybeSingle()
    if (counterErr) {
      console.error('[ai quota] usage counter lookup failed:', counterErr.message)
    }
    const messagesUsed = numberOrZero(
      (counterRow as { used?: unknown } | null)?.used,
    )

    const { data: convRows, error: convErr } = await db
      .from('ai_conversation_usage')
      .select('conversation_id')
      .eq('account_id', accountId)
      .eq('period', period)
    if (convErr) {
      console.error(
        '[ai quota] conversation usage lookup failed:',
        convErr.message,
      )
    }
    const conversationsUsed = Array.isArray(convRows) ? convRows.length : 0

    const conversationsLimit = planQuota.ai_conversations_mo
    const messagesLimit = planQuota.ai_messages_mo
    const perConversationLimit = planQuota.effective_max

    const activePacks = await listRemainingAddonPacks(db, accountId, now)
    const packConversationsRemaining = activePacks.reduce(
      (sum, pack) => sum + pack.remaining,
      0,
    )

    let perConversation: AiQuotaPerConversation | null = null
    if (opts.conversationId) {
      const { data: conv } = await db
        .from('conversations')
        .select('id')
        .eq('id', opts.conversationId)
        .eq('account_id', accountId)
        .maybeSingle()
      if (conv) {
        // Per-conversation replies are scoped to the current monthly
        // period (migration 091), not the lifetime ai_reply_count.
        const { data: usageRow, error: usageErr } = await db
          .from('ai_conversation_usage')
          .select('replies')
          .eq('account_id', accountId)
          .eq('conversation_id', opts.conversationId)
          .eq('period', period)
          .maybeSingle()
        if (usageErr) {
          console.error(
            '[ai quota] conversation replies lookup failed:',
            usageErr.message,
          )
        }
        const replies = numberOrZero(
          (usageRow as { replies?: unknown } | null)?.replies,
        )
        perConversation = {
          conversation_id: opts.conversationId,
          replies,
          limit: perConversationLimit,
          remaining:
            perConversationLimit === null
              ? null
              : Math.max(0, perConversationLimit - replies),
        }
      }
    }

    const messagesExhausted =
      messagesLimit !== null && messagesUsed >= messagesLimit
    const conversationsExhausted =
      conversationsLimit !== null &&
      conversationsUsed >= conversationsLimit &&
      packConversationsRemaining === 0

    return {
      period,
      plan_id: planQuota.plan_id,
      plan_name: planQuota.plan_name,
      enforcement_enabled: enforcementEnabled,
      fair_use: planQuota.plan_id === 'business',
      renewal_period: period,
      plan_max_per_conversation: planQuota.plan_max,
      max_per_conversation_override: planQuota.override,
      can_override_max_per_conversation: planQuota.can_override,
      limits: {
        ai_messages_mo: messagesLimit,
        ai_conversations_mo: conversationsLimit,
        ai_max_per_conversation: perConversationLimit,
      },
      usage: {
        ai_messages: messagesUsed,
        ai_conversations: conversationsUsed,
        per_conversation: perConversation,
      },
      remaining: {
        ai_messages:
          messagesLimit === null
            ? null
            : Math.max(0, messagesLimit - messagesUsed),
        ai_conversations:
          conversationsLimit === null
            ? null
            : Math.max(0, conversationsLimit - conversationsUsed) +
              packConversationsRemaining,
      },
      addons: {
        ai_conversations_remaining: packConversationsRemaining,
        active_packs: activePacks,
      },
      status: {
        messages_exhausted: messagesExhausted,
        conversations_exhausted: conversationsExhausted,
        exhausted: messagesExhausted || conversationsExhausted,
      },
    }
  } catch (err) {
    console.error(
      '[ai quota] snapshot failed:',
      err instanceof Error ? err.message : err,
    )
    return empty
  }
}
