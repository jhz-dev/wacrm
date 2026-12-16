import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { getAiQuotaSnapshot, isQuotaEnforcementEnabled } from '@/lib/ai/quota'
import { supabaseAdmin } from '@/lib/billing/admin-client'
import { canUseAiUnderConversationQuota } from '@/lib/billing/conversation-quota'
import { currentPeriodKey } from '@/lib/billing/usage'

const t = getT('Api')

type Params = { params: Promise<{ conversationId: string }> }

/**
 * POST /api/ai/autoreply/[conversationId]  (agent+)
 * (PATCH is an alias for the same handler.)
 *
 * Toggle the AI auto-reply bot for one conversation from the inbox — the
 * "Take over" / "Resume AI" banner.
 *
 * Body: { paused: boolean, assign_to_me?: boolean }
 *   - paused: true  → pause the bot here (a human is taking over). When
 *                     `assign_to_me` is set, also assign the thread to the
 *                     caller (the usual "Take over" flow). Assignment
 *                     fires the `on_conversation_assigned` trigger.
 *   - paused: false → hand the thread back to the bot: clear the pause,
 *                     clear the handoff note and unassign the thread so
 *                     the "human owns this" gate doesn't keep the bot
 *                     muted.
 *
 * With `AI_QUOTA_ENFORCEMENT` on, the per-conversation cap is monthly
 * (migration 091): resuming MUST NOT reset counters, and while the current
 * period's quota is exhausted (or the thread is quota-paused this period)
 * resume is rejected with 409 so it can't be used to bypass the quota.
 * Legacy mode (flag off) keeps resetting `ai_reply_count = 0`.
 *
 * Writes go through the RLS-scoped SSR client, so a conversation outside
 * the caller's account simply isn't found (404).
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    // Reuse the send bucket: this is a cheap per-user inbox action and
    // toggling it in a tight loop has no legitimate use.
    const limit = checkRateLimit(`ai-takeover:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { conversationId } = await params
    const body = await request.json().catch(() => null)
    if (!body || typeof body.paused !== 'boolean') {
      return NextResponse.json(
        { error: t('ai.pausedRequired') },
        { status: 400 },
      )
    }
    const paused = body.paused as boolean
    const assignToMe = body.assign_to_me === true

    // Confirm the conversation is in the caller's account before writing.
    const { data: conv, error: convErr } = await supabase
      .from('conversations')
      .select('id, ai_disable_reason, ai_quota_paused_period')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/autoreply] conversation lookup error:', convErr)
      return NextResponse.json(
        { error: t('common.failedToLoadConversation') },
        { status: 500 },
      )
    }
    if (!conv) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const quotaEnforced = isQuotaEnforcementEnabled()
    const update: Record<string, unknown> = { ai_autoreply_disabled: paused }

    if (paused) {
      update.ai_disable_reason = 'manual'
      update.ai_quota_paused_period = null
      if (assignToMe) update.assigned_agent_id = userId
    } else {
      if (quotaEnforced) {
        // Monthly quota enforcement: resuming cannot grant fresh quota.
        // Reject while the thread is quota-paused for the current period
        // or the account/conversation cap is still exhausted. Manual
        // replies and takeover remain available; the bot returns next
        // calendar month when the counters reset.
        const convState = conv as {
          ai_disable_reason?: string | null
          ai_quota_paused_period?: string | null
        }
        const period = currentPeriodKey()
        const pausedPeriod = convState.ai_quota_paused_period ?? null
        const quotaPausedCurrentPeriod =
          convState.ai_disable_reason === 'quota' &&
          (pausedPeriod === null || pausedPeriod >= period)

        const admin = supabaseAdmin()
        const snapshot = await getAiQuotaSnapshot(admin, accountId, {
          conversationId,
        })
        const perConversation = snapshot.usage.per_conversation
        const conversationExhausted =
          perConversation !== null &&
          perConversation.limit !== null &&
          perConversation.replies >= perConversation.limit
        // The conversations quota only blocks a claim for a conversation
        // not yet counted in this period; an already-counted thread can
        // still resume as long as its reply caps have room.
        let conversationsExhausted = snapshot.status.conversations_exhausted
        if (conversationsExhausted) {
          const { data: countedRow } = await admin
            .from('ai_conversation_usage')
            .select('conversation_id')
            .eq('account_id', accountId)
            .eq('conversation_id', conversationId)
            .eq('period', period)
            .maybeSingle()
          if (countedRow) conversationsExhausted = false
        }
        const quotaExhausted =
          snapshot.status.messages_exhausted ||
          conversationsExhausted ||
          conversationExhausted

        const conversationQuotaAllowed =
          !quotaPausedCurrentPeriod &&
          !quotaExhausted &&
          (await canUseAiUnderConversationQuota(
            admin,
            accountId,
            conversationId,
          ))

        if (quotaPausedCurrentPeriod || quotaExhausted || !conversationQuotaAllowed) {
          return NextResponse.json(
            { error: t('ai.quotaResumeBlocked') },
            { status: 409 },
          )
        }
      }

      // Resuming hands the thread *back to the bot*. Clear the pause and
      // the handoff note, and — crucially — release ANY assignment, not
      // just the caller's own: the auto-reply eligibility gate stands
      // down whenever a human is assigned, so leaving a stale assignee
      // (e.g. the agent a prior handoff routed to) would silently keep
      // the bot muted and make "Resume AI" a no-op. This is the explicit
      // choice to let the bot own the thread again.
      update.assigned_agent_id = null
      update.ai_handoff_summary = null
      update.ai_disable_reason = null
      update.ai_quota_paused_period = null
      // Legacy mode only: under enforcement the monthly cap counters must
      // not be reset by a resume (that would be a quota bypass). The
      // period change resets the budget automatically.
      if (!quotaEnforced) {
        update.ai_reply_count = 0
      }
    }

    const { error: upErr } = await supabase
      .from('conversations')
      .update(update)
      .eq('id', conversationId)
      .eq('account_id', accountId)
    if (upErr) {
      console.error('[ai/autoreply] update error:', upErr)
      return NextResponse.json(
        { error: t('ai.updateConversationFailed') },
        { status: 500 },
      )
    }

    return NextResponse.json({ success: true, paused })
  } catch (err) {
    return toErrorResponse(err)
  }
}

// Alias: the inbox posts today; PATCH is the documented toggle verb.
export const PATCH = POST
