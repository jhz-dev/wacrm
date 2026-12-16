import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  DEFAULT_VISION_MODEL,
  VISION_DEFAULT_MAX_IMAGE_BYTES,
  imageDataUrl,
  isOpenRouterBaseUrl,
  modelSupportsVision,
  resolveVisionModel,
  stripImageParts,
  visionMaxImageBytes,
  visionTotalTimeoutMs,
} from './vision'
import { IMAGE_UNSEEN_NOTE, formatImageTurn } from './defaults'
import { contentText, hasImageParts, type ChatMessage } from './types'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('content helpers (types.ts)', () => {
  it('contentText passes plain strings through', () => {
    expect(contentText('hola')).toBe('hola')
  })

  it('contentText flattens text parts and ignores image parts', () => {
    expect(
      contentText([
        { type: 'text', text: '[Imagen adjunta: image/jpeg]' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
        { type: 'text', text: 'mire el comprobante' },
      ]),
    ).toBe('[Imagen adjunta: image/jpeg]\nmire el comprobante')
  })

  it('hasImageParts detects image_url parts only in arrays', () => {
    expect(hasImageParts('texto')).toBe(false)
    expect(hasImageParts([{ type: 'text', text: 'x' }])).toBe(false)
    expect(
      hasImageParts([{ type: 'image_url', image_url: { url: 'data:x' } }]),
    ).toBe(true)
  })
})

describe('formatImageTurn (defaults.ts)', () => {
  it('marks an attached image turn with mime + caption', () => {
    expect(
      formatImageTurn({
        mimeType: 'image/jpeg',
        caption: 'el comprobante',
        imageAttached: true,
      }),
    ).toBe('[Imagen adjunta: image/jpeg] el comprobante')
  })

  it('marks a degraded turn with the unseen note', () => {
    expect(
      formatImageTurn({ mimeType: 'image/png', imageAttached: false }),
    ).toBe(`[Imagen adjunta: image/png] ${IMAGE_UNSEEN_NOTE}`)
  })

  it('strips mime parameters and falls back to a bare label', () => {
    expect(
      formatImageTurn({ mimeType: 'image/webp; x=1', imageAttached: true }),
    ).toBe('[Imagen adjunta: image/webp]')
    expect(formatImageTurn({ imageAttached: false })).toBe(
      `[Imagen adjunta] ${IMAGE_UNSEEN_NOTE}`,
    )
  })
})

describe('visionMaxImageBytes', () => {
  it('defaults to 2 MB', () => {
    // WhatsApp recompresses inbound photos (typical 100–500 KB), so 2 MB
    // is ample headroom while halving the RAM/base64 footprint vs 4 MB.
    delete process.env.VISION_MAX_IMAGE_BYTES
    expect(VISION_DEFAULT_MAX_IMAGE_BYTES).toBe(2 * 1024 * 1024)
    expect(visionMaxImageBytes()).toBe(2 * 1024 * 1024)
  })

  it('honours VISION_MAX_IMAGE_BYTES and rejects junk', () => {
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '1048576')
    expect(visionMaxImageBytes()).toBe(1_048_576)
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', 'not-a-number')
    expect(visionMaxImageBytes()).toBe(VISION_DEFAULT_MAX_IMAGE_BYTES)
    vi.stubEnv('VISION_MAX_IMAGE_BYTES', '-5')
    expect(visionMaxImageBytes()).toBe(VISION_DEFAULT_MAX_IMAGE_BYTES)
  })
})

describe('visionTotalTimeoutMs', () => {
  it('defaults to 20 s and honours VISION_TOTAL_TIMEOUT_MS', () => {
    delete process.env.VISION_TOTAL_TIMEOUT_MS
    expect(visionTotalTimeoutMs()).toBe(20_000)
    vi.stubEnv('VISION_TOTAL_TIMEOUT_MS', '5000')
    expect(visionTotalTimeoutMs()).toBe(5_000)
  })
})

describe('modelSupportsVision', () => {
  it('flags the deepseek pure-chat line as text-only', () => {
    // Verified 2026-12-10 against the OpenRouter models API:
    // deepseek/deepseek-v4-flash has input_modalities ["text"] only.
    expect(modelSupportsVision('deepseek/deepseek-v4-flash')).toBe(false)
    expect(modelSupportsVision('deepseek/deepseek-chat')).toBe(false)
    expect(modelSupportsVision('deepseek/deepseek-v3.2')).toBe(false)
  })

  it('treats vision-named deepseek variants as capable', () => {
    expect(modelSupportsVision('deepseek/deepseek-v4-flash-vision-exp')).toBe(
      true,
    )
  })

  it('recognises the known vision-capable families', () => {
    expect(modelSupportsVision('gpt-5.4-mini')).toBe(true)
    expect(modelSupportsVision('gpt-4o-mini')).toBe(true)
    expect(modelSupportsVision('claude-haiku-4-5-20251001')).toBe(true)
    expect(modelSupportsVision('google/gemini-3.5-flash')).toBe(true)
    expect(modelSupportsVision('google/gemini-3.8-flash')).toBe(true)
    expect(modelSupportsVision('qwen/qwen3.8-flash')).toBe(true)
    expect(modelSupportsVision('mistral-small-latest')).toBe(true)
    expect(modelSupportsVision('mistral-small-2603')).toBe(true)
    expect(modelSupportsVision('meta-llama/llama-4-scout')).toBe(true)
  })

  it('treats UNKNOWN models as vision-less — degrade, never assume (L3)', () => {
    // An unknown model that secretly supports images costs a routed
    // fallback call; an unknown text-only model fed image parts costs a
    // provider 400 and a silent thread. The asymmetry decides the bias.
    expect(modelSupportsVision('llama-3.3-70b')).toBe(false)
    expect(modelSupportsVision('my-local-model')).toBe(false)
    expect(modelSupportsVision('mistral-small-3.1')).toBe(false)
    expect(modelSupportsVision('')).toBe(false)
  })
})

describe('isOpenRouterBaseUrl', () => {
  it('recognises openrouter.ai and its subdomains', () => {
    expect(isOpenRouterBaseUrl('https://openrouter.ai/api/v1')).toBe(true)
    expect(isOpenRouterBaseUrl('https://openrouter.ai')).toBe(true)
    expect(isOpenRouterBaseUrl('https://eu.openrouter.ai/api/v1')).toBe(true)
  })

  it('rejects other hosts, junk and nullish values', () => {
    expect(isOpenRouterBaseUrl('https://api.groq.com/openai/v1')).toBe(false)
    expect(isOpenRouterBaseUrl('https://notopenrouter.ai')).toBe(false)
    expect(isOpenRouterBaseUrl('https://openrouter.ai.evil.example')).toBe(false)
    expect(isOpenRouterBaseUrl('not a url')).toBe(false)
    expect(isOpenRouterBaseUrl(null)).toBe(false)
    expect(isOpenRouterBaseUrl(undefined)).toBe(false)
  })
})

describe('resolveVisionModel', () => {
  const OPENROUTER = { provider: 'openai_compatible' as const, baseUrl: 'https://openrouter.ai/api/v1' }
  const GROQ = { provider: 'openai_compatible' as const, baseUrl: 'https://api.groq.com/openai/v1' }

  it('returns the multimodal default ONLY on an OpenRouter base URL (FIX 1a)', () => {
    delete process.env.AI_VISION_MODEL
    expect(DEFAULT_VISION_MODEL).toBe('google/gemini-3.8-flash')
    expect(resolveVisionModel(OPENROUTER)).toBe('google/gemini-3.8-flash')
    // A BYOK account on somebody else's gateway must never receive an
    // OpenRouter model ID — it doesn't exist there and would 400.
    expect(resolveVisionModel(GROQ)).toBeNull()
  })

  it('returns null for native providers (their defaults already see images)', () => {
    delete process.env.AI_VISION_MODEL
    expect(resolveVisionModel({ provider: 'openai', baseUrl: null })).toBeNull()
    expect(resolveVisionModel({ provider: 'anthropic', baseUrl: null })).toBeNull()
  })

  it('prefers config.visionModel over everything (FIX 2)', () => {
    vi.stubEnv('AI_VISION_MODEL', 'env/model')
    expect(
      resolveVisionModel({ ...OPENROUTER, visionModel: 'account/custom-vision' }),
    ).toBe('account/custom-vision')
  })

  it('honours the AI_VISION_MODEL override on any host', () => {
    vi.stubEnv('AI_VISION_MODEL', 'meta-llama/llama-4-scout')
    expect(resolveVisionModel(OPENROUTER)).toBe('meta-llama/llama-4-scout')
    // The env is the operator's explicit choice — it names a model that
    // exists on THEIR gateway, so it is not host-gated.
    expect(resolveVisionModel(GROQ)).toBe('meta-llama/llama-4-scout')
  })

  it('treats AI_VISION_MODEL=none as an explicit opt-out', () => {
    vi.stubEnv('AI_VISION_MODEL', 'none')
    expect(resolveVisionModel(OPENROUTER)).toBeNull()
  })
})

describe('stripImageParts', () => {
  const withImage: ChatMessage = {
    role: 'user',
    content: [
      { type: 'text', text: '[Imagen adjunta: image/jpeg] vea esto' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
    ],
  }

  it('replaces image-carrying turns with annotated text', () => {
    const out = stripImageParts([
      { role: 'assistant', content: 'hola' },
      withImage,
    ])
    expect(out[0]).toEqual({ role: 'assistant', content: 'hola' })
    expect(out[1].role).toBe('user')
    expect(typeof out[1].content).toBe('string')
    expect(out[1].content).toContain('[Imagen adjunta: image/jpeg] vea esto')
    expect(out[1].content).toContain(IMAGE_UNSEEN_NOTE)
    expect(hasImageParts(out[1].content)).toBe(false)
  })

  it('keeps a note-only turn when the message was image-only', () => {
    const out = stripImageParts([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] },
    ])
    expect(out[0].content).toBe(IMAGE_UNSEEN_NOTE)
  })

  it('never mutates the input messages', () => {
    const input: ChatMessage[] = [withImage]
    stripImageParts(input)
    expect(hasImageParts(input[0].content)).toBe(true)
  })
})

describe('imageDataUrl', () => {
  it('builds a base64 data URL', () => {
    expect(imageDataUrl(Buffer.from('hello'), 'image/jpeg')).toBe(
      'data:image/jpeg;base64,aGVsbG8=',
    )
  })
})
