import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
}))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))

import {
  ORDER_CONTEXT_VERSION,
  ORDER_SUMMARY_MAX_CHARS,
  extractOrderContextWithAi,
  extractExplicitDates,
  extractRelativeDates,
  formatTranscriptForPrompt,
  parseAmountCandidates,
  parseOrderContext,
  quoteSupportsDate,
  sanitizeOrderSummary,
  type RawConversationMessage,
} from './conversation-context'

const now = new Date('2026-12-18T18:00:00.000Z')

function msg(
  id: string,
  sender_type: string,
  content_text: string,
  created_at: string,
): RawConversationMessage {
  return { id, sender_type, content_text, created_at }
}

const CONVERSATION: RawConversationMessage[] = [
  msg('m1', 'customer', 'Hola, quiero 3 tortas de queso', '2026-12-18T15:00:00.000Z'),
  msg(
    'm2',
    'agent',
    'Claro, son 3 tortas por $412.000. Entrega el 20 de diciembre',
    '2026-12-18T15:05:00.000Z',
  ),
]

beforeEach(() => {
  h.generateReply.mockReset()
})

describe('parseAmountCandidates', () => {
  it('parses COP and US grouping/decimal formats', () => {
    expect(parseAmountCandidates('Total $412.000')).toEqual([412000])
    expect(parseAmountCandidates('1.234.567,89 COP')).toEqual([1234567.89])
    expect(parseAmountCandidates('USD 1,234.56')).toEqual([1234.56])
    expect(parseAmountCandidates('son 50.000,50')).toEqual([50000.5])
    expect(parseAmountCandidates('$2')).toEqual([2])
  })

  it('ignores dates, times and bare quantities without a currency marker', () => {
    expect(parseAmountCandidates('2 productos por confirmar')).toEqual([])
    expect(parseAmountCandidates('entrega 2026-12-20 a las 10:30')).toEqual([])
    expect(parseAmountCandidates('3 tortas por $412.000')).toEqual([412000])
  })
})

describe('date evidence helpers', () => {
  it('extracts explicit ISO, d/m/y and Spanish month dates', () => {
    expect(extractExplicitDates('entrega 2026-12-20', '2026-12-18')).toEqual([
      '2026-12-20',
    ])
    expect(extractExplicitDates('entrega 20/12/2026', '2026-12-18')).toEqual([
      '2026-12-20',
    ])
    expect(extractExplicitDates('entrega el 20 de diciembre', '2026-12-18')).toEqual([
      '2026-12-20',
    ])
    // No year: rolls over to next year when the date already passed.
    expect(extractExplicitDates('entrega el 5 de enero', '2026-12-18')).toEqual([
      '2027-01-05',
    ])
    expect(extractExplicitDates('sin fecha', '2026-12-18')).toEqual([])
  })

  it('resolves relative dates from the evidence message day', () => {
    expect(extractRelativeDates('entrega mañana', '2026-12-18')).toEqual([
      '2026-12-19',
    ])
    expect(extractRelativeDates('pasado mañana', '2026-12-18')).toEqual([
      '2026-12-20',
    ])
    expect(extractRelativeDates('en 3 días', '2026-12-18')).toEqual([
      '2026-12-21',
    ])
    expect(extractRelativeDates('el viernes', '2026-12-18')).toEqual([
      '2026-12-18',
    ])
    expect(extractRelativeDates('el viernes', '2026-12-19')).toEqual([
      '2026-12-25',
    ])
    // "por la mañana" is morning, not tomorrow.
    expect(extractRelativeDates('te llamo por la mañana', '2026-12-18')).toEqual(
      [],
    )
  })

  it('requires explicit dates to take precedence over relative words', () => {
    expect(
      quoteSupportsDate('entrega el 25 de diciembre', '2026-12-18T15:00:00Z', '2026-12-25'),
    ).toBe(true)
    expect(
      quoteSupportsDate('entrega el 25 de diciembre', '2026-12-18T15:00:00Z', '2026-12-19'),
    ).toBe(false)
    expect(quoteSupportsDate('sin fecha', '2026-12-18T15:00:00Z', '2026-12-18')).toBe(
      false,
    )
  })
})

describe('parseOrderContext — grounding guardrails', () => {
  it('keeps only fields backed by exact quotes and records evidence message ids', () => {
    const context = parseOrderContext(
      {
        resumen_cita: '3 tortas de queso',
        valor_total: 412000,
        valor_cita: '$412.000',
        fecha_entrega: '2026-12-20',
        fecha_cita: '20 de diciembre',
      },
      { messages: CONVERSATION, now, currency: 'COP' },
    )
    expect(context).toEqual({
      version: ORDER_CONTEXT_VERSION,
      summary: '3 tortas de queso',
      amountMinor: 41_200_000,
      expectedOrderDate: '2026-12-20',
      evidence: {
        summaryMessageIds: ['m1'],
        amountMessageIds: ['m2'],
        dateMessageIds: ['m2'],
      },
    })
  })

  it('drops ungrounded or invented fields', () => {
    const context = parseOrderContext(
      {
        resumen_cita: 'pastel de chocolate',
        valor_total: 500000,
        valor_cita: '$412.000',
        fecha_entrega: '2026-12-21',
        fecha_cita: '20 de diciembre',
      },
      { messages: CONVERSATION, now, currency: 'COP' },
    )
    expect(context).toBeNull()
  })

  it('keeps a grounded summary even when amount and date are rejected', () => {
    const context = parseOrderContext(
      {
        resumen_cita: '3 tortas de queso',
        valor_total: 412000,
        valor_cita: 'USD 412.000',
        fecha_entrega: '2026-12-21',
        fecha_cita: '20 de diciembre',
      },
      { messages: CONVERSATION, now, currency: 'COP' },
    )
    expect(context).toMatchObject({
      summary: '3 tortas de queso',
      amountMinor: null,
      expectedOrderDate: null,
    })
  })

  it('does not ground a price from a bare quantity or an unrelated quote', () => {
    const context = parseOrderContext(
      {
        valor_total: 3,
        valor_cita: '3 tortas de queso',
      },
      { messages: CONVERSATION, now, currency: 'COP' },
    )
    expect(context).toBeNull()
  })

  it('supports a verified exact total across the whole message', () => {
    const context = parseOrderContext(
      {
        valor_total: 412000,
        valor_cita: '3 tortas por $412.000',
      },
      { messages: CONVERSATION, now, currency: 'COP' },
    )
    expect(context?.amountMinor).toBe(41_200_000)
  })

  it('rejects dates before the evidence message or more than 366 days out', () => {
    const before = parseOrderContext(
      {
        fecha_entrega: '2026-12-15',
        fecha_cita: '15 de diciembre',
      },
      {
        messages: [
          msg(
            'm3',
            'agent',
            'Entrega el 15 de diciembre',
            '2026-12-18T15:00:00Z',
          ),
        ],
        now,
      },
    )
    expect(before).toBeNull()

    const tooFar = parseOrderContext(
      {
        fecha_entrega: '2028-01-15',
        fecha_cita: '15 de enero de 2028',
      },
      {
        messages: [
          msg(
            'm4',
            'agent',
            'Entrega el 15 de enero de 2028',
            '2026-12-18T15:00:00Z',
          ),
        ],
        now,
      },
    )
    expect(tooFar).toBeNull()
  })

  it('accepts grounded relative dates', () => {
    const context = parseOrderContext(
      {
        fecha_entrega: '2026-12-19',
        fecha_cita: 'mañana',
      },
      {
        messages: [
          msg('m5', 'agent', 'Te lo entregamos mañana', '2026-12-18T15:00:00Z'),
        ],
        now,
      },
    )
    expect(context?.expectedOrderDate).toBe('2026-12-19')
  })

  it('sanitizes control characters and caps the summary', () => {
    const longText = `Pedido ${'x'.repeat(400)}\ncon control`
    const messages = [
      msg('m6', 'customer', longText, '2026-12-18T15:00:00Z'),
    ]
    const context = parseOrderContext(
      { resumen_cita: longText },
      { messages, now },
    )
    expect(context?.summary?.length).toBeLessThanOrEqual(ORDER_SUMMARY_MAX_CHARS)
    expect(context?.summary).not.toMatch(/[\n\r\t]/)
  })

  it('sanitizeOrderSummary strips controls and collapses whitespace', () => {
    expect(sanitizeOrderSummary('  hola\t\ndesde  COP  ', 20)).toBe('hola desde COP')
  })
})

describe('formatTranscriptForPrompt', () => {
  it('includes message ids, timestamps, roles and bounds long messages', () => {
    const transcript = formatTranscriptForPrompt([
      msg('m1', 'customer', 'hola', '2026-12-18T15:00:00.000Z'),
      msg('m2', 'agent', 'x'.repeat(2000), '2026-12-18T15:05:00.000Z'),
    ])
    expect(transcript).toContain('[m1] 2026-12-18T15:00:00.000Z Cliente: hola')
    expect(transcript).toContain('[m2] 2026-12-18T15:05:00.000Z Agente: x')
    expect(transcript.length).toBeLessThan(1600)
  })
})

describe('extractOrderContextWithAi', () => {
  function fakeDb(messages: Record<string, unknown>[]): SupabaseClient {
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            in: () => ({
              in: () => ({
                order: () => ({
                  limit: () => Promise.resolve({ data: messages, error: null }),
                }),
              }),
            }),
          }),
        }),
      }),
    }
    return db as unknown as SupabaseClient
  }

  const config: AiConfig = {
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
  }

  it('parses a fenced JSON response and validates it against raw messages', async () => {
    const raw = [...CONVERSATION].reverse().map((m) => ({
      ...m,
      content_type: 'text',
    }))
    h.generateReply.mockResolvedValue({
      text: '```json\n{"resumen_cita":"3 tortas de queso","valor_total":412000,"valor_cita":"$412.000","fecha_entrega":null,"fecha_cita":null}\n```',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      modelUsed: 'gpt-test',
    })
    const result = await extractOrderContextWithAi({
      db: fakeDb(raw),
      conversationId: 'conv-1',
      config,
      currency: 'COP',
      now,
    })
    expect(result.context).toMatchObject({
      summary: '3 tortas de queso',
      amountMinor: 41_200_000,
    })
    expect(h.generateReply).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: expect.stringContaining('JSON') }),
    )
  })

  it('returns null context without throwing when the model fails', async () => {
    const raw = [...CONVERSATION].reverse().map((m) => ({
      ...m,
      content_type: 'text',
    }))
    h.generateReply.mockRejectedValue(new Error('provider down'))
    const result = await extractOrderContextWithAi({
      db: fakeDb(raw),
      conversationId: 'conv-1',
      config,
      now,
    })
    expect(result).toEqual({ context: null, usage: null })
  })
})
