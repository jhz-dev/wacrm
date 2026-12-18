import { beforeEach, describe, expect, it, vi } from 'vitest'

const generateReply = vi.fn()
vi.mock('./generate', () => ({
  generateReply: (...args: unknown[]) => generateReply(...args),
}))

import type { AiConfig } from './types'
import {
  buildTemplateSuggestionContext,
  buildTemplateSuggestionsPrompt,
  generateTemplateSuggestions,
  hasTemplateSuggestionContext,
  parseTemplateSuggestionsJson,
  templateSuggestionSourceHash,
} from './template-suggestions'

const CONFIG: AiConfig = {
  provider: 'openai_compatible',
  model: 'test-model',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: 'test-key',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: false,
  autoReplyMaxPerConversation: 3,
  handoffAgentId: null,
  embeddingsApiKey: null,
  source: 'platform',
}

const validSuggestion = (name: string) => ({
  name,
  title: 'Recordatorio de cita',
  description: 'Recuerda a tus clientes su próxima cita.',
  category: 'Utility',
  body_text: 'Hola {{1}}, te recordamos tu cita de {{2}} el {{3}}.',
  sample_values: { body: ['Ana', 'Corte de cabello', 'viernes 10:00 a. m.'] },
})

beforeEach(() => {
  generateReply.mockReset()
})

describe('template suggestion context', () => {
  it('builds context from onboarding state and detects meaningful content', () => {
    const context = buildTemplateSuggestionContext('Cuenta', {
      businessName: '  Panadería Luna ',
      vertical: 'shop',
      businessDescription: 'Pan artesanal',
      businessProfile: {
        whatYouSell: 'Pan',
        prices: '5.000',
        faq: ['¿Tienen domicilio?'],
      },
    })
    expect(context).toEqual({
      businessName: 'Panadería Luna',
      vertical: 'shop',
      description: 'Pan artesanal',
      profile: {
        whatYouSell: 'Pan',
        prices: '5.000',
        faq: ['¿Tienen domicilio?'],
      },
    })
    expect(hasTemplateSuggestionContext(context)).toBe(true)
    expect(
      hasTemplateSuggestionContext(
        buildTemplateSuggestionContext('Cuenta', {}),
      ),
    ).toBe(false)
  })

  it('builds a language-specific prompt with hard guardrails', () => {
    const prompt = buildTemplateSuggestionsPrompt('es_CO')
    expect(prompt).toContain('Colombian Spanish')
    expect(prompt).toContain('"suggestions"')
    expect(prompt).toContain('{{1}}')
    expect(prompt).toContain('no inventes precios')
    expect(prompt).toContain('información no confiable')
  })

  it('hashes context + language deterministically', () => {
    const context = buildTemplateSuggestionContext('Cuenta', {
      vertical: 'gym',
    })
    expect(templateSuggestionSourceHash(context, 'es_CO')).toBe(
      templateSuggestionSourceHash(
        buildTemplateSuggestionContext('Cuenta', { vertical: 'gym' }),
        'es_CO',
      ),
    )
    expect(templateSuggestionSourceHash(context, 'es_CO')).not.toBe(
      templateSuggestionSourceHash(context, 'en_US'),
    )
  })
})

describe('parseTemplateSuggestionsJson', () => {
  it('parses valid JSON and strips markdown fences', () => {
    const raw =
      '```json\n' +
      JSON.stringify({ suggestions: [validSuggestion('recordatorio_cita')] }) +
      '\n```'
    expect(parseTemplateSuggestionsJson(raw, 'es_CO')).toEqual([
      {
        slug: 'recordatorio_cita',
        ...validSuggestion('recordatorio_cita'),
        language: 'es_CO',
        sample_values: {
          body: ['Ana', 'Corte de cabello', 'viernes 10:00 a. m.'],
        },
      },
    ])
  })

  it('drops invalid candidates individually and dedupes names', () => {
    const raw = JSON.stringify({
      suggestions: [
        validSuggestion('uno'),
        validSuggestion('uno'),
        { ...validSuggestion('dos'), category: 'Authentication' },
        { ...validSuggestion('Tres'), name: 'Tres' },
        { ...validSuggestion('cuatro'), title: '' },
        {
          ...validSuggestion('cinco'),
          body_text: 'Hola {{nombre}}',
          sample_values: { body: ['Ana'] },
        },
        {
          ...validSuggestion('seis'),
          sample_values: { body: [] },
        },
        { ...validSuggestion('siete'), category: 'marketing' },
        validSuggestion('ocho'),
      ],
    })
    const items = parseTemplateSuggestionsJson(raw, 'es_CO')
    expect(items.map((item) => item.name)).toEqual(['uno', 'siete', 'ocho'])
    expect(items[1].category).toBe('Marketing')
  })

  it('caps at 4 items and tolerates garbage', () => {
    const raw = JSON.stringify({
      suggestions: ['a', 'b', 'c', 'd', 'e', 'f'].map((name) =>
        validSuggestion(name),
      ),
    })
    expect(parseTemplateSuggestionsJson(raw, 'es_CO')).toHaveLength(4)
    expect(parseTemplateSuggestionsJson('no json', 'es_CO')).toEqual([])
    expect(parseTemplateSuggestionsJson('[]', 'es_CO')).toEqual([])
    expect(
      parseTemplateSuggestionsJson(JSON.stringify({ suggestions: 'nope' }), 'es_CO'),
    ).toEqual([])
  })
})

describe('generateTemplateSuggestions', () => {
  it('calls generateReply with the prompt and parses the result', async () => {
    generateReply.mockResolvedValue({
      text: JSON.stringify({ suggestions: [validSuggestion('recordatorio_cita')] }),
      modelUsed: 'test-model',
      usage: null,
    })
    const result = await generateTemplateSuggestions({
      config: CONFIG,
      language: 'es_CO',
      context: buildTemplateSuggestionContext('Cuenta', {
        vertical: 'clinic',
      }),
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.items[0].name).toBe('recordatorio_cita')
    }
    expect(generateReply).toHaveBeenCalledTimes(1)
    const call = generateReply.mock.calls[0][0] as {
      config: AiConfig
      systemPrompt: string
      messages: { content: string }[]
      timeoutMs: number
    }
    expect(call.config).toBe(CONFIG)
    expect(call.systemPrompt).toContain('Colombian Spanish')
    expect(call.messages[0].content).toContain('clinic')
    expect(call.timeoutMs).toBe(20_000)
  })

  it('returns no_context when there is no business info', async () => {
    const result = await generateTemplateSuggestions({
      config: CONFIG,
      language: 'es_CO',
      context: { businessName: 'Cuenta' },
    })
    expect(result).toEqual({ ok: false, reason: 'no_context' })
    expect(generateReply).not.toHaveBeenCalled()
  })

  it('returns generation_failed on invalid output or throw', async () => {
    generateReply.mockResolvedValueOnce({ text: 'not json', usage: null })
    expect(
      await generateTemplateSuggestions({
        config: CONFIG,
        language: 'es_CO',
        context: { businessName: 'Cuenta', vertical: 'gym' },
      }),
    ).toEqual({ ok: false, reason: 'generation_failed' })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    generateReply.mockRejectedValueOnce(new Error('provider down'))
    expect(
      await generateTemplateSuggestions({
        config: CONFIG,
        language: 'es_CO',
        context: { businessName: 'Cuenta', vertical: 'gym' },
      }),
    ).toEqual({ ok: false, reason: 'generation_failed' })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
