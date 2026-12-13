import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateReply } from './generate'
import type { AiConfig, ChatMessage } from './types'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}))

// Vision-specific coverage for generateReply: per-provider part
// serialization, content-based model routing (text model → vision
// fallback) and the never-crash strip path. The provider wire shapes
// asserted here were verified 2026-12-10 against the OpenAI Chat
// Completions reference (content parts with `image_url.url` accepting
// "a URL of the image or the base64 encoded image data") and the
// Anthropic Messages SDK types (`ImageBlockParam` with a
// `Base64ImageSource` — media_type restricted to jpeg/png/gif/webp —
// or a `URLImageSource`).

// The openai-compatible adapter runs every request through the SSRF
// guard, which does a real DNS lookup. Pin the lookup to a public IP so
// the routing tests below exercise the full guard without network.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '104.18.11.2', family: 4 }]),
}))

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

const DATA_URL = 'data:image/jpeg;base64,/9j/fakejpeg'

const IMAGE_TURN: ChatMessage = {
  role: 'user',
  content: [
    { type: 'text', text: '[Imagen adjunta: image/jpeg] vea el comprobante' },
    { type: 'image_url', image_url: { url: DATA_URL } },
  ],
}

function openAiOk(body: unknown = { choices: [{ message: { content: 'ok' } }] }) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as unknown as Response
}

function anthropicOk() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  delete process.env.AI_VISION_MODEL
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** The provider wire body we asserted against: model + messages whose
 *  content is either a string or an array of parts (both JSON shapes). */
interface SentBody {
  model?: string
  messages: Array<{ content: unknown }>
}

function sentBody(call = 0): SentBody {
  return JSON.parse(fetchMock.mock.calls[call][1].body) as SentBody
}

describe('generateReply — openai part serialization', () => {
  it('passes text + image_url parts through as a content array', async () => {
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({ provider: 'openai', model: 'gpt-5.4-mini' }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    const body = sentBody()
    expect(body.model).toBe('gpt-5.4-mini')
    const user = body.messages[1]
    expect(Array.isArray(user.content)).toBe(true)
    expect(user.content).toEqual([
      { type: 'text', text: '[Imagen adjunta: image/jpeg] vea el comprobante' },
      { type: 'image_url', image_url: { url: DATA_URL } },
    ])
  })
})

describe('generateReply — openai-compatible part serialization + routing', () => {
  it('serializes parts on the compatible wire too', async () => {
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'google/gemini-3.5-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    expect(sentBody().messages[1].content).toEqual([
      { type: 'text', text: '[Imagen adjunta: image/jpeg] vea el comprobante' },
      { type: 'image_url', image_url: { url: DATA_URL } },
    ])
  })

  it('routes an image turn away from the text-only preset model to the vision default (OpenRouter only)', async () => {
    fetchMock.mockResolvedValue(openAiOk())
    const res = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    const body = sentBody()
    // Same key, same endpoint — only the model swaps for this call.
    expect(body.model).toBe('google/gemini-3.5-flash')
    // The image survives the routing.
    expect(JSON.stringify(body.messages)).toContain('image_url')
    // FIX 3: the result reports the model that ACTUALLY served the call.
    expect(res.modelUsed).toBe('google/gemini-3.5-flash')
  })

  it('reports modelUsed = config.model when nothing was routed', async () => {
    fetchMock.mockResolvedValue(openAiOk())
    const res = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hola' }],
    })
    expect(res.modelUsed).toBe('deepseek/deepseek-v4-flash')
  })

  it('prefers config.visionModel over env and the built-in default (FIX 2)', async () => {
    vi.stubEnv('AI_VISION_MODEL', 'env/should-lose')
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://openrouter.ai/api/v1',
        visionModel: 'account/custom-vision-model',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    expect(sentBody().model).toBe('account/custom-vision-model')
  })

  it('NEVER sends an OpenRouter model ID to a BYOK gateway (FIX 1)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://api.groq.com/openai/v1',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    // The call went to the account's OWN gateway...
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.groq.com')
    const body = JSON.parse(opts.body)
    // ...with the account's OWN model — no phantom gemini swap — and the
    // image degraded to the annotated text turn instead.
    expect(body.model).toBe('deepseek/deepseek-v4-flash')
    expect(JSON.stringify(body)).not.toContain('gemini')
    expect(JSON.stringify(body)).not.toContain('image_url')
    expect(body.messages[1].content).toContain('el modelo no pudo ver la imagen')
    expect(warn).toHaveBeenCalled()
  })

  it('honours the AI_VISION_MODEL override', async () => {
    vi.stubEnv('AI_VISION_MODEL', 'openai/gpt-5.4-mini')
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    expect(sentBody().model).toBe('openai/gpt-5.4-mini')
  })

  it('does NOT reroute text-only turns (D7: the cheap model keeps plain text)', async () => {
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hola' }],
    })
    expect(sentBody().model).toBe('deepseek/deepseek-v4-flash')
  })
})

describe('generateReply — vision-less model without a fallback', () => {
  it('strips image parts with a warn + an in-turn note, and never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValue(openAiOk())
    // Native provider + text-only model → no vision fallback exists.
    const res = await generateReply({
      config: config({ provider: 'openai', model: 'deepseek/deepseek-chat' }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    expect(res.text).toBe('ok')
    expect(res.modelUsed).toBe('deepseek/deepseek-chat')
    const body = sentBody()
    expect(JSON.stringify(body)).not.toContain('image_url')
    expect(body.messages[1].content).toContain('el modelo no pudo ver la imagen')
    expect(body.messages[1].content).toContain('vea el comprobante')
    expect(warn).toHaveBeenCalled()
  })

  it('treats an UNKNOWN model as vision-less and strips (L3 bias)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({ provider: 'openai', model: 'llama-3.3-70b' }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    const body = sentBody()
    expect(body.model).toBe('llama-3.3-70b')
    expect(JSON.stringify(body)).not.toContain('image_url')
    expect(body.messages[1].content).toContain('el modelo no pudo ver la imagen')
    expect(warn).toHaveBeenCalled()
  })

  it('respects AI_VISION_MODEL=none as an explicit opt-out', async () => {
    vi.stubEnv('AI_VISION_MODEL', 'none')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValue(openAiOk())
    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://8.8.8.8/v1',
      }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    const body = sentBody()
    expect(body.model).toBe('deepseek/deepseek-v4-flash')
    expect(JSON.stringify(body)).not.toContain('image_url')
  })
})

describe('generateReply — anthropic part serialization', () => {
  it('converts a base64 data URL into an anthropic base64 image block', async () => {
    fetchMock.mockResolvedValue(anthropicOk())
    await generateReply({
      config: config({ provider: 'anthropic', model: 'claude-haiku-4-5-20251001' }),
      systemPrompt: 'sys',
      messages: [IMAGE_TURN],
    })
    const content = sentBody().messages[0].content
    expect(content).toEqual([
      { type: 'text', text: '[Imagen adjunta: image/jpeg] vea el comprobante' },
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/jpeg',
          data: '/9j/fakejpeg',
        },
      },
    ])
  })

  it('passes an http(s) image URL through as an anthropic url source', async () => {
    fetchMock.mockResolvedValue(anthropicOk())
    await generateReply({
      config: config({ provider: 'anthropic', model: 'claude-haiku-4-5-20251001' }),
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'https://cdn.example.com/pic.jpg' },
            },
          ],
        },
      ],
    })
    expect(sentBody().messages[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'url', url: 'https://cdn.example.com/pic.jpg' },
      },
    ])
  })

  it('degrades a mime Anthropic cannot accept to a text note instead of crashing', async () => {
    fetchMock.mockResolvedValue(anthropicOk())
    await generateReply({
      config: config({ provider: 'anthropic', model: 'claude-haiku-4-5-20251001' }),
      systemPrompt: 'sys',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'heaic?' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/heic;base64,AAAA' },
            },
          ],
        },
      ],
    })
    const content = sentBody().messages[0].content as Array<{ type: string; text?: string }>
    expect(JSON.stringify(content)).not.toContain('heic')
    expect(content[0]).toEqual({ type: 'text', text: 'heaic?' })
    expect(content[1].type).toBe('text')
    expect(content[1].text).toContain('el modelo no pudo ver la imagen')
  })
})
