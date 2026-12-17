import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AiError, type AiConfig } from './types'

// Shared, hoisted mock state so the module mocks can close over it.
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildAgentContext: vi.fn(),
  buildConversationContext: vi.fn(),
  updateConversationMemory: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  transcribeAudio: vi.fn(),
  // Collections tooling (T4.4): gating por módulo + executor de la tool.
  hasModule: vi.fn(),
  getWompiConfig: vi.fn(),
  executeCreatePaymentLink: vi.fn(),
  // Scheduling tooling (S2): contexto/executor inyectados.
  loadSchedulingContext: vi.fn(),
  executeSchedulingTool: vi.fn(),
  // Calificación de leads (T4.5): best-effort tras responder.
  qualifyLead: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    updatePayload: null as Record<string, unknown> | null,
    updates: [] as { payload: Record<string, unknown>; isNull: string[] }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    messageUpdates: [] as {
      payload: Record<string, unknown>
      filters: [string, unknown][]
    }[],
    messageUpdateError: null as { message: string } | null,
    quotaResult: null as Record<string, unknown> | null,
    quotaError: null as { message: string } | null,
    quotaThrows: false,
    releaseResult: true as boolean,
    releaseError: null as { message: string } | null,
    notificationRows: [] as Record<string, unknown>[],
    notificationInserts: [] as Record<string, unknown>[],
    admins: [] as { user_id: string }[],
    ownerUserId: null as string | null,
    usageInserts: [] as Record<string, unknown>[],
    usageInsertError: null as { message: string } | null,
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({
  buildAgentContext: h.buildAgentContext,
  buildConversationContext: h.buildConversationContext,
}))
vi.mock('./memory', () => ({
  updateConversationMemory: h.updateConversationMemory,
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/billing/subscription', () => ({ hasModule: h.hasModule }))
vi.mock('@/lib/wompi/byoa-config', () => ({ getWompiConfig: h.getWompiConfig }))
vi.mock('./qualification', () => ({ qualifyLead: h.qualifyLead }))
vi.mock('./tools/payment-link', async (importOriginal) => {
  // La definición REAL de la tool viaja al assert (name/parameters);
  // solo el executor (DB/Wompi) se fakea.
  const actual = await importOriginal<typeof import('./tools/payment-link')>()
  return { ...actual, executeCreatePaymentLink: h.executeCreatePaymentLink }
})
vi.mock('./tools/scheduling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tools/scheduling')>()
  return {
    ...actual,
    loadSchedulingContext: h.loadSchedulingContext,
    executeSchedulingTool: h.executeSchedulingTool,
  }
})
vi.mock('./transcribe', async (importOriginal) => {
  // Keep the REAL constants, classes and env helpers (STT_MAX_AUDIO_BYTES,
  // TranscribeError, sttTotalTimeoutMs, sttConfigured); only the provider
  // call itself is faked.
  const actual = await importOriginal<typeof import('./transcribe')>()
  return { ...actual, transcribeAudio: h.transcribeAudio }
})
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
  getMediaUrl: h.getMediaUrl,
  downloadMedia: h.downloadMedia,
}))
// The real limiter is in-memory and per-process: this file runs ~35
// dispatches against one accountId inside the same 60 s window, past the
// aiAutoReplyAccount cap of 30, so the real one would start silently
// short-circuiting whichever tests happen to run last. The limiter's own
// behaviour is covered in rate-limit's tests; here it's pure noise.
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        // .select().eq().eq().in().limit() → active auto-responders
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
          // Voice-transcript persistence: .update(payload).eq()... — the
          // fake records every filter so the tests can pin the exact
          // scoping of the UPDATE (conversation + wamid + audio belt).
          update: (payload: Record<string, unknown>) => {
            const record = {
              payload,
              filters: [] as [string, unknown][],
            }
            h.state.messageUpdates.push(record)
            type EqChain = PromiseLike<{
              error: { message: string } | null
            }> & { eq: (column: string, value: unknown) => EqChain }
            const make = (): EqChain =>
              Object.assign(
                Promise.resolve({ error: h.state.messageUpdateError }),
                {
                  eq: (column: string, value: unknown) => {
                    record.filters.push([column, value])
                    return make()
                  },
                },
              )
            return make()
          },
        }
        return chain
      }
      if (table === 'ai_usage_log') {
        return {
          insert: (row: Record<string, unknown>) => {
            h.state.usageInserts.push(row)
            return Promise.resolve({ error: h.state.usageInsertError })
          },
        }
      }
      if (table === 'notifications') {
        const filters: {
          column: string
          value: unknown
          op: 'eq' | 'gte'
        }[] = []
        const chain = {
          select: () => chain,
          eq: (column: string, value: unknown) => {
            filters.push({ column, value, op: 'eq' })
            return chain
          },
          gte: (column: string, value: unknown) => {
            filters.push({ column, value, op: 'gte' })
            return chain
          },
          limit: async (n: number) => {
            const matched = h.state.notificationRows.filter((row) =>
              filters.every((f) => {
                const val = row[f.column]
                if (f.op === 'gte') return String(val ?? '') >= String(f.value)
                return val === f.value
              }),
            )
            return { data: matched.slice(0, n), error: null }
          },
          insert: (payload: Record<string, unknown>) => {
            const stored = {
              created_at: new Date().toISOString(),
              ...payload,
            }
            h.state.notificationInserts.push(payload)
            h.state.notificationRows.push(stored)
            return Promise.resolve({ data: null, error: null })
          },
        }
        return chain
      }
      if (table === 'profiles') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () =>
            Promise.resolve({ data: h.state.admins, error: null }),
        }
        return chain
      }
      if (table === 'accounts') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () =>
            Promise.resolve({
              data: h.state.ownerUserId
                ? { owner_user_id: h.state.ownerUserId }
                : null,
              error: null,
            }),
        }
        return chain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayload = { ...h.state.updatePayload, ...payload }
          const record = { payload, isNull: [] as string[] }
          h.state.updates.push(record)
          const result = Promise.resolve({ error: null })
          type UpdateChain = PromiseLike<{ error: null }> & {
            eq: (column: string, value: unknown) => UpdateChain
            is: (column: string) => UpdateChain
          }
          const make = (): UpdateChain =>
            Object.assign(result, {
              eq: () => make(),
              is: (column: string) => {
                record.isNull.push(column)
                return make()
              },
            })
          return make()
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      if (name === 'claim_ai_reply_quota') {
        if (h.state.quotaThrows) {
          return Promise.reject(new Error('quota rpc exploded'))
        }
        if (h.state.quotaError) {
          return Promise.resolve({ data: null, error: h.state.quotaError })
        }
        return Promise.resolve({
          data: h.state.quotaResult ? [h.state.quotaResult] : null,
          error: null,
        })
      }
      if (name === 'release_ai_reply_quota') {
        return Promise.resolve({
          data: h.state.releaseResult,
          error: h.state.releaseError,
        })
      }
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'
import { AUDIO_STT_FAILURE_REPLY } from './defaults'
import { PAYMENT_LINK_TOOL } from './tools/payment-link'
import { SCHEDULING_TOOLS } from './tools/scheduling'
// The './transcribe' mock spreads the real module, so this is the real
// class — `instanceof` in the dispatch's failure classifier sees it.
import { TranscribeError } from './transcribe'
import { currentPeriodKey } from '@/lib/billing/usage'
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from '@/lib/feature-flags/server'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  conversationQuotaAllowed: true,
  inboundMessageId: 'wamid.inbound-1',
}

/** A WhatsApp voice-note inbound: same args plus the audio reference the
 *  webhook extracts from `message.audio`. */
const AUDIO_ARGS = {
  ...ARGS,
  inboundAudio: { mediaId: 'media-voice-1', mimeType: 'audio/ogg; codecs=opus' },
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

beforeEach(() => {
  // The dispatch short-circuits voice notes when STT isn't configured
  // (a deployment failure); the voice tests exercise the configured path.
  vi.stubEnv('STT_API_KEY', 'sk-stt-test')
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_disable_reason: null,
    ai_quota_paused_period: null,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.updatePayload = null
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.state.messageUpdates = []
  h.state.messageUpdateError = null
  h.state.quotaResult = null
  h.state.quotaError = null
  h.state.quotaThrows = false
  h.state.releaseResult = true
  h.state.releaseError = null
  h.state.notificationRows = []
  h.state.notificationInserts = []
  h.state.admins = [{ user_id: 'admin-1' }]
  h.state.ownerUserId = null
  h.state.usageInserts = []
  h.state.usageInsertError = null
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }])
  h.buildAgentContext.mockImplementation(
    async (
      db: unknown,
      _accountId: string,
      conversationId: string,
      _contactId: string,
      opts?: unknown,
    ) => ({
      messages: await h.buildConversationContext(
        db,
        conversationId,
        undefined,
        opts,
      ),
      summary: null,
      contactFacts: [],
    }),
  )
  h.updateConversationMemory.mockResolvedValue({
    summarized: false,
    factsStored: 0,
  })
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.getMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/voice-1',
    mimeType: 'audio/ogg; codecs=opus',
    fileSize: 120_000,
  })
  h.downloadMedia.mockResolvedValue({
    buffer: Buffer.from('fake-opus-bytes'),
    contentType: 'audio/ogg',
  })
  h.transcribeAudio.mockResolvedValue({ text: 'hola, quiero precios' })
  // Sin módulo ni Wompi por defecto: el dispatch histórico no ofrece tools.
  h.hasModule.mockResolvedValue(false)
  h.getWompiConfig.mockResolvedValue({
    status: 'disconnected',
    publicKeyMasked: '',
    hasPrivateKey: false,
    hasWebhookSecret: false,
  })
  h.executeCreatePaymentLink.mockResolvedValue({ ok: true, url: 'https://x' })
  h.loadSchedulingContext.mockResolvedValue(null)
  h.executeSchedulingTool.mockResolvedValue({ ok: true })
  h.qualifyLead.mockReset()
  h.qualifyLead.mockResolvedValue({
    score: 50,
    razones: [],
    sugerencia: 'tag',
    tags: ['lead_tibio'],
  })
})

afterEach(() => {
  __resetFeatureFlagsCacheForTests()
  vi.unstubAllEnvs()
})

describe('dispatchInboundToAiReply — eligibility gates', () => {
  it('claims a slot and sends on the happy path', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'increment_usage',
        args: {
          target_account_id: 'acct-1',
          target_metric: 'ai_messages',
          amount: 1,
        },
      },
      {
        name: 'claim_ai_reply_slot',
        args: { conversation_id: 'conv-1', max_replies: 3 },
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
  })

  it('counts the generated reply against the ai_messages monthly quota', async () => {
    await dispatchInboundToAiReply(ARGS)
    const metered = h.state.rpcCalls.filter(
      (c) => c.name === 'increment_usage',
    )
    expect(metered).toEqual([
      {
        name: 'increment_usage',
        args: {
          target_account_id: 'acct-1',
          target_metric: 'ai_messages',
          amount: 1,
        },
      },
    ])
  })

  it('grounds the reply in retrieved knowledge', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Returns accepted within 30 days.'])
    await dispatchInboundToAiReply(ARGS)
    expect(h.retrieveKnowledge).toHaveBeenCalled()
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('Returns accepted within 30 days.')
  })

  it('stands down when an active message-level automation exists', async () => {
    h.state.autoResponders = [{ id: 'auto-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('does not send when the atomic slot claim loses the race', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    // It still attempts the claim, but the send is skipped. The metering
    // bump already happened — the provider call is a fact either way.
    expect(h.state.rpcCalls).toHaveLength(2)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the slot claim is refused after a human takeover', async () => {
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.state.rpcCalls).toHaveLength(2)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('leaves the reply to the newer run when another inbound arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)
    // No claim — but the AI message was generated, so it IS metered.
    expect(h.state.rpcCalls).toHaveLength(1)
    expect(h.state.rpcCalls[0].name).toBe('increment_usage')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('replies when the triggering inbound is still the latest', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('skips when AI is off / not configured', async () => {
    h.loadAiConfig.mockResolvedValue(null)
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when auto-reply is disabled for the account', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when a human agent is assigned', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })

  it('skips when auto-reply was disabled on this conversation', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when the per-conversation cap is reached', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_reply_count: 3,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips when there is nothing to reply to', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — typing indicator (#527)', () => {
  it('shows "typing…" on the inbound wamid before calling the LLM', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.loadAccountMetaCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    )
    expect(h.sendTypingIndicator).toHaveBeenCalledTimes(1)
    expect(h.sendTypingIndicator).toHaveBeenCalledWith({
      phoneNumberId: 'pn-1',
      accessToken: 'tok',
      messageId: 'wamid.inbound-1',
    })
    // Ordering: the indicator goes out while the customer waits on the
    // model, not after the reply is already generated.
    const typingOrder = h.sendTypingIndicator.mock.invocationCallOrder[0]
    const llmOrder = h.generateReply.mock.invocationCallOrder[0]
    expect(typingOrder).toBeLessThan(llmOrder)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('still sends the reply when the indicator request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.sendTypingIndicator.mockRejectedValue(new Error('Meta API error: 400'))
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    )
    warn.mockRestore()
  })

  it('still sends the reply when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('skips the indicator when no inbound wamid is supplied', async () => {
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('does not fire when a gate short-circuits before the LLM', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ autoReplyEnabled: false }))
    await dispatchInboundToAiReply(ARGS)
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.loadAccountMetaCredentials).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — handoff', () => {
  it('disables auto-reply, writes a summary, and does not send on handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    // No slot claim on handoff — but the provider call happened, so the
    // ai_messages quota still counts it (same contract as logAiUsage).
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual(['increment_usage'])
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // No handoff target configured → conversation left unassigned.
    expect(h.state.updatePayload).not.toHaveProperty('assigned_agent_id')
  })

  it('routes to the configured handoff agent on handoff', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      assigned_agent_id: 'agent-7',
    })
  })

  it('assigns the handoff agent only while the thread is still unassigned', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    const pause = h.state.updates.find((u) => 'ai_autoreply_disabled' in u.payload)
    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(pause?.payload).not.toHaveProperty('assigned_agent_id')
    expect(pause?.isNull).toEqual([])
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })
})

describe('dispatchInboundToAiReply — voice notes (STT)', () => {
  it('feeds the transcript to generateReply as a marked customer turn', async () => {
    await dispatchInboundToAiReply(AUDIO_ARGS)

    expect(h.getMediaUrl).toHaveBeenCalledWith({
      mediaId: 'media-voice-1',
      accessToken: 'tok',
      // The whole voice operation rides one deadline signal — dropping
      // it in transcribeVoiceNote turns this red.
      signal: expect.any(AbortSignal),
    })
    expect(h.downloadMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/voice-1',
        accessToken: 'tok',
        signal: expect.any(AbortSignal),
      }),
    )
    expect(h.transcribeAudio).toHaveBeenCalledWith({
      audioBuffer: Buffer.from('fake-opus-bytes'),
      mimeType: 'audio/ogg; codecs=opus',
      signal: expect.any(AbortSignal),
    })
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.messages).toEqual([
      { role: 'user', content: 'hi' },
      {
        role: 'user',
        content: '[Voice note transcription] hola, quiero precios',
      },
    ])
    // Knowledge retrieval keys off the transcript, not a stale turn.
    expect(h.retrieveKnowledge.mock.calls[0][3]).toBe(
      '[Voice note transcription] hola, quiero precios',
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('persists the transcript on the inbound message row, scoped by conversation, wamid and content_type', async () => {
    await dispatchInboundToAiReply(AUDIO_ARGS)
    expect(h.state.messageUpdates).toHaveLength(1)
    expect(h.state.messageUpdates[0].payload).toEqual({
      content_text: 'hola, quiero precios',
    })
    // The UPDATE must never touch another row: conversation + wamid
    // scope it to the inbound voice note, and the content_type belt
    // keeps even a colliding wamid on a text row from being rewritten.
    // Drop any of the three .eq()s in transcribeVoiceNote → red.
    expect(h.state.messageUpdates[0].filters).toEqual([
      ['conversation_id', 'conv-1'],
      ['message_id', 'wamid.inbound-1'],
      ['content_type', 'audio'],
    ])
  })

  it('replies to a voice-note-only thread whose context is otherwise empty', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(AUDIO_ARGS)
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.generateReply.mock.calls[0][0].messages).toEqual([
      {
        role: 'user',
        content: '[Voice note transcription] hola, quiero precios',
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('never transcribes for plain-text inbounds', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.transcribeAudio).not.toHaveBeenCalled()
    expect(h.getMediaUrl).not.toHaveBeenCalled()
  })

  it('degrades to the Spanish apology + handoff when STT fails', async () => {
    h.transcribeAudio.mockRejectedValue(new Error('Speech-to-text request timed out'))

    await expect(dispatchInboundToAiReply(AUDIO_ARGS)).resolves.toBeUndefined()

    // No LLM call — the transcript never existed.
    expect(h.generateReply).not.toHaveBeenCalled()
    // The bot pauses and leaves the internal note, exactly like a
    // model-initiated handoff.
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    // And the customer gets the Spanish "didn't understand the audio" reply.
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-1',
        text: AUDIO_STT_FAILURE_REPLY,
        aiGenerated: true,
      }),
    )
    expect(AUDIO_STT_FAILURE_REPLY).toContain('No entendí tu nota de voz')
  })

  it('degrades without downloading audio that Meta reports oversized', async () => {
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/big',
      mimeType: 'audio/mpeg',
      fileSize: 25 * 1024 * 1024 + 1,
    })

    await dispatchInboundToAiReply(AUDIO_ARGS)

    expect(h.downloadMedia).not.toHaveBeenCalled()
    expect(h.transcribeAudio).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AUDIO_STT_FAILURE_REPLY }),
    )
  })

  it('degrades when the Meta media download fails', async () => {
    h.downloadMedia.mockRejectedValue(new Error('Media download failed: 404'))

    await expect(dispatchInboundToAiReply(AUDIO_ARGS)).resolves.toBeUndefined()

    expect(h.transcribeAudio).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AUDIO_STT_FAILURE_REPLY }),
    )
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('degrades when the WhatsApp credentials cannot be loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAccountMetaCredentials.mockRejectedValue(
      new Error('WhatsApp not configured for this account'),
    )

    await expect(dispatchInboundToAiReply(AUDIO_ARGS)).resolves.toBeUndefined()

    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AUDIO_STT_FAILURE_REPLY }),
    )
    warn.mockRestore()
  })

  it('never throws when transcribeAudio rejects with a non-Error', async () => {
    h.transcribeAudio.mockRejectedValue('kaboom')
    await expect(dispatchInboundToAiReply(AUDIO_ARGS)).resolves.toBeUndefined()
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('routes the degraded thread to the configured handoff agent', async () => {
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-7' }))
    h.transcribeAudio.mockRejectedValue(new Error('stt down'))

    await dispatchInboundToAiReply(AUDIO_ARGS)

    const assign = h.state.updates.find((u) => 'assigned_agent_id' in u.payload)
    expect(assign?.payload).toEqual({ assigned_agent_id: 'agent-7' })
    expect(assign?.isNull).toEqual(['assigned_agent_id'])
  })

  it('leaves the bot ENABLED when the apology loses the slot race', async () => {
    h.state.claim = false
    h.transcribeAudio.mockRejectedValue(new Error('stt down'))

    await dispatchInboundToAiReply(AUDIO_ARGS)

    // Claim-first ordering: losing the cap race means the bot never
    // spoke on this thread, so it must NOT be paused and no summary
    // written — otherwise the thread ends up bot-less AND apology-less.
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_slot',
    ])
    expect(h.state.updates).toHaveLength(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('skips the apology silently when a newer inbound already arrived', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.newer-text' }]
    h.transcribeAudio.mockRejectedValue(new Error('stt down'))
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    await dispatchInboundToAiReply(AUDIO_ARGS)

    // Same hasNewerInbound guard as the normal send path: the newer
    // message's own dispatch owns the reply now. No apology out of
    // order, no bot pause, no slot consumed — just the log line.
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('wamid.inbound-1'),
    )
    info.mockRestore()
  })

  it('still degrades with the apology for per-message STT errors', async () => {
    h.transcribeAudio.mockRejectedValue(
      new TranscribeError('Speech-to-text request timed out', {
        code: 'stt_timeout',
        status: 504,
      }),
    )

    await dispatchInboundToAiReply(AUDIO_ARGS)

    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AUDIO_STT_FAILURE_REPLY }),
    )
    expect(h.state.updatePayload).toMatchObject({ ai_autoreply_disabled: true })
  })

  it('still replies normally when persisting the transcript fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.state.messageUpdateError = { message: 'row is locked' }

    await dispatchInboundToAiReply(AUDIO_ARGS)

    // The in-memory transcript still feeds the reply; only the inbox
    // persistence (best-effort) failed.
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not persist the voice transcript'),
      'row is locked',
    )
    warn.mockRestore()
  })
})

describe('dispatchInboundToAiReply — deployment vs per-message STT failures', () => {
  it('skips silently when STT is not configured: no Meta calls, no customer message, no handoff, no slot', async () => {
    vi.stubEnv('STT_API_KEY', '')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      dispatchInboundToAiReply(AUDIO_ARGS),
    ).resolves.toBeUndefined()

    // Not even the Meta download is paid for — the pre-check knows the
    // transcription cannot possibly succeed.
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(h.transcribeAudio).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.rpcCalls).toHaveLength(0)
    // ...but the operator gets a loud, identifiable breadcrumb.
    expect(error).toHaveBeenCalledTimes(1)
    expect(error.mock.calls[0][0]).toContain('acct-1')
    expect(error.mock.calls[0][0]).toContain('wamid.inbound-1')
    error.mockRestore()
  })

  it('classifies stt_not_configured from the provider call as a deployment failure', async () => {
    h.transcribeAudio.mockRejectedValue(
      new TranscribeError('Speech-to-text is not configured', {
        code: 'stt_not_configured',
        status: 503,
      }),
    )
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await dispatchInboundToAiReply(AUDIO_ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.rpcCalls).toHaveLength(0)
    expect(error.mock.calls[0][0]).toContain('stt_not_configured')
    error.mockRestore()
  })

  it('classifies stt_invalid_key as a deployment failure, not a customer-facing one', async () => {
    h.transcribeAudio.mockRejectedValue(
      new TranscribeError('Speech-to-text provider error (401): bad key', {
        code: 'stt_invalid_key',
        status: 401,
      }),
    )
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await dispatchInboundToAiReply(AUDIO_ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
    expect(error.mock.calls[0][0]).toContain('stt_invalid_key')
    error.mockRestore()
  })
})

describe('dispatchInboundToAiReply — collections tooling (T4.4)', () => {
  it('sin módulo collections → generateReply SIN tools (comportamiento histórico)', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.hasModule).toHaveBeenCalledWith('acct-1', 'collections')
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
  })

  const WOMPI_CONNECTED = {
    status: 'connected',
    publicKeyMasked: 'pub_test_••••••••1234',
    hasPrivateKey: true,
    hasWebhookSecret: false,
  }

  it('con módulo + Wompi conectado → tools [create_payment_link] + executeTool cableado', async () => {
    h.hasModule.mockResolvedValue(true)
    h.getWompiConfig.mockResolvedValue(WOMPI_CONNECTED)
    await dispatchInboundToAiReply(ARGS)
    expect(h.getWompiConfig).toHaveBeenCalledWith('acct-1')
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toEqual([PAYMENT_LINK_TOOL])
    expect(genArgs.tools[0].name).toBe('create_payment_link')
    expect(typeof genArgs.executeTool).toBe('function')
  })

  it('con módulo pero SIN Wompi conectado → sin tools y la respuesta igual sale', async () => {
    h.hasModule.mockResolvedValue(true)
    await dispatchInboundToAiReply(ARGS)
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(
      'Payment links are not available for this account.',
    )
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('fail-closed: getWompiConfig que rechaza → sin tools y la respuesta igual sale', async () => {
    h.hasModule.mockResolvedValue(true)
    h.getWompiConfig.mockRejectedValue(new Error('wompi db down'))
    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('executeTool delega en el executor con las deps del turno', async () => {
    h.hasModule.mockResolvedValue(true)
    h.getWompiConfig.mockResolvedValue(WOMPI_CONNECTED)
    await dispatchInboundToAiReply(ARGS)
    const genArgs = h.generateReply.mock.calls[0][0]
    const toolResult = await genArgs.executeTool('create_payment_link', {
      amount_cents: 5000,
    })
    expect(h.executeCreatePaymentLink).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        senderUserId: 'user-1',
        inboundMessageId: 'wamid.inbound-1',
      }),
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(toolResult).toEqual({ ok: true, url: 'https://x' })
  })

  it('fail-closed: hasModule que rechaza → sin tools y la respuesta igual sale', async () => {
    h.hasModule.mockRejectedValue(new Error('billing db down'))
    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.executeTool).toBeUndefined()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('el gate de módulo corre después de los gates de elegibilidad (sin RPC extra en no-ops)', async () => {
    h.state.conv = {
      assigned_agent_id: 'agent-9',
      ai_autoreply_disabled: false,
      ai_reply_count: 0,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.hasModule).not.toHaveBeenCalled()
  })

  it('el resto del dispatch queda intacto con tools activos (send + metering)', async () => {
    h.hasModule.mockResolvedValue(true)
    h.getWompiConfig.mockResolvedValue(WOMPI_CONNECTED)
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'increment_usage',
      'claim_ai_reply_slot',
    ])
  })
})

describe('dispatchInboundToAiReply — toolDeps con guard de turno obsoleto (J2 FIX 5)', () => {
  // Mismo shape que getWompiConfig; Wompi conectado es requisito del tool.
  // (Se setea acá porque el beforeEach deja Wompi desconectado.)
  beforeEach(() => {
    h.getWompiConfig.mockResolvedValue({
      status: 'connected',
      publicKeyMasked: 'pub_test_••••••••1234',
      hasPrivateKey: true,
      hasWebhookSecret: false,
    })
  })

  it('toolDeps lleva hasNewerInbound cableado al guard del dispatch', async () => {
    h.hasModule.mockResolvedValue(true)
    await dispatchInboundToAiReply(ARGS)
    const genArgs = h.generateReply.mock.calls[0][0]
    await genArgs.executeTool('create_payment_link', { amount_cents: 100 })
    const deps = h.executeCreatePaymentLink.mock.calls[0][0] as {
      hasNewerInbound?: () => Promise<boolean>
    }
    expect(typeof deps.hasNewerInbound).toBe('function')
    // latestInbound default = el mismo wamid del turno → no obsoleto.
    await expect(deps.hasNewerInbound!()).resolves.toBe(false)
  })

  it('hasNewerInbound del toolDeps detecta un inbound más nuevo', async () => {
    h.hasModule.mockResolvedValue(true)
    h.state.latestInbound = [{ message_id: 'wamid.mas-nuevo' }]
    await dispatchInboundToAiReply(ARGS)
    const genArgs = h.generateReply.mock.calls[0][0]
    await genArgs.executeTool('create_payment_link', { amount_cents: 100 })
    const deps = h.executeCreatePaymentLink.mock.calls[0][0] as {
      hasNewerInbound?: () => Promise<boolean>
    }
    await expect(deps.hasNewerInbound!()).resolves.toBe(true)
  })

  it('sin inboundMessageId no se ofrece el guard (undefined)', async () => {
    h.hasModule.mockResolvedValue(true)
    const { inboundMessageId: _omit, ...legacyArgs } = ARGS
    void _omit
    await dispatchInboundToAiReply(legacyArgs)
    const genArgs = h.generateReply.mock.calls[0][0]
    await genArgs.executeTool('create_payment_link', { amount_cents: 100 })
    const deps = h.executeCreatePaymentLink.mock.calls[0][0] as {
      hasNewerInbound?: unknown
    }
    expect(deps.hasNewerInbound).toBeUndefined()
  })
})

describe('dispatchInboundToAiReply — calificación de leads (T4.5)', () => {
  /** hasModule que dice true SOLO para crm_ai (collections sigue off). */
  function crmAiOnly() {
    h.hasModule.mockImplementation(async (_acct: string, mod: string) => mod === 'crm_ai')
  }

  it('con crm_ai → qualifyLead corre tras responder, con el texto del cliente', async () => {
    crmAiOnly()
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalled()
    expect(h.qualifyLead).toHaveBeenCalledTimes(1)
    expect(h.qualifyLead).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        text: 'hi',
      }),
    )
    // Lleva la config de IA ya cargada (no la re-resuelve).
    const args = h.qualifyLead.mock.calls[0][0] as { config: AiConfig; startedAt?: number }
    expect(args.config.model).toBe('gpt-test')
    // FIX 1c: propaga el timestamp de inicio para el chequeo de budget.
    expect(typeof args.startedAt).toBe('number')
  })

  it('sin crm_ai → no se califica (fail-closed por módulo)', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.qualifyLead).not.toHaveBeenCalled()
  })

  it('qualifyLead que lanza → el dispatch NO se rompe (la respuesta ya salió)', async () => {
    crmAiOnly()
    h.qualifyLead.mockRejectedValue(new Error('qualification exploded'))
    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
  })

  it('hasModule(crm_ai) que rechaza → fail-closed silencioso, dispatch ok', async () => {
    h.hasModule.mockImplementation(async (_acct: string, mod: string) => {
      if (mod === 'crm_ai') throw new Error('billing db down')
      return false
    })
    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()
    expect(h.qualifyLead).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('en handoff NO se califica (solo tras responder de verdad)', async () => {
    crmAiOnly()
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
  })

  it('FIX 6: pasa una VENTANA de los últimos turnos del cliente, no solo el último', async () => {
    crmAiOnly()
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: '¿cuánto cuesta?' },
      { role: 'assistant', content: 'te cuento' },
      { role: 'user', content: 'quiero agendar hoy' },
    ])
    await dispatchInboundToAiReply(ARGS)
    const args = h.qualifyLead.mock.calls[0][0] as { text: string }
    expect(args.text).toContain('¿cuánto cuesta?')
    expect(args.text).toContain('quiero agendar hoy')
  })

  it('ORDEN: engineSendText corre ANTES que qualifyLead (la respuesta primero)', async () => {
    crmAiOnly()
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).toHaveBeenCalled()
    expect(h.qualifyLead).toHaveBeenCalled()
    expect(h.engineSendText.mock.invocationCallOrder[0]).toBeLessThan(
      h.qualifyLead.mock.invocationCallOrder[0],
    )
  })

  it('early-return por newer-inbound con crm_ai ACTIVO → CERO qualifyLead', async () => {
    crmAiOnly()
    h.state.latestInbound = [{ message_id: 'wamid.mas-nuevo' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
  })

  it('early-return por claim perdido con crm_ai ACTIVO → CERO qualifyLead', async () => {
    crmAiOnly()
    h.state.claim = false
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — memoria del agente (S3)', () => {
  it('dispara updateConversationMemory DESPUÉS de enviar la respuesta', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.updateConversationMemory).toHaveBeenCalledTimes(1)
    expect(h.updateConversationMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
      }),
    )
    const memArgs = h.updateConversationMemory.mock.calls[0][0] as {
      startedAt?: number
    }
    expect(typeof memArgs.startedAt).toBe('number')
    expect(h.engineSendText.mock.invocationCallOrder[0]).toBeLessThan(
      h.updateConversationMemory.mock.invocationCallOrder[0],
    )
  })

  it('inyecta summary y contactFacts en el system prompt', async () => {
    h.buildAgentContext.mockResolvedValueOnce({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
      summary: 'El cliente pidió precios el martes.',
      contactFacts: ['Prefiere pagos por Nequi'],
    })
    await dispatchInboundToAiReply(ARGS)
    const systemPrompt = h.generateReply.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('El cliente pidió precios el martes.')
    expect(systemPrompt).toContain('Prefiere pagos por Nequi')
    // Facts before summary, and both framed as reference data.
    expect(systemPrompt.indexOf('Prefiere pagos por Nequi')).toBeLessThan(
      systemPrompt.indexOf('El cliente pidió precios el martes.'),
    )
  })

  it('un fallo de memoria NO rompe el dispatch ni la respuesta ya enviada', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.updateConversationMemory.mockRejectedValue(new Error('memory exploded'))
    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('memory update failed'),
      'memory exploded',
    )
    warn.mockRestore()
  })

  it('en handoff (sin respuesta enviada) NO corre memoria', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
  })

  it('en early-return por newer-inbound NO corre memoria', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.mas-nuevo' }]
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
  })
})

describe('dispatchInboundToAiReply — conversation quota gate (migration 093)', () => {
  it('skips auto-reply when the conversation is over the monthly conversation quota', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await dispatchInboundToAiReply({
      ...ARGS,
      conversationQuotaAllowed: false,
    })

    expect(h.loadAiConfig).not.toHaveBeenCalled()
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([])
    expect(info).toHaveBeenCalledWith(
      '[ai auto-reply] conversation quota blocks new conversations',
    )
    info.mockRestore()
  })

  it('keeps the current AI flow when the conversation is within quota', async () => {
    await dispatchInboundToAiReply(ARGS)
    expect(h.generateReply).toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalled()
  })

  it('defense in depth: a core quota rejection never throws and skips post-send work', async () => {
    const { ConversationQuotaExceededError } = await import(
      '@/lib/billing/conversation-quota'
    )
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.engineSendText.mockRejectedValueOnce(new ConversationQuotaExceededError())

    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()

    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
    error.mockRestore()
  })
})

describe('dispatchInboundToAiReply — quota enforcement (ai_quota_enforcement)', () => {
  function allowedClaim(overrides: Record<string, unknown> = {}) {
    return {
      allowed: true,
      reason: 'allowed',
      period: currentPeriodKey(),
      messages_used: 1,
      messages_limit: null,
      conversations_used: 1,
      conversations_limit: 30,
      conversation_replies: 1,
      conversation_limit: 10,
      conversation_counted: true,
      ...overrides,
    }
  }

  beforeEach(() => {
    __setFeatureFlagForTests('ai_quota_enforcement', true)
    h.state.quotaResult = allowedClaim()
  })

  it('claims quota atomically BEFORE generating, sends, and counts without legacy increments', async () => {
    h.generateReply.mockImplementationOnce(async () => {
      expect(
        h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_quota'),
      ).toBe(true)
      return { text: 'Hello!', handoff: false, usage: null, modelUsed: 'gpt-test' }
    })
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_quota',
        args: { p_account_id: 'acct-1', p_conversation_id: 'conv-1' },
      },
    ])
    expect(
      h.state.rpcCalls.some((c) => c.name === 'increment_usage'),
    ).toBe(false)
    expect(
      h.state.rpcCalls.some((c) => c.name === 'claim_ai_reply_slot'),
    ).toBe(false)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.state.notificationInserts).toEqual([])
  })

  it('quota denied: does not generate/send, disables with quota reason, and notifies admins once per period', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.state.quotaResult = allowedClaim({
      allowed: false,
      reason: 'messages_limit',
      messages_used: 10000,
      messages_limit: 10000,
      conversation_counted: false,
    })

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.sendTypingIndicator).not.toHaveBeenCalled()
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.state.updates).toEqual([
      expect.objectContaining({
        payload: {
          ai_autoreply_disabled: true,
          ai_disable_reason: 'quota',
          ai_quota_paused_period: currentPeriodKey(),
        },
      }),
    ])
    expect(h.state.notificationInserts).toHaveLength(1)

    // Second turn in the same period: still no send, notification deduped.
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.notificationInserts).toHaveLength(1)
    expect(h.state.notificationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      user_id: 'admin-1',
      type: 'ai_quota_exhausted',
    })
    // Denied claim did not reserve → no release RPC for the denied turn.
    expect(h.state.rpcCalls.map((c) => c.name)).not.toContain(
      'release_ai_reply_quota',
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('quota exhausted for account acct-1'),
    )
    warn.mockRestore()
  })

  it('handoff releases the reservation (handoff does not count)', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_quota',
        args: { p_account_id: 'acct-1', p_conversation_id: 'conv-1' },
      },
      {
        name: 'release_ai_reply_quota',
        args: {
          p_account_id: 'acct-1',
          p_conversation_id: 'conv-1',
          p_release_conversation: true,
        },
      },
    ])
    expect(
      h.state.rpcCalls.some((c) => c.name === 'increment_usage'),
    ).toBe(false)
    expect(h.state.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            ai_autoreply_disabled: true,
            ai_disable_reason: 'handoff',
          }),
        }),
      ]),
    )
    expect(h.state.notificationInserts).toEqual([])
  })

  it('generation failure releases the claim fail-safe (no send, no legacy increment)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(new Error('provider down'))

    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_quota',
        args: { p_account_id: 'acct-1', p_conversation_id: 'conv-1' },
      },
      {
        name: 'release_ai_reply_quota',
        args: {
          p_account_id: 'acct-1',
          p_conversation_id: 'conv-1',
          p_release_conversation: true,
        },
      },
    ])
    expect(
      h.state.rpcCalls.some((c) => c.name === 'increment_usage'),
    ).toBe(false)
    error.mockRestore()
  })

  it('AC-3.4: total generation failure hands off without outbound and logs no PII/secret', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loadAiConfig.mockResolvedValue(aiConfig({ handoffAgentId: 'agent-9' }))
    h.generateReply.mockRejectedValue(
      new AiError('sk-secret-key customer private message', {
        code: 'providers_unavailable',
        status: 503,
      }),
    )

    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toContainEqual({
      name: 'release_ai_reply_quota',
      args: {
        p_account_id: 'acct-1',
        p_conversation_id: 'conv-1',
        p_release_conversation: true,
      },
    })
    const logged = error.mock.calls.map((args) => args.map(String).join(' ')).join('\n')
    expect(logged).toContain('acct-1')
    expect(logged).toContain('conv-1')
    expect(logged).toContain('providers_unavailable')
    expect(logged).toContain('503')
    expect(logged).not.toContain('sk-secret-key')
    expect(logged).not.toContain('customer private message')
    expect(h.state.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            ai_autoreply_disabled: true,
            ai_disable_reason: 'handoff',
            ai_quota_paused_period: null,
            ai_handoff_summary: expect.any(String),
          }),
        }),
        expect.objectContaining({
          payload: { assigned_agent_id: 'agent-9' },
        }),
      ]),
    )
    error.mockRestore()
  })

  it('outbound send failure releases the reservation and skips memory/qualification', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.state.quotaResult = allowedClaim({ conversation_counted: false })
    h.engineSendText.mockRejectedValue(new Error('Meta 500'))

    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()

    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_quota',
        args: { p_account_id: 'acct-1', p_conversation_id: 'conv-1' },
      },
      {
        name: 'release_ai_reply_quota',
        args: {
          p_account_id: 'acct-1',
          p_conversation_id: 'conv-1',
          p_release_conversation: false,
        },
      },
    ])
    error.mockRestore()
  })

  it('newer inbound releases the claim and skips send', async () => {
    h.state.latestInbound = [{ message_id: 'wamid.inbound-2' }]
    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_quota',
      'release_ai_reply_quota',
    ])
  })

  it('RPC error fails closed: no generation, no send, logged loudly', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.state.quotaError = { message: 'function does not exist' }

    await expect(dispatchInboundToAiReply(ARGS)).resolves.toBeUndefined()

    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_quota',
    ])
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('claim_ai_reply_quota failed for account acct-1'),
      'function does not exist',
    )
    error.mockRestore()
  })

  it('qualification does not double-count ai_messages when enforcement is on', async () => {
    h.hasModule.mockImplementation(
      async (_acct: string, mod: string) => mod === 'crm_ai',
    )
    await dispatchInboundToAiReply(ARGS)
    expect(h.qualifyLead).toHaveBeenCalledWith(
      expect.objectContaining({ countAiMessages: false }),
    )
    expect(
      h.state.rpcCalls.some((c) => c.name === 'increment_usage'),
    ).toBe(false)
  })

  it('flag off preserves the legacy claim_ai_reply_slot + increment_usage path', async () => {
    __setFeatureFlagForTests('ai_quota_enforcement', false)
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'increment_usage',
      'claim_ai_reply_slot',
    ])
  })

  it('quota pause from a previous period flows through claim and recovers', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_disable_reason: 'quota',
      ai_quota_paused_period: '2020-01-01',
      ai_reply_count: 100,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_quota',
    ])
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('quota pause from the current period flows through claim and recovers with a pack', async () => {
    h.state.conv = {
      assigned_agent_id: null,
      ai_autoreply_disabled: true,
      ai_disable_reason: 'quota',
      ai_quota_paused_period: currentPeriodKey(),
      ai_reply_count: 100,
    }
    await dispatchInboundToAiReply(ARGS)
    expect(h.state.rpcCalls.map((c) => c.name)).toEqual([
      'claim_ai_reply_quota',
    ])
    expect(h.generateReply).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
  })

  it('manual and handoff pauses remain sticky even across periods', async () => {
    for (const reason of ['manual', 'handoff'] as const) {
      h.state.rpcCalls = []
      h.state.conv = {
        assigned_agent_id: null,
        ai_autoreply_disabled: true,
        ai_disable_reason: reason,
        ai_quota_paused_period: '2020-01-01',
        ai_reply_count: 10,
      }
      await dispatchInboundToAiReply(ARGS)
      expect(h.state.rpcCalls).toEqual([])
      expect(h.engineSendText).not.toHaveBeenCalled()
    }
  })
})

describe('dispatchInboundToAiReply — pipeline + guardrail wiring (S6b)', () => {
  const USAGE_1 = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
  const USAGE_2 = { promptTokens: 20, completionTokens: 8, totalTokens: 28 }

  it('runs the shared pipeline: guardrail retries once and sends the grounded reply', async () => {
    h.retrieveKnowledge.mockResolvedValue(['Plan básico: $50.000 COP.'])
    h.generateReply
      .mockResolvedValueOnce({
        text: 'El plan cuesta $150.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'm1',
      })
      .mockResolvedValueOnce({
        text: 'El plan cuesta $50.000.',
        handoff: false,
        usage: USAGE_2,
        modelUsed: 'm2',
      })

    await dispatchInboundToAiReply(ARGS)

    expect(h.generateReply).toHaveBeenCalledTimes(2)
    const retryPrompt = h.generateReply.mock.calls[1][0].systemPrompt as string
    expect(retryPrompt).toContain('PRICE GUARDRAIL')
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'El plan cuesta $50.000.' }),
    )
    expect(h.state.updates).toHaveLength(0)
    // Usage log carries the final model attribution and the summed tokens
    // of both provider calls (initial + strict retry).
    expect(h.state.usageInserts).toHaveLength(1)
    expect(h.state.usageInserts[0]).toMatchObject({
      account_id: 'acct-1',
      conversation_id: 'conv-1',
      mode: 'auto_reply',
      provider: 'openai',
      model: 'm2',
      prompt_tokens: USAGE_1.promptTokens + USAGE_2.promptTokens,
      completion_tokens:
        USAGE_1.completionTokens + USAGE_2.completionTokens,
      total_tokens: USAGE_1.totalTokens + USAGE_2.totalTokens,
    })
    // Legacy metering still counts exactly once on the successful send.
    expect(
      h.state.rpcCalls.filter((c) => c.name === 'increment_usage'),
    ).toHaveLength(1)
  })

  it('hands off (disable + summary + no send) when an unsupported price persists', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.retrieveKnowledge.mockResolvedValue(['Plan básico: $50.000 COP.'])
    h.generateReply
      .mockResolvedValueOnce({
        text: 'El plan cuesta $150.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'm1',
      })
      .mockResolvedValueOnce({
        text: 'El plan cuesta $180.000.',
        handoff: false,
        usage: USAGE_2,
        modelUsed: 'm2',
      })

    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
    })
    expect(h.state.updatePayload?.ai_handoff_summary).toContain(
      'AI agent handed off',
    )
    expect(h.updateConversationMemory).not.toHaveBeenCalled()
    expect(h.qualifyLead).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('hands off when the model quotes a memory amount not backed by active KB (contradiction)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.buildAgentContext.mockResolvedValueOnce({
      messages: [{ role: 'user', content: '¿Cuánto cuesta?' }],
      summary: null,
      contactFacts: ['El cliente dice que el plan cuesta $80.000'],
    })
    h.retrieveKnowledge.mockResolvedValue(['Plan básico: $50.000 COP.'])
    h.generateReply.mockResolvedValue({
      text: 'El plan cuesta $80.000.',
      handoff: false,
      usage: USAGE_1,
      modelUsed: 'm1',
    })

    await dispatchInboundToAiReply(ARGS)

    // Contact facts are data, never price authority: the guardrail flags
    // $80.000 on the first reply and again after the strict retry.
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
    })
    warn.mockRestore()
  })

  it('guardrail handoff releases the quota reservation when enforcement is on (no bot answer counted)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    __setFeatureFlagForTests('ai_quota_enforcement', true)
    h.state.quotaResult = {
      allowed: true,
      reason: 'allowed',
      period: currentPeriodKey(),
      messages_used: 1,
      messages_limit: 10000,
      conversations_used: 1,
      conversations_limit: 30,
      conversation_replies: 1,
      conversation_limit: 10,
      conversation_counted: true,
    }
    h.retrieveKnowledge.mockResolvedValue(['Plan básico: $50.000 COP.'])
    h.generateReply
      .mockResolvedValueOnce({
        text: 'El plan cuesta $150.000.',
        handoff: false,
        usage: USAGE_1,
        modelUsed: 'm1',
      })
      .mockResolvedValueOnce({
        text: 'El plan cuesta $180.000.',
        handoff: false,
        usage: USAGE_2,
        modelUsed: 'm2',
      })

    await dispatchInboundToAiReply(ARGS)

    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.rpcCalls).toEqual([
      {
        name: 'claim_ai_reply_quota',
        args: { p_account_id: 'acct-1', p_conversation_id: 'conv-1' },
      },
      {
        name: 'release_ai_reply_quota',
        args: {
          p_account_id: 'acct-1',
          p_conversation_id: 'conv-1',
          p_release_conversation: true,
        },
      },
    ])
    expect(
      h.state.rpcCalls.some((c) => c.name === 'increment_usage'),
    ).toBe(false)
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
    })
    warn.mockRestore()
  })

  it('model-initiated handoff sentinel keeps working with disable reason handoff', async () => {
    h.generateReply.mockResolvedValue({ text: '', handoff: true })
    await dispatchInboundToAiReply(ARGS)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.state.updatePayload).toMatchObject({
      ai_autoreply_disabled: true,
      ai_disable_reason: 'handoff',
    })
  })
})

describe('dispatchInboundToAiReply — turn attribution logging (S6b)', () => {
  it('logs providerUsed/sourceUsed/model from the pipeline turn (platform fallback)', async () => {
    h.loadAiConfig.mockResolvedValue(
      aiConfig({
        provider: 'openai_compatible',
        model: 'primary-model',
        source: 'platform',
      }),
    )
    h.generateReply.mockResolvedValue({
      text: 'Hola',
      handoff: false,
      usage: { promptTokens: 11, completionTokens: 4, totalTokens: 15 },
      modelUsed: 'fallback-model',
      providerUsed: 'anthropic',
      providerNameUsed: 'mistral',
      sourceUsed: 'platform',
      fallbackUsed: true,
    })

    await dispatchInboundToAiReply(ARGS)

    expect(h.state.usageInserts).toHaveLength(1)
    expect(h.state.usageInserts[0]).toMatchObject({
      account_id: 'acct-1',
      conversation_id: 'conv-1',
      mode: 'auto_reply',
      provider: 'anthropic',
      model: 'fallback-model',
      prompt_tokens: 11,
      completion_tokens: 4,
      total_tokens: 15,
      source: 'platform',
      provider_used: 'mistral',
      fallback_used: true,
    })
  })
})

describe('dispatchInboundToAiReply — scheduling tooling (S2)', () => {
  it('con módulo scheduling + contexto configurado → tools de agendamiento + prompt fecha/instrucciones y dispatch cableado', async () => {
    h.hasModule.mockImplementation(async (_acct: string, mod: string) => mod === 'scheduling')
    h.loadSchedulingContext.mockResolvedValue({
      timezone: 'America/Bogota',
      nowContext:
        'Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)',
      configured: true,
    })
    h.executeSchedulingTool.mockResolvedValue({
      ok: true,
      slots: [],
      timezone: 'America/Bogota',
    })

    await dispatchInboundToAiReply(ARGS)

    const genArgs = h.generateReply.mock.calls[0][0]
    expect(h.hasModule).toHaveBeenCalledWith('acct-1', 'scheduling')
    expect(h.loadSchedulingContext).toHaveBeenCalledWith(
      expect.any(Object),
      'acct-1',
      expect.any(Date),
    )
    expect(genArgs.tools).toEqual(SCHEDULING_TOOLS)
    expect(genArgs.tools).toHaveLength(7)
    expect(typeof genArgs.executeTool).toBe('function')
    expect(genArgs.systemPrompt).toContain(
      'Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)',
    )
    expect(genArgs.systemPrompt).toContain('book_appointment')
    expect(genArgs.systemPrompt).not.toContain(
      'Appointment scheduling is not available for this account.',
    )

    const toolResult = await genArgs.executeTool('list_my_appointments', {})
    expect(h.executeSchedulingTool).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        senderUserId: 'user-1',
        inboundMessageId: 'wamid.inbound-1',
        hasNewerInbound: expect.any(Function),
      }),
      'list_my_appointments',
      {},
    )
    expect(toolResult).toEqual({
      ok: true,
      slots: [],
      timezone: 'America/Bogota',
    })

    // El resto del dispatch sigue intacto: la respuesta del modelo sale
    // y el guard de turno obsoleto se cablea al executor.
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', text: 'Hello!' }),
    )
    const deps = h.executeSchedulingTool.mock.calls[0][0] as {
      hasNewerInbound?: () => Promise<boolean>
    }
    await expect(deps.hasNewerInbound!()).resolves.toBe(false)
  })

  it('sin módulo scheduling (o contexto null) → sin tools y prompt de agendamiento no disponible', async () => {
    h.hasModule.mockResolvedValue(false)
    await dispatchInboundToAiReply(ARGS)
    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.tools).toBeUndefined()
    expect(genArgs.systemPrompt).toContain(
      'Appointment scheduling is not available for this account.',
    )
    expect(h.loadSchedulingContext).not.toHaveBeenCalled()
  })
})
