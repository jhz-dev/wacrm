import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiMode, AiProvider, AiUsage } from './types'
import { estimateChatCost } from './pricing'

export interface LogAiUsageArgs {
  accountId: string
  /** Null for a draft not tied to one thread, or when the row was
   *  deleted between generation and logging. */
  conversationId: string | null
  mode: 'auto_reply' | 'draft' | 'template_prefill'
  provider: AiProvider
  model: string
  /** Provider usage; a no-op when null (nothing worth recording). */
  usage: AiUsage | null
  /** Credential source that served the call (platform or BYOK). */
  source?: AiMode
  /** Real vendor name that served the call (openrouter, mistral, ...). */
  providerUsed?: string
  /** True when the platform fallback provider served the call. */
  fallbackUsed?: boolean
}

/**
 * Best-effort append to `ai_usage_log` — one row per LLM call, for cost
 * visibility on platform and BYOK usage. NEVER throws: usage accounting
 * must not fail a reply the customer is waiting on, so any DB error is
 * logged and swallowed. Skips entirely when the provider didn't report
 * usage (we'd only be writing zeros).
 *
 * Persists the real attribution (source/provider_used/fallback_used)
 * plus an estimated cost from `pricing.ts` when the model has a
 * configured rate; unknown models store NULL cost rather than a guess.
 *
 * Pass the service-role admin client from the webhook, or the RLS-scoped
 * SSR client from a route — writes land either way (there's no
 * `authenticated` INSERT policy, so an SSR write relies on the service
 * role; callers that must persist from a route should pass the admin
 * client).
 */
export async function logAiUsage(
  db: SupabaseClient,
  args: LogAiUsageArgs,
): Promise<void> {
  if (!args.usage) return
  try {
    const cost = estimateChatCost({ model: args.model, usage: args.usage })
    const { error } = await db.from('ai_usage_log').insert({
      account_id: args.accountId,
      conversation_id: args.conversationId,
      mode: args.mode,
      provider: args.provider,
      model: args.model,
      prompt_tokens: args.usage.promptTokens,
      completion_tokens: args.usage.completionTokens,
      total_tokens: args.usage.totalTokens,
      source: args.source ?? null,
      provider_used: args.providerUsed ?? null,
      fallback_used: args.fallbackUsed === true,
      cost_usd: cost?.costUsd ?? null,
      cost_cop: cost?.costCop ?? null,
      usd_cop_rate: cost?.usdCopRate ?? null,
    })
    if (error) {
      console.error('[ai usage] log insert failed:', error)
    }
  } catch (err) {
    console.error('[ai usage] log insert threw:', err)
  }
}
