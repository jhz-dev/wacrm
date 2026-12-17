import { afterEach, describe, it, expect, vi } from 'vitest'
import { logAiUsage } from './usage'
import type { SupabaseClient } from '@supabase/supabase-js'

function fakeDb() {
  const insert = vi.fn().mockResolvedValue({ error: null })
  const db = { from: vi.fn(() => ({ insert })) }
  return { db: db as unknown as SupabaseClient, insert, from: db.from }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('logAiUsage', () => {
  it('inserts a row mapping usage, attribution and unknown-model cost as null', async () => {
    const { db, insert, from } = fakeDb()
    await logAiUsage(db, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      mode: 'auto_reply',
      provider: 'anthropic',
      model: 'claude-x',
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
      source: 'byok',
      providerUsed: 'anthropic',
      fallbackUsed: false,
    })
    expect(from).toHaveBeenCalledWith('ai_usage_log')
    expect(insert).toHaveBeenCalledWith({
      account_id: 'acct-1',
      conversation_id: 'conv-1',
      mode: 'auto_reply',
      provider: 'anthropic',
      model: 'claude-x',
      prompt_tokens: 30,
      completion_tokens: 6,
      total_tokens: 36,
      source: 'byok',
      provider_used: 'anthropic',
      fallback_used: false,
      cost_usd: null,
      cost_cop: null,
      usd_cop_rate: null,
    })
  })

  it('persists estimated cost and attribution for a priced model', async () => {
    const { db, insert } = fakeDb()
    await logAiUsage(db, {
      accountId: 'acct-1',
      conversationId: null,
      mode: 'draft',
      provider: 'openai_compatible',
      model: 'deepseek/deepseek-v4-flash',
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
      source: 'platform',
      providerUsed: 'openrouter',
      fallbackUsed: false,
    })
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'platform',
        provider_used: 'openrouter',
        fallback_used: false,
        cost_usd: 0.00000294,
        cost_cop: 0.0103,
        usd_cop_rate: 3500,
      }),
    )
  })

  it('defaults optional attribution fields to null/false (legacy callers)', async () => {
    const { db, insert } = fakeDb()
    await logAiUsage(db, {
      accountId: 'acct-1',
      conversationId: null,
      mode: 'draft',
      provider: 'openai',
      model: 'gpt-x',
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    })
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        source: null,
        provider_used: null,
        fallback_used: false,
        cost_usd: null,
        cost_cop: null,
        usd_cop_rate: null,
      }),
    )
  })

  it('is a no-op when the provider reported no usage', async () => {
    const { db, from } = fakeDb()
    await logAiUsage(db, {
      accountId: 'acct-1',
      conversationId: null,
      mode: 'draft',
      provider: 'openai',
      model: 'gpt-x',
      usage: null,
    })
    expect(from).not.toHaveBeenCalled()
  })

  it('never throws when the insert errors', async () => {
    const insert = vi.fn().mockResolvedValue({ error: { message: 'boom' } })
    const db = { from: vi.fn(() => ({ insert })) } as unknown as SupabaseClient
    await expect(
      logAiUsage(db, {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        mode: 'draft',
        provider: 'openai',
        model: 'gpt-x',
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }),
    ).resolves.toBeUndefined()
  })
})
