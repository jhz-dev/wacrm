import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFakeDb,
  type FakeTables,
} from '@/lib/flows/fake-db.test-helper'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
}))

vi.mock('./generate', () => ({ generateReply: h.generateReply }))

import { buildAgentContext } from './context'
import { extractContactFacts } from './memory'

type Row = Record<string, unknown>

interface QueryRecord {
  table: string
  op: 'select' | 'insert' | 'update' | 'delete' | 'upsert'
  filters: [string, unknown][]
  values?: unknown
}

function createRecordingDb(tables: FakeTables, log: QueryRecord[]) {
  const inner = createFakeDb(tables)
  return {
    from: (table: string) => {
      const rec: QueryRecord = { table, op: 'select', filters: [] }
      log.push(rec)
      const base = inner.from(table) as Record<string, unknown>
      const wrap: Record<string, unknown> = {}
      const passthrough = (name: string) => {
        const fn = base[name]
        if (typeof fn !== 'function') return undefined
        return (...args: unknown[]) => {
          ;(fn as (...a: unknown[]) => unknown)(...args)
          return wrap
        }
      }
      for (const m of ['select', 'is', 'filter', 'order', 'limit', 'range']) {
        if (typeof base[m] === 'function') wrap[m] = passthrough(m)
      }
      wrap.eq = (col: string, val: unknown) => {
        rec.filters.push([col, val])
        ;(base.eq as (c: string, v: unknown) => unknown)(col, val)
        return wrap
      }
      wrap.in = (col: string, vals: unknown[]) => {
        rec.filters.push([col, vals])
        ;(base.in as (c: string, v: unknown[]) => unknown)(col, vals)
        return wrap
      }
      wrap.insert = (values: Row | Row[]) => {
        rec.op = 'insert'
        rec.values = values
        ;(base.insert as (v: Row | Row[]) => unknown)(values)
        return wrap
      }
      wrap.update = (values: Row) => {
        rec.op = 'update'
        rec.values = values
        ;(base.update as (v: Row) => unknown)(values)
        return wrap
      }
      wrap.delete = () => {
        rec.op = 'delete'
        ;(base.delete as () => unknown)()
        return wrap
      }
      wrap.upsert = (values: Row | Row[], opts?: { onConflict?: string }) => {
        rec.op = 'upsert'
        rec.values = values
        const list = Array.isArray(values) ? values : [values]
        tables[table] ??= []
        for (const row of list) {
          const existing = tables[table].find(
            (r) =>
              r.account_id === row.account_id &&
              r.contact_id === row.contact_id &&
              r.fact_hash === row.fact_hash,
          )
          if (existing) Object.assign(existing, structuredClone(row))
          else
            tables[table].push({
              id: `mem-new-${tables[table].length + 1}`,
              ...structuredClone(row),
            })
        }
        void opts
        return Promise.resolve({ data: null, error: null })
      }
      wrap.maybeSingle = async () =>
        (base.maybeSingle as () => Promise<unknown>)()
      wrap.then = (resolve: (r: unknown) => unknown) =>
        (base.then as (fn: (r: unknown) => unknown) => unknown)(resolve)
      return wrap
    },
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

const SESSIONS = {
  A: { accountId: 'acc-A', contactId: 'c-A', conversationId: 'conv-A' },
  B: { accountId: 'acc-B', contactId: 'c-B', conversationId: 'conv-B' },
} as const
type SessionKey = keyof typeof SESSIONS
const OTHER: Record<SessionKey, SessionKey> = { A: 'B', B: 'A' }

let tables: FakeTables
let log: QueryRecord[]

function seed() {
  tables = {
    conversations: (['A', 'B'] as SessionKey[]).map((s) => ({
      id: `conv-${s}`,
      account_id: `acc-${s}`,
      contact_id: `c-${s}`,
      ai_summary: `Resumen canary ${s}`,
      ai_summary_message_id: null,
    })),
    messages: (['A', 'B'] as SessionKey[]).flatMap((s) => [
      {
        id: `m-${s}-1`,
        conversation_id: `conv-${s}`,
        sender_type: 'customer',
        content_type: 'text',
        content_text: `Hola de ${s}`,
        created_at: '2026-12-15T10:00:00Z',
      },
    ]),
    ai_contact_memory: [
      {
        id: 'mem-A',
        account_id: 'acc-A',
        contact_id: 'c-A',
        fact: 'FACT_A_CANARY',
        fact_hash: 'hash-a',
        source: 'conversation',
        confidence: 0.9,
        updated_at: '2026-12-15T10:00:00Z',
      },
      {
        id: 'mem-B',
        account_id: 'acc-B',
        contact_id: 'c-B',
        fact: 'FACT_B_CANARY',
        fact_hash: 'hash-b',
        source: 'conversation',
        confidence: 0.9,
        updated_at: '2026-12-15T10:00:00Z',
      },
      // Cross rows: other account claiming my contact_id. A query that
      // forgot `.eq('account_id', ...)` would leak these.
      {
        id: 'mem-B-cross',
        account_id: 'acc-B',
        contact_id: 'c-A',
        fact: 'FACT_B_CROSS_CANARY',
        fact_hash: 'hash-b-cross',
        source: 'conversation',
        confidence: 0.9,
        updated_at: '2026-12-15T10:01:00Z',
      },
      {
        id: 'mem-A-cross',
        account_id: 'acc-A',
        contact_id: 'c-B',
        fact: 'FACT_A_CROSS_CANARY',
        fact_hash: 'hash-a-cross',
        source: 'conversation',
        confidence: 0.9,
        updated_at: '2026-12-15T10:01:00Z',
      },
    ],
  }
  log = []
}

function otherRows(o: SessionKey): Row[] {
  return structuredClone(
    (tables.ai_contact_memory ?? []).filter((r) => r.account_id === `acc-${o}`),
  )
}

function queryRecord(session: SessionKey, table: string, logTable: QueryRecord[]) {
  const s = SESSIONS[session]
  const records = logTable.filter((r) => r.table === table)
  for (const rec of records) {
    if (rec.op === 'upsert' || rec.op === 'insert') {
      const list = (
        Array.isArray(rec.values) ? rec.values : [rec.values]
      ) as Row[]
      for (const row of list) {
        expect(row.account_id, `${table} ${rec.op} sin cuenta propia`).toBe(
          s.accountId,
        )
      }
    } else {
      expect(
        rec.filters.some(
          ([col, val]) => col === 'account_id' && val === s.accountId,
        ),
        `${table} ${rec.op} sin filtro account_id=${s.accountId}: ${JSON.stringify(rec.filters)}`,
      ).toBe(true)
    }
  }
  return records
}

beforeEach(() => {
  seed()
  h.generateReply.mockReset()
  h.generateReply.mockResolvedValue({
    text: JSON.stringify({
      facts: [{ fact: 'Nuevo hecho de la sesión', confidence: 0.9 }],
    }),
    handoff: false,
    usage: null,
    modelUsed: 'cheap-model',
  })
})

describe.each(['A', 'B'] as SessionKey[])(
  'propiedad cross-tenant — ai_contact_memory, sesión %s',
  (s) => {
    const other = OTHER[s]
    const me = SESSIONS[s]

    it('buildAgentContext solo lee resumen y hechos de la cuenta propia', async () => {
      const db = createRecordingDb(tables, log)
      const otherBefore = otherRows(other)

      const ctx = await buildAgentContext(
        db as unknown as Parameters<typeof buildAgentContext>[0],
        me.accountId,
        me.conversationId,
        me.contactId,
      )

      expect(ctx.summary).toBe(`Resumen canary ${s}`)
      expect(ctx.contactFacts).toEqual([`FACT_${s}_CANARY`])
      const wire = JSON.stringify(ctx)
      expect(wire).not.toContain(`FACT_${other}_CANARY`)
      expect(wire).not.toContain(`FACT_${other}_CROSS_CANARY`)
      expect(wire).not.toContain(`acc-${other}`)

      expect(
        queryRecord(s, 'ai_contact_memory', log).length,
      ).toBeGreaterThan(0)
      queryRecord(s, 'conversations', log)
      expect(otherRows(other)).toEqual(otherBefore)
    })

    it('extractContactFacts solo escribe filas de la cuenta/contacto propio', async () => {
      const db = createRecordingDb(tables, log)
      const otherBefore = otherRows(other)

      const facts = await extractContactFacts(
        db as unknown as Parameters<typeof extractContactFacts>[0],
        me.accountId,
        me.contactId,
        me.conversationId,
        { config: CONFIG },
      )
      expect(facts).toHaveLength(1)

      const writes = queryRecord(s, 'ai_contact_memory', log).filter(
        (r) => r.op === 'upsert' || r.op === 'insert',
      )
      expect(writes).toHaveLength(1)
      const rows = (
        Array.isArray(writes[0].values) ? writes[0].values : [writes[0].values]
      ) as Row[]
      expect(rows[0]).toMatchObject({
        account_id: me.accountId,
        contact_id: me.contactId,
        fact: 'Nuevo hecho de la sesión',
      })
      // La fila ajena no se tocó y la propia quedó aislada.
      expect(otherRows(other)).toEqual(otherBefore)
      const saved = (tables.ai_contact_memory ?? []).find(
        (r) => r.account_id === me.accountId && r.fact === 'Nuevo hecho de la sesión',
      )
      expect(saved).toBeDefined()
      const leaked = (tables.ai_contact_memory ?? []).find(
        (r) => r.account_id === `acc-${other}` && r.fact === 'Nuevo hecho de la sesión',
      )
      expect(leaked).toBeUndefined()
    })
  },
)