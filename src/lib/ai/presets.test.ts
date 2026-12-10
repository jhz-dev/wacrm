import { describe, expect, it } from 'vitest'
import {
  PARTRIO_BUSINESS_NAME_PLACEHOLDER,
  PRESET_PARTRIO,
  buildPartrioSystemPrompt,
  buildPresetAiConfig,
} from './presets'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import type { AiConfig } from './types'

describe('PRESET_PARTRIO', () => {
  it('uses the openai_compatible provider pointed at OpenRouter (decision D7)', () => {
    expect(PRESET_PARTRIO.provider).toBe('openai_compatible')
    expect(PRESET_PARTRIO.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(PRESET_PARTRIO.model).toBe('deepseek/deepseek-v4-flash')
  })

  it('normalizes to the OpenRouter chat completions endpoint', () => {
    // Guards against the classic '/api/v1/v1' and pre-appended
    // '/chat/completions' baseUrl mistakes: the provider adapter is the
    // single source of truth for the final endpoint.
    expect(normalizeOpenAiCompatibleBaseUrl(PRESET_PARTRIO.baseUrl)).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    )
  })

  it('carries a Spanish (Colombia) system prompt with a configurable business identity', () => {
    const prompt = PRESET_PARTRIO.systemPrompt
    expect(prompt).toContain(PARTRIO_BUSINESS_NAME_PLACEHOLDER)
    expect(prompt).toMatch(/español colombiano/i)
    expect(prompt).toMatch(/WhatsApp/)
  })

  it('includes the key guardrails in the system prompt', () => {
    const prompt = PRESET_PARTRIO.systemPrompt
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

describe('buildPartrioSystemPrompt', () => {
  it('substitutes the business name into every placeholder', () => {
    const prompt = buildPartrioSystemPrompt('Frigoriferia Doña Marta')
    expect(prompt).not.toContain(PARTRIO_BUSINESS_NAME_PLACEHOLDER)
    expect(prompt).toContain('Frigoriferia Doña Marta')
  })

  it('falls back to a neutral identity for a blank business name', () => {
    const prompt = buildPartrioSystemPrompt('   ')
    expect(prompt).not.toContain(PARTRIO_BUSINESS_NAME_PLACEHOLDER)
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
    expect(config.provider).toBe(PRESET_PARTRIO.provider)
    expect(config.model).toBe(PRESET_PARTRIO.model)
    expect(config.baseUrl).toBe(PRESET_PARTRIO.baseUrl)
    expect(config.apiKey).toBe('sk-or-v1-test')
    expect(config.systemPrompt).toBe(PRESET_PARTRIO.systemPrompt)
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
      systemPrompt: buildPartrioSystemPrompt('Mi Negocio'),
    })
    expect(config.model).toBe('anthropic/claude-haiku-4-5')
    expect(config.autoReplyEnabled).toBe(true)
    expect(config.systemPrompt).toContain('Mi Negocio')
    expect(config.baseUrl).toBe(PRESET_PARTRIO.baseUrl)
  })

  it('rejects a blank API key — the preset deliberately ships no secret', () => {
    expect(() => buildPresetAiConfig('   ')).toThrow(/api key/i)
  })
})
