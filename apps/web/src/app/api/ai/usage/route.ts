import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getAiQuotaSnapshot } from '@/lib/ai/quota'
import { supabaseAdmin } from '@/lib/billing/admin-client'
import { resolveTimeZone, zonedDayKey, zonedDayStart, zonedLastNDayKeys } from '@/lib/ai/usage-days'
import { fetchPagesUpTo } from '@/lib/supabase/paged-query'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

// Rows are aggregated in-process over a bounded window. An active
// account writes a handful of rows per conversation, so 30 days sits
// comfortably under this cap; we surface `truncated` when it doesn't so
// the UI can say "showing a partial window" rather than under-reporting
// silently.
const MAX_ROWS = 10_000
const DEFAULT_WINDOW_DAYS = 30

interface UsageRow {
  created_at: string
  mode: 'auto_reply' | 'draft' | 'template_prefill'
  provider: string
  model: string
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  source?: string | null
  provider_used?: string | null
  fallback_used?: boolean | null
  cost_usd?: number | string | null
  cost_cop?: number | string | null
  usd_cop_rate?: number | string | null
}

function numeric(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * GET /api/ai/usage?days=30&tz=Europe/Vilnius&conversation_id=<uuid>  (admin+)
 *
 * Token-spend summary for the account's AI calls over the last `days`
 * (1–90, default 30): totals (including estimated USD/COP cost and
 * fallback call count), per-mode + per-model breakdowns, and a
 * zero-filled daily series for charting. Legacy rows with null cost
 * columns contribute 0 cost rather than breaking the aggregate. Also
 * returns `quota`: plan limits + current-period bot-reply and
 * AI-conversation usage (plus per-conversation replies/remaining when
 * `conversation_id` is passed). Admin-only, mirroring the
 * `ai_usage_log` SELECT policy — spend and quota state are billing-class.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin')

    const url = new URL(request.url)
    const rawDays = Number(url.searchParams.get('days'))
    // Guard `>= 1`, not just `isFinite`: a missing/blank param is
    // Number(null)/Number('') === 0, which is finite — without the lower
    // bound the default would never apply and the window would collapse
    // to a single day.
    const days =
      Number.isFinite(rawDays) && rawDays >= 1
        ? Math.min(90, Math.floor(rawDays))
        : DEFAULT_WINDOW_DAYS

    const timeZone = resolveTimeZone(url.searchParams.get('tz'))
    const dayKeys = zonedLastNDayKeys(days, timeZone)
    const since = zonedDayStart(dayKeys[0], timeZone)
    const conversationId =
      url.searchParams.get('conversation_id')?.trim() || null

    let all: UsageRow[]
    try {
      all = await fetchPagesUpTo<UsageRow>(
        (from, to) =>
          supabase
            .from('ai_usage_log')
            .select(
              'created_at, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, source, provider_used, fallback_used, cost_usd, cost_cop, usd_cop_rate',
            )
            .eq('account_id', accountId)
            .gte('created_at', since.toISOString())
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        MAX_ROWS + 1,
      )
    } catch (error) {
      console.error('[ai/usage GET] fetch error:', error)
      return NextResponse.json(
        { error: t('ai.loadUsageFailed') },
        { status: 500 },
      )
    }

    const truncated = all.length > MAX_ROWS
    const rows = truncated ? all.slice(0, MAX_ROWS) : all

    // Totals.
    let promptTokens = 0
    let completionTokens = 0
    let totalTokens = 0
    let costUsd = 0
    let costCop = 0
    let fallbackCalls = 0

    // Per-mode + per-model tallies.
    const byMode = {
      auto_reply: { calls: 0, tokens: 0 },
      draft: { calls: 0, tokens: 0 },
      template_prefill: { calls: 0, tokens: 0 },
    }
    const modelMap = new Map<
      string,
      {
        model: string
        provider: string
        provider_used: string | null
        calls: number
        tokens: number
        cost_usd: number
        cost_cop: number
        fallback_calls: number
      }
    >()

    // Zero-filled daily buckets so the chart shows quiet days as gaps,
    // not missing points. Oldest → newest, in the caller's time zone.
    const daily = new Map<string, { date: string; tokens: number; calls: number }>()
    for (const key of dayKeys) {
      daily.set(key, { date: key, tokens: 0, calls: 0 })
    }

    for (const r of rows) {
      promptTokens += r.prompt_tokens
      completionTokens += r.completion_tokens
      totalTokens += r.total_tokens

      const rowCostUsd = numeric(r.cost_usd)
      const rowCostCop = numeric(r.cost_cop)
      const rowFallback = r.fallback_used === true ? 1 : 0
      costUsd += rowCostUsd
      costCop += rowCostCop
      fallbackCalls += rowFallback

      // `mode` is DB-CHECK-constrained to these values (migration 117).
      if (byMode[r.mode]) {
        byMode[r.mode].calls += 1
        byMode[r.mode].tokens += r.total_tokens
      }

      const providerUsed = r.provider_used ?? null
      const mk = `${r.provider}:${r.model}:${providerUsed ?? ''}`
      const m =
        modelMap.get(mk) ??
        {
          model: r.model,
          provider: r.provider,
          provider_used: providerUsed,
          calls: 0,
          tokens: 0,
          cost_usd: 0,
          cost_cop: 0,
          fallback_calls: 0,
        }
      m.calls += 1
      m.tokens += r.total_tokens
      m.cost_usd += rowCostUsd
      m.cost_cop += rowCostCop
      m.fallback_calls += rowFallback
      modelMap.set(mk, m)

      const bucket = daily.get(zonedDayKey(r.created_at, timeZone))
      if (bucket) {
        bucket.tokens += r.total_tokens
        bucket.calls += 1
      }
    }

    const byModel = [...modelMap.values()]
      .map((m) => ({
        ...m,
        cost_usd: round(m.cost_usd, 8),
        cost_cop: round(m.cost_cop, 4),
      }))
      .sort((a, b) => b.tokens - a.tokens)

    const quota = await getAiQuotaSnapshot(supabaseAdmin(), accountId, {
      conversationId,
    })

    return NextResponse.json({
      window_days: days,
      time_zone: timeZone,
      truncated,
      quota,
      totals: {
        calls: rows.length,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
        cost_usd: round(costUsd, 8),
        cost_cop: round(costCop, 4),
        fallback_calls: fallbackCalls,
      },
      by_mode: byMode,
      by_model: byModel,
      daily: [...daily.values()],
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
