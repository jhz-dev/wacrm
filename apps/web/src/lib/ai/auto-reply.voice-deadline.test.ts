import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AiConfig } from './types'

/**
 * Deadline coverage for the voice-note pipeline, exercised against the
 * REAL `getMediaUrl` / `downloadMedia` (meta-api) and the REAL
 * `transcribeAudio` — only `fetch` and the DB are faked. The unit suite
 * (auto-reply.test.ts) mocks those modules wholesale and therefore
 * can't see whether an abort signal actually rides along on the wire.
 *
 * The webhook's after() runs under `maxDuration = 60`: without a total
 * deadline, a hung Meta CDN download (no timeout of its own) plus a
 * 15 s STT call could eat the whole budget and starve the reply.
 */

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    claim: true as boolean,
    updates: [] as { payload: Record<string, unknown> }[],
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
  buildAgentContext: async (
    db: unknown,
    _accountId: string,
    conversationId: string,
    _contactId: string,
    opts?: unknown,
  ) => ({
    messages: await h.buildConversationContext(db, conversationId, undefined, opts),
    summary: null,
    contactFacts: [],
  }),
}))
vi.mock('./memory', () => ({
  updateConversationMemory: vi.fn(async () => ({
    summarized: false,
    factsStored: 0,
  })),
}))
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
// Collections tooling (T4.4): estos tests no ejercitan tools — el gate
// de módulo queda en false (fail-closed) y el dispatch no ofrece tools.
vi.mock('@/lib/billing/subscription', () => ({
  hasModule: vi.fn(async () => false),
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountMetaCredentials: h.loadAccountMetaCredentials,
}))
// Keep getMediaUrl / downloadMedia REAL — that's the point of this file.
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, sendTypingIndicator: h.sendTypingIndicator }
})
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () => Promise.resolve({ data: [], error: null }),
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
          update: (payload: Record<string, unknown>) => {
            h.state.updates.push({ payload })
            type EqChain = PromiseLike<{ error: null }> & {
              eq: (column: string, value: unknown) => EqChain
            }
            const make = (): EqChain =>
              Object.assign(Promise.resolve({ error: null }), {
                eq: (_column: string, _value: unknown) => make(),
              })
            return make()
          },
        }
        return chain
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updates.push({ payload })
          const result = Promise.resolve({ error: null })
          const filter = Object.assign(result, {
            is: () => result,
          })
          return { eq: () => filter }
        },
      }
    },
    rpc: (name: string, args: unknown) => {
      h.state.rpcCalls.push({ name, args })
      return Promise.resolve({ data: h.state.claim, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'
import { AUDIO_STT_FAILURE_REPLY } from './defaults'

const AUDIO_ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  conversationQuotaAllowed: true,
  inboundMessageId: 'wamid.inbound-1',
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

const fetchMock = vi.fn()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Route the three real fetches of the voice pipeline by URL. */
function happyFetch(url: string): Promise<Response> {
  if (url.includes('media-voice-1')) {
    return Promise.resolve(
      jsonResponse({
        url: 'https://cdn.test/whatsapp/voice-1',
        mime_type: 'audio/ogg; codecs=opus',
        file_size: '1200',
      }),
    )
  }
  if (url.startsWith('https://cdn.test')) {
    return Promise.resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'audio/ogg' },
      }),
    )
  }
  if (url.includes('/audio/transcriptions')) {
    return Promise.resolve(jsonResponse({ text: 'hola desde whisper' }))
  }
  return Promise.reject(new Error(`unexpected fetch: ${url}`))
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('STT_API_KEY', 'sk-stt-test')
  vi.stubEnv('STT_TOTAL_TIMEOUT_MS', '5000')
  fetchMock.mockImplementation((url: string) => happyFetch(url))
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.claim = true
  h.state.updates = []
  h.state.rpcCalls = []
  h.state.latestInbound = [{ message_id: 'wamid.inbound-1' }]
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false, usage: null })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function callFor(fragment: string): [string, RequestInit | undefined] {
  const call = fetchMock.mock.calls.find(([url]) =>
    String(url).includes(fragment),
  )
  if (!call) throw new Error(`no fetch call matching ${fragment}`)
  return call as [string, RequestInit | undefined]
}

describe('voice pipeline — total operation deadline', () => {
  it('rides the same abort signal on Meta resolve, download AND the STT call', async () => {
    await dispatchInboundToAiReply(AUDIO_ARGS)

    // End-to-end through the real modules: the transcript reached the model.
    expect(h.generateReply.mock.calls[0][0].messages).toEqual([
      {
        role: 'user',
        content: '[Voice note transcription] hola desde whisper',
      },
    ])
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Hello!' }),
    )

    // Every leg of the operation carries an AbortSignal — removing the
    // pass-through in transcribeVoiceNote/meta-api/transcribe turns any
    // of these red.
    expect(callFor('media-voice-1')[1]?.signal).toBeInstanceOf(AbortSignal)
    expect(callFor('cdn.test')[1]?.signal).toBeInstanceOf(AbortSignal)
    expect(callFor('/audio/transcriptions')[1]?.signal).toBeInstanceOf(
      AbortSignal,
    )
  })

  it('degrades by timeout instead of hanging when the download never resolves', async () => {
    vi.stubEnv('STT_TOTAL_TIMEOUT_MS', '50')
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('media-voice-1')) {
        return happyFetch(url)
      }
      if (url.startsWith('https://cdn.test')) {
        // Faithful hang: never settles on its own; only the caller's
        // abort signal ends it. No signal passed → this test times out.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true },
          )
        })
      }
      return happyFetch(url)
    })

    await expect(
      dispatchInboundToAiReply(AUDIO_ARGS),
    ).resolves.toBeUndefined()

    // No hang, no throw: the apology + handoff degradation ran.
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: AUDIO_STT_FAILURE_REPLY }),
    )
    expect(h.state.updates.some((u) => u.payload.ai_autoreply_disabled)).toBe(
      true,
    )
  }, 10_000)
})
