import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AiConfig, ChatMessage, ImageUrlContentPart, TextContentPart } from './types'

// Vision dispatch coverage: an inbound WhatsApp image is downloaded from
// Meta, inlined as a base64 data URL on the customer's turn, and ANY
// failure (oversize, download, credentials) degrades to a descriptive
// text turn — the dispatch contract ("never throws") is untouched.
// Mirrors the mock harness of auto-reply.test.ts.

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountMetaCredentials: vi.fn(),
  sendTypingIndicator: vi.fn(),
  getMediaUrl: vi.fn(),
  downloadMedia: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    rpcCalls: [] as { name: string; args: unknown }[],
    latestInbound: [] as { message_id: string }[],
    updates: [] as { payload: Record<string, unknown> }[],
    usageInserts: [] as Record<string, unknown>[],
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
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTypingIndicator: h.sendTypingIndicator,
  getMediaUrl: h.getMediaUrl,
  downloadMedia: h.downloadMedia,
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  RATE_LIMITS: { aiAutoReplyAccount: { limit: 30, windowMs: 60_000 } },
}))
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'ai_usage_log') {
        return {
          insert: (row: Record<string, unknown>) => {
            h.state.usageInserts.push(row)
            return Promise.resolve({ error: null })
          },
        }
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
          update: () => {
            const result = Promise.resolve({ error: null })
            return { eq: () => result }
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
          const filter = Object.assign(result, { is: () => result })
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
import { IMAGE_UNSEEN_NOTE } from './defaults'

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  conversationQuotaAllowed: true,
  inboundMessageId: 'wamid.img-1',
}

const IMAGE_ARGS = {
  ...ARGS,
  inboundImage: {
    mediaId: 'media-img-1',
    mimeType: 'image/jpeg',
    caption: 'el comprobante de pago',
  },
}

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'deepseek/deepseek-v4-flash',
    baseUrl: 'https://openrouter.ai/api/v1',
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

/** Shape of the image turns under test: an annotated text part followed
 *  by the inline/URL image part. */
type ImageTurnParts = [TextContentPart, ImageUrlContentPart]

/** The messages array generateReply was called with. */
function generatedMessages(): ChatMessage[] {
  return h.generateReply.mock.calls.at(-1)![0].messages
}

function lastTurn(): ChatMessage {
  return generatedMessages()[generatedMessages().length - 1]
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
  }
  h.state.autoResponders = []
  h.state.claim = true
  h.state.rpcCalls = []
  h.state.updates = []
  h.state.usageInserts = []
  h.state.latestInbound = [{ message_id: 'wamid.img-1' }]
  h.loadAiConfig.mockResolvedValue(aiConfig())
  h.buildConversationContext.mockResolvedValue([
    { role: 'user', content: 'hola, le pago y le mando la foto' },
    { role: 'assistant', content: '¡Claro! Quedamos atentos.' },
  ])
  h.retrieveKnowledge.mockResolvedValue([])
  h.generateReply.mockResolvedValue({
    text: '¡Recibimos tu comprobante!',
    handoff: false,
    usage: null,
  })
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm1' })
  h.loadAccountMetaCredentials.mockResolvedValue({
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
  })
  h.sendTypingIndicator.mockResolvedValue(undefined)
  h.getMediaUrl.mockResolvedValue({
    url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
    mimeType: 'image/jpeg',
    fileSize: 120_000,
  })
  h.downloadMedia.mockResolvedValue({
    buffer: Buffer.from('fake-jpeg-bytes'),
    contentType: 'image/jpeg',
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('dispatchInboundToAiReply — image inbounds', () => {
  it('attaches the downloaded image as a base64 data URL on the customer turn', async () => {
    await dispatchInboundToAiReply(IMAGE_ARGS)

    const turn = lastTurn()
    expect(turn.role).toBe('user')
    expect(Array.isArray(turn.content)).toBe(true)
    const parts = turn.content as ImageTurnParts
    expect(parts[0]).toEqual({
      type: 'text',
      text: '[Imagen adjunta: image/jpeg] el comprobante de pago',
    })
    expect(parts[1].type).toBe('image_url')
    expect(parts[1].image_url.url).toBe(
      `data:image/jpeg;base64,${Buffer.from('fake-jpeg-bytes').toString('base64')}`,
    )
    // The reply still goes out.
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })

  it('excludes the persisted inbound row from the built context (the attached turn replaces it)', async () => {
    await dispatchInboundToAiReply(IMAGE_ARGS)
    expect(h.buildConversationContext).toHaveBeenCalledOnce()
    const call = h.buildConversationContext.mock.calls[0]
    expect(call[1]).toBe('conv-1')
    expect(call[3]).toEqual({ excludeMessageId: 'wamid.img-1' })
  })

  it('does not early-out on an empty context when an image is the inbound', async () => {
    h.buildConversationContext.mockResolvedValue([])
    await dispatchInboundToAiReply(IMAGE_ARGS)
    expect(h.generateReply).toHaveBeenCalledOnce()
    expect(generatedMessages()).toHaveLength(1)
    expect(Array.isArray(lastTurn().content)).toBe(true)
  })

  it('degrades to the unseen-note text turn when Meta reports an oversize file', async () => {
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '10')
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
      mimeType: 'image/jpeg',
      fileSize: 100,
    })
    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()

    expect(h.downloadMedia).not.toHaveBeenCalled()
    expect(h.generateReply).toHaveBeenCalledOnce()
    const turn = lastTurn()
    expect(typeof turn.content).toBe('string')
    expect(turn.content).toContain(IMAGE_UNSEEN_NOTE)
    expect(turn.content).toContain('el comprobante de pago')
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })

  it('degrades when the downloaded bytes exceed the cap', async () => {
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '10')
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
      mimeType: 'image/jpeg',
      fileSize: null,
    })
    h.downloadMedia.mockResolvedValue({
      buffer: Buffer.alloc(100, 1),
      contentType: 'image/jpeg',
    })
    await dispatchInboundToAiReply(IMAGE_ARGS)
    expect(typeof lastTurn().content).toBe('string')
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })

  it('degrades when the download fails and never throws', async () => {
    h.downloadMedia.mockRejectedValue(new Error('CDN 500'))
    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()
    expect(h.generateReply).toHaveBeenCalledOnce()
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })

  it('degrades when the Meta media resolve fails and never throws', async () => {
    h.getMediaUrl.mockRejectedValue(new Error('meta 404'))
    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()
    expect(h.generateReply).toHaveBeenCalledOnce()
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })

  it('degrades when the account credentials cannot be loaded and never throws', async () => {
    h.loadAccountMetaCredentials.mockRejectedValue(new Error('no config'))
    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()
    expect(h.generateReply).toHaveBeenCalledOnce()
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })

  it('refuses to inline non-image media (mislabelled mime)', async () => {
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
      mimeType: 'application/pdf',
      fileSize: 1000,
    })
    h.downloadMedia.mockResolvedValue({
      buffer: Buffer.from('pdf'),
      contentType: 'application/pdf',
    })
    const args = {
      ...ARGS,
      inboundImage: { mediaId: 'media-img-1', mimeType: null, caption: null },
    }
    await dispatchInboundToAiReply(args)
    expect(typeof lastTurn().content).toBe('string')
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })

  it('keeps the turn caption-less clean when the image has no caption', async () => {
    const args = {
      ...ARGS,
      inboundImage: { mediaId: 'media-img-1', mimeType: 'image/png', caption: null },
    }
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
      mimeType: 'image/png',
      fileSize: 10,
    })
    await dispatchInboundToAiReply(args)
    const parts = lastTurn().content as ImageTurnParts
    expect(parts[0].text).toBe('[Imagen adjunta: image/png]')
    expect(parts[1].image_url.url).toMatch(/^data:image\/png;base64,/)
  })
})

describe('dispatchInboundToAiReply — image deadline wiring', () => {
  it('rides ONE AbortSignal deadline on both Meta legs', async () => {
    await dispatchInboundToAiReply(IMAGE_ARGS)

    const resolveSignal = h.getMediaUrl.mock.calls[0][0].signal
    const downloadSignal = h.downloadMedia.mock.calls[0][0].signal
    // Same object on both legs: one deadline bounds resolve + download,
    // so a hung CDN can't eat the after() budget generateReply needs.
    expect(resolveSignal).toBeInstanceOf(AbortSignal)
    expect(downloadSignal).toBe(resolveSignal)
  })

  it('aborts a hung download at the deadline and degrades to text without hanging', async () => {
    vi.stubEnv('VISION_TOTAL_TIMEOUT_MS', '40')
    // A download that never resolves on its own — it only settles when
    // the deadline signal it was handed fires (what a real fetch does).
    h.downloadMedia.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error('The operation was aborted'))
            return
          }
          signal?.addEventListener(
            'abort',
            () => reject(new Error('The operation was aborted')),
            { once: true },
          )
        }),
    )

    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()

    expect(h.generateReply).toHaveBeenCalledOnce()
    const turn = lastTurn()
    expect(typeof turn.content).toBe('string')
    expect(turn.content).toContain(IMAGE_UNSEEN_NOTE)
    // The customer still gets an answer.
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })
})

describe('dispatchInboundToAiReply — image transfer cap', () => {
  it('hands the vision cap to downloadMedia so an oversized declared body is refused pre-materialization', async () => {
    // Cap above the mocked fileSize (120_000) so the pre-check passes and
    // the download leg — where the transfer cap rides — is reached.
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '1000000')
    await dispatchInboundToAiReply(IMAGE_ARGS)
    expect(h.downloadMedia.mock.calls[0][0].maxBytes).toBe(1_000_000)
  })

  it('degrades to text when the declared Content-Length blows the cap', async () => {
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '10')
    h.getMediaUrl.mockResolvedValue({
      url: 'https://lookaside.fbsbx.com/whatsapp/img-1',
      mimeType: 'image/jpeg',
      fileSize: null, // Meta omitted it — the transfer cap must catch this
    })
    h.downloadMedia.mockImplementation(async ({ maxBytes }: { maxBytes?: number }) => {
      // Mirror the real downloadMedia contract: declared oversize throws
      // BEFORE materializing, which buildImageTurn degrades like any
      // other download failure.
      if (maxBytes != null && 100 > maxBytes) {
        throw new Error(`Media download exceeds the ${maxBytes}-byte cap (Content-Length: 100)`)
      }
      return { buffer: Buffer.alloc(100, 1), contentType: 'image/jpeg' }
    })

    await expect(dispatchInboundToAiReply(IMAGE_ARGS)).resolves.toBeUndefined()
    expect(h.generateReply).toHaveBeenCalledOnce()
    expect(lastTurn().content).toContain(IMAGE_UNSEEN_NOTE)
  })
})

describe('dispatchInboundToAiReply — usage log honesty (FIX 3)', () => {
  it('logs the model that ACTUALLY served the call, not config.model', async () => {
    // config.model is deepseek; generateReply reports it routed the image
    // turn to the vision fallback. ai_usage_log must record the truth or
    // cost attribution lies.
    h.generateReply.mockResolvedValue({
      text: '¡Recibimos tu comprobante!',
      handoff: false,
      usage: { promptTokens: 900, completionTokens: 30, totalTokens: 930 },
      modelUsed: 'google/gemini-3.5-flash',
    })

    await dispatchInboundToAiReply(IMAGE_ARGS)

    expect(h.state.usageInserts).toHaveLength(1)
    expect(h.state.usageInserts[0].model).toBe('google/gemini-3.5-flash')
    expect(h.state.usageInserts[0].model).not.toBe('deepseek/deepseek-v4-flash')
  })
})

describe('dispatchInboundToAiReply — mirrored image URL (FIX 4)', () => {
  const MIRROR_URL =
    'https://cdn.test/chat-media/account-acc-1/inbound/media-img-1-image-1700000000.jpg'
  const MIRROR_ARGS = {
    ...ARGS,
    inboundImage: {
      mediaId: 'media-img-1',
      mimeType: 'image/jpeg',
      caption: 'el comprobante de pago',
      mediaUrl: MIRROR_URL,
    },
  }

  it('uses the durable mirror URL directly — zero Meta media calls, zero base64', async () => {
    await dispatchInboundToAiReply(MIRROR_ARGS)

    // The mirror already downloaded the bytes during persistence; going
    // back to Meta would be a second download for the same photo.
    expect(h.getMediaUrl).not.toHaveBeenCalled()
    expect(h.downloadMedia).not.toHaveBeenCalled()

    const parts = lastTurn().content as ImageTurnParts
    expect(parts[0]).toEqual({
      type: 'text',
      text: '[Imagen adjunta: image/jpeg] el comprobante de pago',
    })
    expect(parts[1]).toEqual({ type: 'image_url', image_url: { url: MIRROR_URL } })
    expect(h.engineSendText).toHaveBeenCalledOnce()
  })

  it('falls back to the Meta download when the persisted URL is the expiring proxy path', async () => {
    await dispatchInboundToAiReply({
      ...MIRROR_ARGS,
      inboundImage: {
        ...MIRROR_ARGS.inboundImage,
        mediaUrl: '/api/whatsapp/media/media-img-1',
      },
    })

    // A relative proxy path is not fetchable by a provider — the bytes
    // must be inlined instead.
    expect(h.getMediaUrl).toHaveBeenCalledOnce()
    expect(h.downloadMedia).toHaveBeenCalledOnce()
    const parts = lastTurn().content as ImageTurnParts
    expect(parts[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/)
  })

  it('falls back to the Meta download when there is no mirror at all', async () => {
    await dispatchInboundToAiReply({
      ...MIRROR_ARGS,
      inboundImage: { ...MIRROR_ARGS.inboundImage, mediaUrl: null },
    })

    expect(h.downloadMedia).toHaveBeenCalledOnce()
    const parts = lastTurn().content as ImageTurnParts
    expect(parts[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/)
  })
})
