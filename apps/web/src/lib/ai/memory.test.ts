import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  loadPlatformAiConfig: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
}))

vi.mock('./platform', () => ({
  loadPlatformAiConfig: h.loadPlatformAiConfig,
}))
vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))

import {
  DATA_CLOSE_DELIMITER,
  DATA_OPEN_DELIMITER,
  extractContactFacts,
  factHash,
  normalizeFact,
  parseExtractionJson,
  summarizeConversation,
  updateConversationMemory,
} from './memory'

type Row = Record<string, unknown>
type Filter = [string, unknown]

interface FakeTables {
  conversations: Row[]
  messages: Row[]
  ai_contact_memory: Row[]
}

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every(([col, val]) => {
    if (val && typeof val === 'object' && 'in' in val) {
      const list = (val as { in: unknown[] }).in
      return list.includes(row[col])
    }
    return row[col] === val
  })
}

function createMemoryDb(seed: Partial<FakeTables> = {}) {
  const tables: FakeTables = {
    conversations: seed.conversations ?? [],
    messages: seed.messages ?? [],
    ai_contact_memory: seed.ai_contact_memory ?? [],
  }
  const updates: { table: string; payload: Row; filters: Filter[] }[] = []
  const upserts: { table: string; rows: Row[]; opts: unknown }[] = []
  const errors: { table?: string; message?: string } = {}

  function from(table: keyof FakeTables) {
    let op: 'select' | 'update' = 'select'
    let payload: Row = {}
    const filters: Filter[] = []
    let orderSpec: { col: string; ascending: boolean } | null = null
    let limitSpec: number | null = null

    const selectRows = (): Row[] => {
      let rows = tables[table].filter((r) => matches(r, filters))
      if (orderSpec) {
        const { col, ascending } = orderSpec
        rows = [...rows].sort((a, b) => {
          const av = a[col]
          const bv = b[col]
          if (av === bv) return 0
          if (av === null || av === undefined) return 1
          if (bv === null || bv === undefined) return -1
          const cmp = String(av) < String(bv) ? -1 : 1
          return ascending ? cmp : -cmp
        })
      }
      if (limitSpec !== null) rows = rows.slice(0, limitSpec)
      return rows
    }

    const execute = () => {
      if (errors.table === table) {
        return { data: null, error: { message: errors.message ?? 'db error' } }
      }
      if (op === 'update') {
        updates.push({ table, payload, filters })
        for (const r of tables[table].filter((row) => matches(row, filters))) {
          Object.assign(r, payload)
        }
        return { data: null, error: null }
      }
      return { data: selectRows(), error: null }
    }

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push([col, val])
        return builder
      },
      in: (col: string, vals: unknown[]) => {
        filters.push([col, { in: vals }])
        return builder
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderSpec = { col, ascending: opts?.ascending !== false }
        return builder
      },
      limit: (n: number) => {
        limitSpec = n
        return builder
      },
      update: (p: Row) => {
        op = 'update'
        payload = p
        return builder
      },
      maybeSingle: () => {
        const res = execute()
        return Promise.resolve({
          data: Array.isArray(res.data) ? (res.data[0] ?? null) : null,
          error: res.error,
        })
      },
      upsert: (rows: Row | Row[], opts?: unknown) => {
        const list = Array.isArray(rows) ? rows : [rows]
        upserts.push({ table, rows: list, opts })
        if (errors.table === table) {
          return Promise.resolve({
            data: null,
            error: { message: errors.message ?? 'db error' },
          })
        }
        for (const row of list) {
          const existing = tables[table].find(
            (r) =>
              r.account_id === row.account_id &&
              r.contact_id === row.contact_id &&
              r.fact_hash === row.fact_hash,
          )
          if (existing) Object.assign(existing, row)
          else tables[table].push({ id: `mem-${tables[table].length + 1}`, ...row })
        }
        return Promise.resolve({ data: list, error: null })
      },
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve().then(() => resolve(execute())),
    }
    return builder
  }

  return {
    db: { from } as unknown as SupabaseClient,
    tables,
    updates,
    upserts,
    errors,
  }
}

const CONFIG: AiConfig = {
  provider: 'openai_compatible',
  model: 'cheap-model',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: false,
  autoReplyMaxPerConversation: 3,
  handoffAgentId: null,
  embeddingsApiKey: null,
  source: 'platform',
  embeddings: null,
}

function msg(
  id: string,
  sender: string,
  text: string,
  createdAt?: string,
  conversationId = 'conv-1',
) {
  return {
    id,
    conversation_id: conversationId,
    sender_type: sender,
    content_type: 'text',
    content_text: text,
    created_at: createdAt ?? `2026-12-15T10:00:00.000Z`,
  }
}

beforeEach(() => {
  h.loadPlatformAiConfig.mockReset()
  h.loadPlatformAiConfig.mockReturnValue(null)
  h.loadAiConfig.mockReset()
  h.loadAiConfig.mockResolvedValue(CONFIG)
  h.generateReply.mockReset()
  h.generateReply.mockResolvedValue({
    text: 'Resumen actualizado.',
    handoff: false,
    usage: null,
    modelUsed: 'cheap-model',
  })
})

describe('normalizeFact / factHash', () => {
  it('normaliza case, tildes, espacios y puntuación final', () => {
    expect(normalizeFact('  Vive   en MEDELLÍN.  ')).toBe('vive en medellin')
    expect(normalizeFact('Vive en medellin')).toBe('vive en medellin')
  })

  it('genera el mismo hash para variantes normalizadas', () => {
    expect(factHash('Prefiere pagar por Nequi!')).toBe(
      factHash('  prefiere pagar   por nequi'),
    )
    expect(factHash('Prefiere pagar por Nequi')).not.toBe(
      factHash('Prefiere pagar por Daviplata'),
    )
  })
})

describe('parseExtractionJson', () => {
  it('parsea JSON con fences, filtra confidence < 0.7 y dedupea normalizado', () => {
    const raw =
      '```json\n' +
      JSON.stringify({
        facts: [
          { fact: 'Prefiere Nequi', confidence: 0.9 },
          { fact: '  prefiere   nequi. ', confidence: 0.8 },
          { fact: 'Dato dudoso', confidence: 0.5 },
          { fact: 'Vive en Bogotá', confidence: 0.7 },
          { fact: '', confidence: 0.9 },
        ],
      }) +
      '\n```'
    const facts = parseExtractionJson(raw)
    expect(facts).toHaveLength(2)
    expect(facts.map((f) => f.fact)).toEqual(['Prefiere Nequi', 'Vive en Bogotá'])
    expect(facts[0].confidence).toBe(0.9)
    expect(facts[0].factHash).toBe(factHash('Prefiere Nequi'))
  })

  it('capa a 5 hechos y devuelve [] ante JSON inválido', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      fact: `Hecho ${i}`,
      confidence: 0.9,
    }))
    expect(parseExtractionJson(JSON.stringify({ facts: many }))).toHaveLength(5)
    expect(parseExtractionJson('no es json')).toEqual([])
    expect(parseExtractionJson('')).toEqual([])
  })
})

describe('summarizeConversation', () => {
  it('resume los mensajes nuevos con maxOutputTokens 300, delimitadores anti-injection y avanza el watermark', async () => {
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: [
        msg('m1', 'customer', 'Hola, quiero precios', '2026-12-15T10:00:00Z'),
        msg('m2', 'bot', 'Claro, te ayudo', '2026-12-15T10:01:00Z'),
      ],
    })
    const result = await summarizeConversation(
      fake.db,
      'acct-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(result.updated).toBe(true)
    expect(result.lastMessageId).toBe('m2')

    const genArgs = h.generateReply.mock.calls[0][0]
    expect(genArgs.maxOutputTokens).toBe(300)
    expect(genArgs.systemPrompt).toContain('DATOS NO CONFIABLES')
    const content = String(genArgs.messages[0].content)
    expect(content).toContain(DATA_OPEN_DELIMITER)
    expect(content).toContain(DATA_CLOSE_DELIMITER)
    expect(content).toContain('Cliente: Hola, quiero precios')
    expect(content).toContain('Negocio: Claro, te ayudo')

    expect(fake.updates).toHaveLength(1)
    expect(fake.updates[0].payload).toMatchObject({
      ai_summary: 'Resumen actualizado.',
      ai_summary_message_id: 'm2',
    })
    expect(typeof fake.updates[0].payload.ai_summary_at).toBe('string')
    expect(fake.updates[0].filters).toEqual([
      ['id', 'conv-1'],
      ['account_id', 'acct-1'],
    ])
  })

  it('incluye el resumen previo y solo los mensajes posteriores al watermark', async () => {
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: 'Resumen anterior.',
          ai_summary_message_id: 'm1',
        },
      ],
      messages: [
        msg('m1', 'customer', 'viejo', '2026-12-15T10:00:00Z'),
        msg('m2', 'customer', 'nuevo', '2026-12-15T10:05:00Z'),
      ],
    })
    const result = await summarizeConversation(
      fake.db,
      'acct-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(result.updated).toBe(true)
    expect(result.lastMessageId).toBe('m2')
    const content = String(h.generateReply.mock.calls[0][0].messages[0].content)
    expect(content).toContain('Resumen anterior.')
    expect(content).toContain('nuevo')
    expect(content).not.toContain('viejo')
  })

  it('no llama al LLM ni actualiza si no hay mensajes nuevos', async () => {
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: 'Resumen',
          ai_summary_message_id: 'm1',
        },
      ],
      messages: [msg('m1', 'customer', 'hola')],
    })
    const result = await summarizeConversation(
      fake.db,
      'acct-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(result.updated).toBe(false)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(fake.updates).toHaveLength(0)
  })

  it('si el proveedor falla devuelve updated=false, no lanza y NO avanza el watermark', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply.mockRejectedValue(new Error('provider down'))
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: [msg('m1', 'customer', 'hola')],
    })
    const result = await summarizeConversation(
      fake.db,
      'acct-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(result.updated).toBe(false)
    expect(fake.updates).toHaveLength(0)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('prefiere la config de plataforma sobre la config de la cuenta', async () => {
    const platformConfig = { ...CONFIG, model: 'platform-cheap' }
    h.loadPlatformAiConfig.mockReturnValue(platformConfig)
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: [msg('m1', 'customer', 'hola')],
    })
    await summarizeConversation(fake.db, 'acct-1', 'conv-1')
    expect(h.loadAiConfig).not.toHaveBeenCalled()
    expect(h.generateReply.mock.calls[0][0].config.model).toBe('platform-cheap')
  })
})

describe('extractContactFacts', () => {
  it('extrae hechos >=0.7 y hace upsert con dedupe por (account_id, contact_id, fact_hash)', async () => {
    h.generateReply.mockResolvedValue({
      text: JSON.stringify({
        facts: [
          { fact: 'Vive en Medellín', confidence: 0.9 },
          { fact: 'Dato débil', confidence: 0.3 },
        ],
      }),
      handoff: false,
      usage: null,
      modelUsed: 'cheap-model',
    })
    const fake = createMemoryDb({
      messages: [
        msg('m1', 'customer', 'vivo en Medellín', '2026-12-15T10:00:00Z'),
      ],
    })
    const facts = await extractContactFacts(
      fake.db,
      'acct-1',
      'contact-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(facts).toHaveLength(1)
    expect(facts[0].fact).toBe('Vive en Medellín')
    expect(fake.upserts).toHaveLength(1)
    expect(fake.upserts[0].opts).toEqual({
      onConflict: 'account_id,contact_id,fact_hash',
    })
    expect(fake.upserts[0].rows[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      fact: 'Vive en Medellín',
      fact_hash: factHash('Vive en Medellín'),
      source: 'conversation',
      confidence: 0.9,
      conversation_id: 'conv-1',
    })
    expect(fake.tables.ai_contact_memory).toHaveLength(1)
  })

  it('dedupe: extraer el mismo hecho dos veces no duplica la fila', async () => {
    h.generateReply.mockResolvedValue({
      text: JSON.stringify({
        facts: [{ fact: 'Prefiere Nequi', confidence: 0.9 }],
      }),
      handoff: false,
      usage: null,
      modelUsed: 'cheap-model',
    })
    const fake = createMemoryDb({
      messages: [msg('m1', 'customer', 'pago por nequi')],
    })
    await extractContactFacts(fake.db, 'acct-1', 'contact-1', 'conv-1', {
      config: CONFIG,
    })
    await extractContactFacts(fake.db, 'acct-1', 'contact-1', 'conv-1', {
      config: CONFIG,
    })
    expect(fake.tables.ai_contact_memory).toHaveLength(1)
  })

  it('si falla el upsert devuelve [] sin lanzar', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.generateReply.mockResolvedValue({
      text: JSON.stringify({
        facts: [{ fact: 'Prefiere Nequi', confidence: 0.9 }],
      }),
      handoff: false,
      usage: null,
      modelUsed: 'cheap-model',
    })
    const fake = createMemoryDb({
      messages: [msg('m1', 'customer', 'pago por nequi')],
    })
    fake.errors.table = 'ai_contact_memory'
    const facts = await extractContactFacts(
      fake.db,
      'acct-1',
      'contact-1',
      'conv-1',
      { config: CONFIG },
    )
    expect(facts).toEqual([])
    warn.mockRestore()
  })
})

describe('updateConversationMemory', () => {
  function twentyMessages() {
    return Array.from({ length: 20 }, (_, i) =>
      msg(
        `m${i + 1}`,
        i % 2 === 0 ? 'customer' : 'bot',
        `mensaje ${i + 1}`,
        `2026-12-15T10:${String(i).padStart(2, '0')}:00Z`,
      ),
    )
  }

  it('no corre si hay menos de AI_SUMMARY_EVERY_MESSAGES mensajes nuevos', async () => {
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: twentyMessages().slice(0, 19),
    })
    const result = await updateConversationMemory({
      db: fake.db,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      config: CONFIG,
    })
    expect(result).toEqual({ summarized: false, factsStored: 0 })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(fake.updates).toHaveLength(0)
    expect(fake.upserts).toHaveLength(0)
  })

  it('con 20 mensajes nuevos resume y luego extrae hechos (mismo slot)', async () => {
    h.generateReply
      .mockResolvedValueOnce({
        text: 'Resumen de los 20 mensajes.',
        handoff: false,
        usage: null,
        modelUsed: 'cheap-model',
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          facts: [{ fact: 'Cliente frecuente', confidence: 0.85 }],
        }),
        handoff: false,
        usage: null,
        modelUsed: 'cheap-model',
      })
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: twentyMessages(),
    })
    const result = await updateConversationMemory({
      db: fake.db,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      config: CONFIG,
    })
    expect(result).toEqual({ summarized: true, factsStored: 1 })
    expect(h.generateReply).toHaveBeenCalledTimes(2)
    expect(fake.updates[0].payload).toMatchObject({
      ai_summary: 'Resumen de los 20 mensajes.',
      ai_summary_message_id: 'm20',
    })
    expect(fake.upserts).toHaveLength(1)
    expect(fake.tables.ai_contact_memory[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      fact: 'Cliente frecuente',
    })
  })

  it('respeta AI_SUMMARY_EVERY_MESSAGES (env override)', async () => {
    vi.stubEnv('AI_SUMMARY_EVERY_MESSAGES', '3')
    h.generateReply.mockResolvedValue({
      text: JSON.stringify({ facts: [] }),
      handoff: false,
      usage: null,
      modelUsed: 'cheap-model',
    })
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: twentyMessages().slice(0, 3),
    })
    const result = await updateConversationMemory({
      db: fake.db,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      config: CONFIG,
    })
    expect(result.summarized).toBe(true)
    expect(h.generateReply).toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it('saltea si queda poco presupuesto del after()', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const fake = createMemoryDb({
      conversations: [
        {
          id: 'conv-1',
          account_id: 'acct-1',
          ai_summary: null,
          ai_summary_message_id: null,
        },
      ],
      messages: twentyMessages(),
    })
    const result = await updateConversationMemory({
      db: fake.db,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      startedAt: Date.now() - 59_000,
      config: CONFIG,
    })
    expect(result).toEqual({ summarized: false, factsStored: 0 })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalled()
    info.mockRestore()
  })

  it('un error inesperado nunca lanza', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken = {
      from: () => {
        throw new Error('db down')
      },
    } as unknown as SupabaseClient
    const result = await updateConversationMemory({
      db: broken,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      config: CONFIG,
    })
    expect(result).toEqual({ summarized: false, factsStored: 0 })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})