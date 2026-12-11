import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHATTEO_BUSINESS_NAME_PLACEHOLDER,
  PRESET_CHATTEO,
  buildChatteoSystemPrompt,
  buildPresetAiConfig,
} from './presets'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import { DEFAULT_VISION_MODEL } from './vision'
import { generateReply } from './generate'
import { HANDOFF_SENTINEL, buildSystemPrompt } from './defaults'
import type { AiConfig } from './types'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}))

// The openai-compatible adapter runs every request through the SSRF
// guard, which does a real DNS lookup for openrouter.ai. Pin the lookup
// to a public IP so the integration test below exercises the full guard
// (classification included) without depending on the network.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '104.18.11.2', family: 4 }]),
}))

describe('PRESET_CHATTEO', () => {
  it('uses the openai_compatible provider pointed at OpenRouter (decision D7)', () => {
    expect(PRESET_CHATTEO.provider).toBe('openai_compatible')
    expect(PRESET_CHATTEO.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(PRESET_CHATTEO.model).toBe('deepseek/deepseek-v4-flash')
  })

  it('keeps a cheap multimodal model as the image-turn default (D7 intact)', () => {
    // Verified 2026-12-10 against the OpenRouter models API:
    // google/gemini-3.5-flash accepts image input at $1.50/M prompt
    // tokens, while the text default deepseek/deepseek-v4-flash is
    // text-only. Text turns never leave the cheap model — the swap is
    // per-call, only when the turn carries an image (see vision.ts).
    expect(PRESET_CHATTEO.visionModel).toBe('google/gemini-3.5-flash')
    expect(PRESET_CHATTEO.visionModel).toBe(DEFAULT_VISION_MODEL)
  })

  it('normalizes to the OpenRouter chat completions endpoint', () => {
    // Guards against the classic '/api/v1/v1' and pre-appended
    // '/chat/completions' baseUrl mistakes: the provider adapter is the
    // single source of truth for the final endpoint.
    expect(normalizeOpenAiCompatibleBaseUrl(PRESET_CHATTEO.baseUrl)).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    )
  })

  it('carries a Spanish (Colombia) system prompt with a configurable business identity', () => {
    const prompt = PRESET_CHATTEO.systemPrompt
    expect(prompt).toContain(CHATTEO_BUSINESS_NAME_PLACEHOLDER)
    expect(prompt).toMatch(/español colombiano/i)
    expect(prompt).toMatch(/WhatsApp/)
  })

  it('includes the key guardrails in the system prompt', () => {
    const prompt = PRESET_CHATTEO.systemPrompt
    // Never invent prices or promise things the business doesn't offer.
    expect(prompt).toMatch(/no inventes/i)
    expect(prompt).toMatch(/precios/)
    expect(prompt).toMatch(/promet/i)
    // Human handoff for legal / medical / sensitive payment topics.
    expect(prompt).toMatch(/humano/i)
    expect(prompt).toMatch(/legal/i)
    expect(prompt).toMatch(/m[eé]dic/i)
    expect(prompt).toMatch(/pagos sensibles/i)
    // Warm, direct tone.
    expect(prompt).toMatch(/c[aá]lido/i)
    expect(prompt).toMatch(/directo/i)
  })
})

describe('buildChatteoSystemPrompt', () => {
  it('substitutes the business name into every placeholder', () => {
    const prompt = buildChatteoSystemPrompt('Frigoriferia Doña Marta')
    expect(prompt).not.toContain(CHATTEO_BUSINESS_NAME_PLACEHOLDER)
    expect(prompt).toContain('Frigoriferia Doña Marta')
  })

  it('falls back to a neutral identity for a blank business name', () => {
    const prompt = buildChatteoSystemPrompt('   ')
    expect(prompt).not.toContain(CHATTEO_BUSINESS_NAME_PLACEHOLDER)
    expect(prompt).toMatch(/este negocio/i)
  })
})

describe('buildPresetAiConfig', () => {
  it('builds a complete AiConfig from the preset plus an account key', () => {
    const config = buildPresetAiConfig('sk-or-v1-test')
    const keys: (keyof AiConfig)[] = [
      'provider',
      'model',
      'baseUrl',
      'apiKey',
      'systemPrompt',
      'isActive',
      'autoReplyEnabled',
      'autoReplyMaxPerConversation',
      'handoffAgentId',
      'embeddingsApiKey',
    ]
    for (const key of keys) {
      expect(config, `missing AiConfig key: ${key}`).toHaveProperty(key)
    }
    expect(config.provider).toBe(PRESET_CHATTEO.provider)
    expect(config.model).toBe(PRESET_CHATTEO.model)
    expect(config.baseUrl).toBe(PRESET_CHATTEO.baseUrl)
    expect(config.apiKey).toBe('sk-or-v1-test')
    // The default prompt is the RESOLVED template (neutral identity),
    // never the raw one with {{NOMBRE_NEGOCIO}} in it.
    expect(config.systemPrompt).toBe(buildChatteoSystemPrompt())
    // Conservative defaults: AI on (a key was supplied on purpose),
    // auto-reply off until the account explicitly opts in.
    expect(config.isActive).toBe(true)
    expect(config.autoReplyEnabled).toBe(false)
    expect(config.autoReplyMaxPerConversation).toBeGreaterThan(0)
    expect(config.handoffAgentId).toBeNull()
    expect(config.embeddingsApiKey).toBeNull()
  })

  it('lets onboarding override any field (model swap without touching code)', () => {
    const config = buildPresetAiConfig('sk-or-v1-test', {
      model: 'anthropic/claude-haiku-4-5',
      autoReplyEnabled: true,
      systemPrompt: buildChatteoSystemPrompt('Mi Negocio'),
    })
    expect(config.model).toBe('anthropic/claude-haiku-4-5')
    expect(config.autoReplyEnabled).toBe(true)
    expect(config.systemPrompt).toContain('Mi Negocio')
    expect(config.baseUrl).toBe(PRESET_CHATTEO.baseUrl)
  })

  it('rejects a blank API key — the preset deliberately ships no secret', () => {
    expect(() => buildPresetAiConfig('   ')).toThrow(/api key/i)
  })

  it('wires the preset visionModel into the config (FIX 2)', () => {
    const config = buildPresetAiConfig('sk-or-v1-test')
    expect(config.visionModel).toBe(PRESET_CHATTEO.visionModel)
  })

  it('drops the OpenRouter visionModel when the baseUrl is overridden to another gateway', () => {
    // An OpenRouter model ID on a Groq/Together/vLLM gateway is a
    // guaranteed 400 — the preset must not smuggle it across hosts.
    const config = buildPresetAiConfig('sk-groq', {
      baseUrl: 'https://api.groq.com/openai/v1',
    })
    expect(config.visionModel).toBeNull()
  })

  it('keeps an explicit visionModel override regardless of host', () => {
    const config = buildPresetAiConfig('sk-groq', {
      baseUrl: 'https://api.groq.com/openai/v1',
      visionModel: 'meta-llama/llama-4-scout',
    })
    expect(config.visionModel).toBe('meta-llama/llama-4-scout')
  })

  it('never persists an unresolved placeholder in the default systemPrompt', () => {
    const config = buildPresetAiConfig('sk-test')
    expect(config.systemPrompt).not.toContain('{{')
    expect(config.systemPrompt).toMatch(/este negocio/i)
    expect(config.systemPrompt).toBe(buildChatteoSystemPrompt())
  })
})

// ============================================================
// Integration through the REAL generation path.
//
// auto-reply.ts composes the account's stored `system_prompt` via
// `buildSystemPrompt({ userPrompt, mode: 'auto_reply' })` and hands the
// result to `generateReply`, which dispatches to the openai-compatible
// adapter. These tests replay exactly that path with the preset — only
// the provider HTTP fetch (and DNS, see the mock above) is stubbed.
// ============================================================
describe('PRESET_CHATTEO — integration through generateReply', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  function okResponse(json: unknown): Response {
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: '¡Hola! Con gusto te ayudo.' } }],
        usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  /** The real auto-reply composition: preset prompt as the account's
   *  system_prompt, wrapped by the shared scaffold. */
  function autoReplyPath(businessName: string) {
    const config = buildPresetAiConfig('sk-test', {
      systemPrompt: buildChatteoSystemPrompt(businessName),
      autoReplyEnabled: true,
    })
    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
    })
    return { config, systemPrompt }
  }

  it('sends the OpenRouter request the preset promises (auto-reply path)', async () => {
    const { config, systemPrompt } = autoReplyPath('Gimnasio La Colina')

    const result = await generateReply({
      config,
      systemPrompt,
      messages: [{ role: 'user', content: '¿Cuánto cuesta la membresía mensual?' }],
    })

    expect(result).toEqual({
      text: '¡Hola! Con gusto te ayudo.',
      handoff: false,
      usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
      modelUsed: 'deepseek/deepseek-v4-flash',
    })
    expect(fetchMock).toHaveBeenCalledOnce()

    const [url, opts] = fetchMock.mock.calls[0]
    // Exact OpenRouter endpoint — a single /v1 (no '/api/v1/v1'), and
    // '/chat/completions' appended once by the adapter.
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(url.match(/\/v1\b/g) ?? []).toHaveLength(1)
    expect(opts.headers.Authorization).toBe('Bearer sk-test')

    const body = JSON.parse(opts.body)
    expect(body.model).toBe('deepseek/deepseek-v4-flash')

    const system = body.messages[0]
    expect(system.role).toBe('system')
    // The scaffold composition survived: auto_reply mode teaches the
    // handoff sentinel protocol on top of the preset prompt.
    expect(system.content).toContain(HANDOFF_SENTINEL)
    // Business identity substituted; no placeholder leaks to the model.
    expect(system.content).toContain('Gimnasio La Colina')
    expect(system.content).not.toContain(CHATTEO_BUSINESS_NAME_PLACEHOLDER)
    // Key guardrails survive the composition.
    expect(system.content).toMatch(/no inventes/i)
    expect(system.content).toMatch(/precios/)
    expect(system.content).toMatch(/pagos sensibles/i)
    expect(system.content).toMatch(/c[aá]lido/i)

    // The customer turn follows the system prompt untouched.
    expect(body.messages[1]).toEqual({
      role: 'user',
      content: '¿Cuánto cuesta la membresía mensual?',
    })
  })

  it('propagates a model handoff (sentinel) back through the preset path', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ choices: [{ message: { content: HANDOFF_SENTINEL } }] }),
    )
    const { config, systemPrompt } = autoReplyPath('Gimnasio La Colina')

    const result = await generateReply({
      config,
      systemPrompt,
      messages: [{ role: 'user', content: 'Necesito hablar con alguien, quiero un reembolso' }],
    })

    expect(result.handoff).toBe(true)
    expect(result.text).toBe('')
  })

  it('routes a preset image turn through the preset visionModel (FIX 2 E2E)', async () => {
    const { config, systemPrompt } = autoReplyPath('Gimnasio La Colina')

    const result = await generateReply({
      config,
      systemPrompt,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '[Imagen adjunta: image/jpeg] el comprobante' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/jpeg;base64,/9j/fake' },
            },
          ],
        },
      ],
    })

    // The preset's own visionModel — not dead config anymore.
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.model).toBe(PRESET_CHATTEO.visionModel)
    expect(result.modelUsed).toBe(PRESET_CHATTEO.visionModel)
    expect(JSON.stringify(body.messages)).toContain('image_url')
  })

  it('gives Colombian Spanish explicit precedence in the composed prompt', () => {
    const { systemPrompt } = autoReplyPath('Gimnasio La Colina')

    // The upstream scaffold (defaults.ts, untouched) still says "reply in
    // the same language the customer is writing in". Colombia-first
    // product decision: the preset prompt must EXPLICITLY override that,
    // so both clauses coexist in the composed prompt and ours declares
    // precedence.
    expect(systemPrompt).toMatch(/same language the customer/i)
    expect(systemPrompt).toMatch(/aunque el cliente escriba en otro idioma/i)
    expect(systemPrompt).toMatch(/precedencia/i)
    expect(systemPrompt).toMatch(/pide explícitamente/i)
  })
})
