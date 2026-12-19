/**
 * qualifyLead (T4.5 K1): calificación de leads con reglas
 * deterministas + asistencia de IA (JSON estricto, parse tolerante).
 *
 * Contrato bajo prueba:
 *  - fallback determinístico por keywords (precio/cupo/cita/urgencia)
 *    cuando la IA falla o devuelve JSON roto;
 *  - efecto createOrUpdateLeadDeal: deal único por contacto en el
 *    pipeline default (el más antiguo de la cuenta), value 0, y tags de
 *    temperatura (lead_caliente/lead_tibio/lead_frio) idempotentes;
 *  - best-effort: NUNCA lanza, ni con la DB entera cayéndose.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'

const h = vi.hoisted(() => ({
  generateReply: vi.fn(),
  logAiUsage: vi.fn(),
  incrementUsage: vi.fn(),
}))
vi.mock('./generate', () => ({ generateReply: h.generateReply }))
vi.mock('./usage', () => ({ logAiUsage: h.logAiUsage }))
vi.mock('@/lib/billing/usage', () => ({ incrementUsage: h.incrementUsage }))

import {
  LEAD_DEAL_TITLE,
  QUALIFY_EVERY_N_TURNS,
  QUALIFY_MIN_REMAINING_MS,
  AFTER_BUDGET_MS,
  createOrUpdateLeadDeal,
  ensureDefaultPipelineAndStages,
  ensureTemperatureTags,
  parseQualificationJson,
  qualifyLead,
  sanitizeLeadRazon,
  scoreFromKeywords,
  temperatureOf,
} from './qualification'

interface FakeState {
  accounts: Record<string, unknown> | null
  pipelines: Record<string, unknown>[]
  stages: Record<string, unknown>[]
  deals: Record<string, unknown>[]
  tags: Record<string, unknown>[]
  contactTags: Record<string, unknown>[]
  dealInserts: Record<string, unknown>[]
  dealUpdates: {
    id: unknown
    payload: Record<string, unknown>
    matched?: boolean
    eqFilters?: Record<string, unknown>[]
    isNullCols?: string[]
  }[]
  pipelineInserts: Record<string, unknown>[]
  stageInserts: Record<string, unknown>[]
  qualificationInserts: Record<string, unknown>[]
  qualifications: Record<string, unknown>[]
  tagInserts: Record<string, unknown>[]
  contactTagUpserts: Record<string, unknown>[]
  contactTagUpsertOpts: unknown[]
  contactTagDeletes: { contact_id: unknown; tag_id: unknown }[]
  messages: Record<string, unknown>[]
  conversationUpdates: { id: unknown; payload: Record<string, unknown> }[]
  /** COUNT de mensajes customer que devuelve countCustomerTurns. */
  customerMessageCount: number | null
  failAll: boolean
  /** true ⇒ el insert de deal devuelve 23505 (carrera perdida). */
  dealInsertConflict: boolean
  /** true (todas) o nombre específico ⇒ insert de tag devuelve 23505. */
  tagInsertConflict: boolean | string
}

function makeDb() {
  const state: FakeState = {
    accounts: { owner_user_id: 'user-1', default_currency: 'COP' },
    pipelines: [
      {
        id: 'pipe-1',
        user_id: 'user-1',
        account_id: 'acct-1',
        name: 'Ventas',
      },
    ],
    stages: [
      {
        id: 'stage-1',
        pipeline_id: 'pipe-1',
        name: 'Nuevo lead',
        position: 0,
      },
    ],
    deals: [],
    tags: [],
    contactTags: [],
    dealInserts: [],
    dealUpdates: [],
    pipelineInserts: [],
    stageInserts: [],
    qualificationInserts: [],
    qualifications: [],
    tagInserts: [],
    contactTagUpserts: [],
    contactTagUpsertOpts: [],
    contactTagDeletes: [],
    messages: [],
    conversationUpdates: [],
    customerMessageCount: null,
    failAll: false,
    dealInsertConflict: false,
    tagInsertConflict: false,
  }
  let seq = 0
  const fail = () => Promise.resolve({ data: null, error: { message: 'db down' } })
  const DUP = { code: '23505', message: 'duplicate key value violates unique constraint' }

  const db = {
    from: (table: string) => {
      if (state.failAll) {
        const broken: Record<string, unknown> = {}
        broken.select = () => broken
        broken.eq = () => broken
        broken.order = () => broken
        broken.limit = () => fail()
        broken.maybeSingle = () => fail()
        broken.single = () => fail()
        broken.insert = () => broken
        broken.update = () => broken
        broken.upsert = () => fail()
        broken.delete = () => broken
        broken.then = (resolve: (v: unknown) => unknown) =>
          resolve({ data: null, error: { message: 'db down' } })
        return broken
      }
      switch (table) {
        case 'accounts':
          return {
            select: () => ({
              eq: () => ({ maybeSingle: () => Promise.resolve({ data: state.accounts, error: null }) }),
            }),
          }
        case 'pipelines': {
          return {
            select: () => ({
              eq: (col: string, val: unknown) => {
                const rows =
                  col === 'account_id'
                    ? state.pipelines.filter((p) => p.account_id === val)
                    : state.pipelines
                return {
                  order: () => ({
                    limit: () => ({
                      maybeSingle: () =>
                        Promise.resolve({ data: rows[0] ?? null, error: null }),
                    }),
                  }),
                }
              },
            }),
            insert: (row: Record<string, unknown>) => {
              state.pipelineInserts.push(row)
              const dup =
                typeof row.seed_key === 'string' &&
                state.pipelines.some(
                  (p) =>
                    p.account_id === row.account_id && p.seed_key === row.seed_key,
                )
              if (dup) {
                return {
                  select: () => ({
                    maybeSingle: () => Promise.resolve({ data: null, error: DUP }),
                  }),
                }
              }
              const id = `pipe-${++seq}`
              state.pipelines.push({
                ...row,
                id,
                created_at: new Date(2026, 0, 1, 0, 0, seq).toISOString(),
              })
              return {
                select: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id }, error: null }),
                }),
              }
            },
          }
        }
        case 'pipeline_stages': {
          return {
            select: () => ({
              eq: (col: string, val: unknown) => ({
                order: () =>
                  Promise.resolve({
                    data: state.stages
                      .filter((s) =>
                        col === 'pipeline_id' ? s.pipeline_id === val : true,
                      )
                      .slice()
                      .sort(
                        (a, b) =>
                          Number(a.position ?? 0) - Number(b.position ?? 0),
                      ),
                    error: null,
                  }),
              }),
            }),
            insert: (payload: Record<string, unknown> | Record<string, unknown>[]) => {
              const rows = Array.isArray(payload) ? payload : [payload]
              for (const row of rows) state.stageInserts.push(row)
              const dup = rows.some(
                (row) =>
                  typeof row.seed_key === 'string' &&
                  state.stages.some(
                    (s) =>
                      s.pipeline_id === row.pipeline_id &&
                      s.seed_key === row.seed_key,
                  ),
              )
              if (dup) return Promise.resolve({ data: null, error: DUP })
              for (const row of rows) {
                state.stages.push({ ...row, id: `stage-${++seq}` })
              }
              return Promise.resolve({ data: null, error: null })
            },
          }
        }
        case 'messages': {
          let isCountHead = false
          const filters: { col: string; val: unknown }[] = []
          let inFilter: { col: string; values: unknown[] } | null = null
          let orderAsc: boolean | null = null
          let limitN: number | null = null
          const chain: Record<string, unknown> = {}
          chain.select = (
            _cols: unknown,
            opts?: { count?: string; head?: boolean },
          ) => {
            isCountHead = opts?.head === true
            return chain
          }
          chain.eq = (col: string, val: unknown) => {
            filters.push({ col, val })
            return chain
          }
          chain.in = (col: string, values: unknown[]) => {
            inFilter = { col, values }
            return chain
          }
          chain.order = (
            _col: string,
            opts?: { ascending?: boolean },
          ) => {
            orderAsc = opts?.ascending !== false
            return chain
          }
          chain.limit = (n: number) => {
            limitN = n
            return chain
          }
          chain.then = (resolve: (v: unknown) => unknown) => {
            if (isCountHead) {
              return resolve({
                data: null,
                count: state.customerMessageCount,
                error: null,
              })
            }
            const matched = state.messages.filter(
              (m) =>
                filters.every((f) => m[f.col] === f.val) &&
                (!inFilter ||
                  inFilter.values.includes(m[inFilter.col])),
            )
            matched.sort((a, b) => {
              const av = String(a.created_at ?? '')
              const bv = String(b.created_at ?? '')
              const cmp = av < bv ? -1 : av > bv ? 1 : 0
              return orderAsc === false ? -cmp : cmp
            })
            const rows = limitN !== null ? matched.slice(0, limitN) : matched
            return resolve({ data: rows, error: null })
          }
          return chain
        }
        case 'conversations':
          return {
            update: (payload: Record<string, unknown>) => {
              let id: unknown = null
              const chain: Record<string, unknown> = {}
              chain.eq = (col: string, val: unknown) => {
                if (col === 'id') id = val
                return chain
              }
              chain.then = (resolve: (v: unknown) => unknown) => {
                state.conversationUpdates.push({ id, payload })
                return resolve({ error: null })
              }
              return chain
            },
          }
        case 'deals': {
          // SELECT fiel: acumula filtros/orden y los evalúa contra las filas.
          const filters: Record<string, unknown> = {}
          let orderCol: string | null = null
          let orderAsc = true
          const selectChain: Record<string, unknown> = {}
          selectChain.select = () => selectChain
          selectChain.eq = (col: string, val: unknown) => {
            filters[col] = val
            return selectChain
          }
          selectChain.order = (col: string, opts?: { ascending?: boolean }) => {
            orderCol = col
            orderAsc = opts?.ascending !== false
            return selectChain
          }
          selectChain.limit = () => selectChain
          selectChain.maybeSingle = () => {
            let rows = state.deals.filter((d) =>
              Object.entries(filters).every(([k, v]) => d[k] === v),
            )
            if (orderCol) {
              const col = orderCol
              rows = rows.slice().sort((a, b) => {
                const av = String(a[col] ?? '')
                const bv = String(b[col] ?? '')
                return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av)
              })
            }
            return Promise.resolve({ data: rows[0] ?? null, error: null })
          }
          return {
            select: () => selectChain,
            insert: (row: Record<string, unknown>) => {
              state.dealInserts.push(row)
              // Modela uq_deals_lead_whatsapp (migración 082): unicidad
              // (account_id, contact_id, title) para el deal de lead. Si ya
              // existe uno, el insert choca con 23505 (sin duplicar).
              const dup =
                row.title === LEAD_DEAL_TITLE &&
                state.deals.some(
                  (d) =>
                    d.account_id === row.account_id &&
                    d.contact_id === row.contact_id &&
                    d.title === row.title,
                )
              if (dup) {
                return {
                  select: () => ({
                    maybeSingle: () => Promise.resolve({ data: null, error: DUP }),
                  }),
                }
              }
              const id = `deal-${++seq}`
              const stored = {
                ...row,
                id,
                created_at:
                  row.created_at ?? new Date(2026, 0, 1, 0, 0, seq).toISOString(),
              }
              if (state.dealInsertConflict) {
                // Single-caller: simula que un ganador concurrente aterriza.
                state.deals.push(stored)
                return {
                  select: () => ({
                    maybeSingle: () => Promise.resolve({ data: null, error: DUP }),
                  }),
                }
              }
              state.deals.push(stored)
              return {
                select: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id }, error: null }),
                }),
              }
            },
            update: (payload: Record<string, unknown>) => {
              const eqFilters: Record<string, unknown>[] = []
              const isNullCols: string[] = []
              const chain: Record<string, unknown> = {}
              chain.eq = (col: string, val: unknown) => {
                eqFilters.push({ [col]: val })
                return chain
              }
              chain.is = (col: string, val: unknown) => {
                if (val === null) isNullCols.push(col)
                return chain
              }
              chain.then = (resolve: (v: unknown) => unknown) => {
                const idEntry = eqFilters.find((f) => 'id' in f)
                const id = idEntry?.id
                const rows = state.deals.filter(
                  (d) =>
                    eqFilters.every((f) => {
                      const [k, v] = Object.entries(f)[0]
                      return d[k] === v
                    }) &&
                    isNullCols.every((col) => (d[col] ?? null) === null),
                )
                state.dealUpdates.push({
                  id,
                  payload,
                  matched: rows.length > 0,
                  eqFilters,
                  isNullCols,
                })
                for (const row of rows) Object.assign(row, payload)
                return resolve({ error: null })
              }
              return chain
            },
          }
        }
        case 'lead_qualifications': {
          return {
            insert: (
              payload: Record<string, unknown> | Record<string, unknown>[],
            ) => {
              const rows = Array.isArray(payload) ? payload : [payload]
              for (const row of rows) {
                state.qualificationInserts.push(row)
                state.qualifications.push({
                  ...row,
                  id: `qual-${++seq}`,
                  created_at: new Date(2026, 0, 1, 0, 0, seq).toISOString(),
                })
              }
              return Promise.resolve({ data: null, error: null })
            },
          }
        }
        case 'tags': {
          const conflict = (name: unknown) =>
            state.tagInsertConflict === true || state.tagInsertConflict === name
          return {
            // loadTemperatureTagIds / getCurrentTemperature:
            // .select('id, name').eq('account_id', X) → filas de la cuenta.
            select: () => ({
              eq: (col: string, val: unknown) => {
                const rows =
                  col === 'account_id'
                    ? state.tags.filter((t) => t.account_id === val)
                    : state.tags
                return Promise.resolve({ data: rows, error: null })
              },
            }),
            insert: (row: Record<string, unknown>) => {
              const id = `tag-${++seq}`
              state.tagInserts.push(row)
              if (conflict(row.name)) {
                state.tags.push({ ...row, id }) // el ganador concurrente
                return {
                  select: () => ({
                    maybeSingle: () => Promise.resolve({ data: null, error: DUP }),
                  }),
                }
              }
              state.tags.push({ ...row, id })
              return {
                select: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id }, error: null }),
                }),
              }
            },
          }
        }
        case 'contact_tags':
          return {
            // getCurrentTemperature: .select('tag_id').eq('contact_id', X)
            select: () => ({
              eq: (col: string, val: unknown) => {
                const rows =
                  col === 'contact_id'
                    ? state.contactTags.filter((ct) => ct.contact_id === val)
                    : state.contactTags
                return Promise.resolve({ data: rows, error: null })
              },
            }),
            upsert: (row: Record<string, unknown>, opts: unknown) => {
              state.contactTagUpserts.push(row)
              state.contactTagUpsertOpts.push(opts)
              if (
                !state.contactTags.some(
                  (ct) => ct.contact_id === row.contact_id && ct.tag_id === row.tag_id,
                )
              ) {
                state.contactTags.push(row)
              }
              return Promise.resolve({ error: null })
            },
            delete: () => ({
              eq: (_c: string, contactId: unknown) => ({
                eq: (_c2: string, tagId: unknown) => {
                  state.contactTagDeletes.push({ contact_id: contactId, tag_id: tagId })
                  state.contactTags = state.contactTags.filter(
                    (ct) => !(ct.contact_id === contactId && ct.tag_id === tagId),
                  )
                  return Promise.resolve({ error: null })
                },
              }),
            }),
          }
        default:
          throw new Error(`unexpected table ${table}`)
      }
    },
  }
  return { db: db as unknown as SupabaseClient, state }
}

function aiConfig(): AiConfig {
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
  }
}

const BASE = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
}

beforeEach(() => {
  h.generateReply.mockReset()
  h.logAiUsage.mockReset()
  h.incrementUsage.mockReset()
})

describe('scoreFromKeywords — fallback determinístico', () => {
  it('intención de compra (precio) sube el score y deja razones', () => {
    const r = scoreFromKeywords('hola, ¿cuánto cuesta la mensualidad? quiero saber precios')
    expect(r.score).toBeGreaterThanOrEqual(40)
    expect(r.razones.join(' ').toLowerCase()).toMatch(/precio/)
  })

  it('cupo/cita/urgencia combinados → lead caliente', () => {
    const r = scoreFromKeywords('quiero agendar una cita hoy mismo, ¿hay cupo disponible? es urgente')
    expect(r.score).toBeGreaterThanOrEqual(70)
    expect(r.tags).toEqual(['lead_caliente'])
  })

  it('rechazo explícito → lead frío', () => {
    const r = scoreFromKeywords('no me interesa, no gracias')
    expect(r.score).toBeLessThan(40)
    expect(r.tags).toEqual(['lead_frio'])
  })

  it('texto neutro → tibio/frío sin razones inventadas', () => {
    const r = scoreFromKeywords('hola buenos días')
    expect(r.score).toBeLessThan(70)
    expect(r.razones.length).toBeGreaterThanOrEqual(0)
  })
})

describe('parseQualificationJson — parse tolerante', () => {
  const fallback = scoreFromKeywords('hola')

  it('JSON válido entre markdown → lo acepta y clampea el score', () => {
    const parsed = parseQualificationJson(
      '```json\n{"score": 480, "razones": ["preguntó precio"], "sugerencia": "crear_deal", "tags": ["lead_caliente"]}\n```',
      fallback,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.score).toBe(100)
    expect(parsed!.tags).toEqual(['lead_caliente'])
  })

  it('texto con JSON incrustado → lo extrae', () => {
    const parsed = parseQualificationJson(
      'acá va: {"score": 55, "razones": ["cita"], "sugerencia": "tag", "tags": []} gracias',
      fallback,
    )
    expect(parsed).not.toBeNull()
    expect(parsed!.score).toBe(55)
    // tags vacías → deriva la temperatura del score.
    expect(parsed!.tags).toEqual(['lead_tibio'])
  })

  it('JSON roto → null (el caller usa el fallback)', () => {
    expect(parseQualificationJson('{"score": 3,,,}', fallback)).toBeNull()
    expect(parseQualificationJson('no soy json', fallback)).toBeNull()
  })
})

describe('qualifyLead', () => {
  it('con IA indisponible usa el fallback por keywords y NO lanza', async () => {
    h.generateReply.mockRejectedValue(new Error('provider down'))
    const { db, state } = makeDb()
    const result = await qualifyLead({
      db,
      ...BASE,
      text: '¿cuánto cuesta? ¿hay cupo para agendar una cita hoy?',
      config: aiConfig(),
    })
    expect(result.score).toBeGreaterThanOrEqual(40)
    expect(result.razones.length).toBeGreaterThan(0)
    expect(['lead_caliente', 'lead_tibio']).toContain(result.tags[0])
    // El efecto igual corre: deal creado con value 0 en el pipeline default.
    expect(state.dealInserts).toHaveLength(1)
    expect(state.dealInserts[0].value).toBe(0)
    expect(state.dealInserts[0].pipeline_id).toBe('pipe-1')
    expect(state.dealInserts[0].stage_id).toBe('stage-1')
    expect(state.dealInserts[0].currency).toBe('COP')
  })

  it('JSON roto de la IA → fallback determinístico', async () => {
    h.generateReply.mockResolvedValue({ text: 'perdón, no entendí {{{', handoff: false, usage: null })
    const { db } = makeDb()
    const result = await qualifyLead({
      db,
      ...BASE,
      text: 'quiero agendar una cita urgente',
      config: aiConfig(),
    })
    expect(result.score).toBeGreaterThanOrEqual(40)
    expect(result.razones.join(' ').toLowerCase()).toMatch(/cita|urgen/)
  })

  it('JSON válido de la IA → manda la IA (score, razones, sugerencia)', async () => {
    h.generateReply.mockResolvedValue({
      text: '{"score": 88, "razones": ["preguntó precio y quiere reservar hoy"], "sugerencia": "crear_deal", "tags": ["lead_caliente"]}',
      handoff: false,
      usage: null,
    })
    const { db, state } = makeDb()
    const result = await qualifyLead({ db, ...BASE, text: 'texto', config: aiConfig() })
    expect(result).toMatchObject({ score: 88, sugerencia: 'crear_deal', tags: ['lead_caliente'] })
    expect(state.contactTagUpserts).toContainEqual({
      contact_id: 'contact-1',
      tag_id: expect.any(String),
    })
  })

  it('texto vacío → no llama a la IA ni crea deal', async () => {
    const { db, state } = makeDb()
    const result = await qualifyLead({ db, ...BASE, text: '   ', config: aiConfig() })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(state.dealInserts).toEqual([])
    expect(result.score).toBe(0)
  })

  it('DB caída por completo → no lanza (best-effort)', async () => {
    h.generateReply.mockResolvedValue({ text: 'no json', handoff: false, usage: null })
    const { db, state } = makeDb()
    state.failAll = true
    await expect(
      qualifyLead({ db, ...BASE, text: 'quiero precios', config: aiConfig() }),
    ).resolves.toBeTruthy()
  })
})

describe('qualifyLead — gate de frecuencia/cambio + budget + tracking (FIX 1)', () => {
  const VALID_JSON =
    '{"score": 50, "razones": ["x"], "sugerencia": "tag", "tags": ["lead_tibio"]}'

  it('6 turnos consecutivos estables → como máximo 2 llamadas de LLM (cada N=3)', async () => {
    h.generateReply.mockResolvedValue({
      text: VALID_JSON,
      handoff: false,
      usage: null,
      modelUsed: 'gpt-test',
    })
    const { db } = makeDb()
    for (let turn = 1; turn <= 6; turn++) {
      await qualifyLead({
        db,
        ...BASE,
        text: 'hola buenas',
        config: aiConfig(),
        customerTurnCount: turn,
      })
    }
    // Solo los turnos 3 y 6 son múltiplo de QUALIFY_EVERY_N_TURNS.
    expect(h.generateReply).toHaveBeenCalledTimes(2)
  })

  it('turno que NO es múltiplo de N pero cambió de temperatura → igual califica', async () => {
    h.generateReply.mockResolvedValue({
      text: VALID_JSON,
      handoff: false,
      usage: null,
      modelUsed: 'gpt-test',
    })
    const { db, state } = makeDb()
    // Contacto ya etiquetado lead_frio.
    state.tags = [
      { id: 'tag-frio', name: 'lead_frio', account_id: 'acct-1' },
      { id: 'tag-tibio', name: 'lead_tibio', account_id: 'acct-1' },
      { id: 'tag-caliente', name: 'lead_caliente', account_id: 'acct-1' },
    ]
    state.contactTags = [{ contact_id: 'contact-1', tag_id: 'tag-frio' }]
    await qualifyLead({
      db,
      ...BASE,
      text: 'quiero agendar una cita urgente hoy, ¿cuánto cuesta?',
      config: aiConfig(),
      customerTurnCount: 1, // no es múltiplo de 3
    })
    // keyword → caliente ≠ frio guardado ⇒ gate de cambio abre.
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('budget corto del after() → saltea el LLM y el efecto CRM', async () => {
    const { db, state } = makeDb()
    const startedAt = Date.now() - (AFTER_BUDGET_MS - QUALIFY_MIN_REMAINING_MS + 2_000)
    const result = await qualifyLead({
      db,
      ...BASE,
      text: 'quiero agendar una cita urgente hoy',
      config: aiConfig(),
      startedAt,
      customerTurnCount: 3,
    })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(state.dealInserts).toEqual([])
    // Devuelve el fallback determinístico (caliente por keywords).
    expect(result.score).toBeGreaterThanOrEqual(70)
  })

  it('budget holgado → sí llama al LLM', async () => {
    h.generateReply.mockResolvedValue({
      text: VALID_JSON,
      handoff: false,
      usage: null,
      modelUsed: 'gpt-test',
    })
    const { db } = makeDb()
    await qualifyLead({
      db,
      ...BASE,
      text: 'hola',
      config: aiConfig(),
      startedAt: Date.now(),
      customerTurnCount: 3,
    })
    expect(h.generateReply).toHaveBeenCalledTimes(1)
  })

  it('tracking: la llamada de calificación pasa por logAiUsage (modelo usado) e incrementUsage', async () => {
    const usage = { promptTokens: 12, completionTokens: 7, totalTokens: 19 }
    h.generateReply.mockResolvedValue({
      text: VALID_JSON,
      handoff: false,
      usage,
      modelUsed: 'gpt-qualification-model',
      providerUsed: 'anthropic',
      providerNameUsed: 'mistral',
      sourceUsed: 'platform',
      fallbackUsed: true,
    })
    const { db } = makeDb()
    await qualifyLead({
      db,
      ...BASE,
      text: 'hola',
      config: aiConfig(),
      customerTurnCount: 3,
    })
    expect(h.logAiUsage).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        mode: 'auto_reply',
        provider: 'anthropic',
        model: 'gpt-qualification-model',
        usage,
        source: 'platform',
        providerUsed: 'mistral',
        fallbackUsed: true,
      }),
    )
    expect(h.incrementUsage).toHaveBeenCalledWith(db, 'acct-1', 'ai_messages')
  })

  it('si el gate saltea la calificación, NO hay tracking de uso (no se llamó al LLM)', async () => {
    const { db } = makeDb()
    await qualifyLead({
      db,
      ...BASE,
      text: 'hola',
      config: aiConfig(),
      customerTurnCount: 1, // no múltiplo de 3, sin tag previa ⇒ skip
    })
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.logAiUsage).not.toHaveBeenCalled()
    expect(h.incrementUsage).not.toHaveBeenCalled()
  })

  it('QUALIFY_EVERY_N_TURNS es 3', () => {
    expect(QUALIFY_EVERY_N_TURNS).toBe(3)
  })
})

describe('createOrUpdateLeadDeal — idempotencia', () => {
  const RESULT = { score: 75, razones: ['pidió precio'], sugerencia: 'crear_deal' as const, tags: ['lead_caliente'] }

  it('crea el deal una sola vez por contacto; la segunda corrida lo actualiza', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, { ...BASE, result: RESULT })
    expect(state.dealInserts).toHaveLength(1)
    expect(state.dealInserts[0].title).toBe(LEAD_DEAL_TITLE)
    expect(state.dealInserts[0].contact_id).toBe('contact-1')

    await createOrUpdateLeadDeal(db, { ...BASE, result: { ...RESULT, score: 90 } })
    expect(state.dealInserts).toHaveLength(1) // no duplica
    expect(state.dealUpdates).toHaveLength(1)
    expect(state.dealUpdates[0].payload.notes).toMatch(/90/)
  })

  it('sin pipeline en la cuenta → crea pipeline default + stages y luego el deal (Phase 6)', async () => {
    const { db, state } = makeDb()
    state.pipelines = []
    state.stages = []
    const out = await createOrUpdateLeadDeal(db, { ...BASE, result: RESULT })
    expect(out).not.toBeNull()
    expect(state.pipelineInserts).toHaveLength(1)
    expect(state.stageInserts).toHaveLength(5)
    expect(state.dealInserts).toHaveLength(1)
    // Lead caliente (75) va directo a la etapa Calificado.
    const qualified = state.stages.find((s) => s.name === 'Calificado')
    expect(qualified).toBeTruthy()
    expect(state.dealInserts[0].stage_id).toBe(qualified!.id)
  })
})

describe('ensureTemperatureTags — tags idempotentes', () => {
  it('crea las tres tags de temperatura una sola vez y reutiliza las existentes', async () => {
    const { db, state } = makeDb()
    const first = await ensureTemperatureTags(db, 'acct-1', 'user-1')
    expect(state.tagInserts).toHaveLength(3)
    expect(first.get('lead_caliente')).toBeTruthy()

    const second = await ensureTemperatureTags(db, 'acct-1', 'user-1')
    expect(state.tagInserts).toHaveLength(3) // no duplica
    expect(second.get('lead_caliente')).toBe(first.get('lead_caliente'))
  })

  it('match case-insensitive: «Lead_Caliente» existente se reutiliza', async () => {
    const { db, state } = makeDb()
    state.tags = [{ id: 'tag-x', name: 'Lead_Caliente', account_id: 'acct-1' }]
    const ids = await ensureTemperatureTags(db, 'acct-1', 'user-1')
    expect(ids.get('lead_caliente')).toBe('tag-x')
    expect(state.tagInserts.map((t) => t.name)).not.toContain('lead_caliente')
  })
})

describe('carreras concurrentes — 23505 → upsert post-conflicto (FIX 2)', () => {
  const RESULT = {
    score: 75,
    razones: ['pidió precio'],
    sugerencia: 'crear_deal' as const,
    tags: ['lead_caliente'],
  }

  it('deal: insert choca con 23505 → re-SELECT del ganador y update, sin duplicar', async () => {
    const { db, state } = makeDb()
    state.dealInsertConflict = true
    const out = await createOrUpdateLeadDeal(db, { ...BASE, result: RESULT })
    // Un solo intent de insert (el perdedor), una sola fila (la del ganador).
    expect(state.dealInserts).toHaveLength(1)
    expect(state.deals).toHaveLength(1)
    // Tradujo la violación a update del ganador y reporta created:false.
    expect(out).not.toBeNull()
    expect(out!.created).toBe(false)
    expect(out!.dealId).toBe(state.deals[0].id)
    expect(state.dealUpdates).toHaveLength(1)
  })

  it('tags: insert choca con 23505 → recarga y recupera ids del ganador, sin duplicar', async () => {
    const { db, state } = makeDb()
    state.tagInsertConflict = true
    const ids = await ensureTemperatureTags(db, 'acct-1', 'user-1')
    // Las tres tags resueltas (recuperadas del ganador concurrente).
    expect(ids.get('lead_caliente')).toBeTruthy()
    expect(ids.get('lead_tibio')).toBeTruthy()
    expect(ids.get('lead_frio')).toBeTruthy()
    // Un insert por tag (perdedor) y una fila por tag (ganador) — sin duplicar.
    expect(state.tagInserts).toHaveLength(3)
    expect(state.tags).toHaveLength(3)
  })
})

describe('createOrUpdateLeadDeal — respeta la sugerencia (FIX 4)', () => {
  it("sugerencia 'tag' → aplica tags pero NO crea deal", async () => {
    const { db, state } = makeDb()
    const out = await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 20, razones: [], sugerencia: 'tag', tags: ['lead_frio'] },
    })
    expect(out).toBeNull()
    expect(state.dealInserts).toEqual([])
    // Las tags de temperatura sí se aplican (útiles sin deal).
    expect(state.contactTagUpserts.length).toBeGreaterThan(0)
  })

  it("sugerencia 'crear_deal' → crea el deal", async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 80, razones: [], sugerencia: 'crear_deal', tags: ['lead_caliente'] },
    })
    expect(state.dealInserts).toHaveLength(1)
  })

  it("sugerencia 'actualizar_deal' → corre el path de deal (crea si no existe)", async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 80, razones: [], sugerencia: 'actualizar_deal', tags: ['lead_caliente'] },
    })
    expect(state.dealInserts).toHaveLength(1)
  })

  it("lead frío por keywords (sugerencia 'tag') → qualifyLead etiqueta sin crear deal", async () => {
    h.generateReply.mockRejectedValue(new Error('provider down'))
    const { db, state } = makeDb()
    await qualifyLead({
      db,
      ...BASE,
      text: 'hola', // frío, sin intención de compra
      config: aiConfig(),
      customerTurnCount: 3, // fuerza el tick de frecuencia
    })
    expect(state.dealInserts).toEqual([])
    expect(state.contactTagUpserts.length).toBeGreaterThan(0)
  })
})

describe('buildNotes — saneado de razones (FIX 5)', () => {
  it('sanitizeLeadRazon capa a 120 y strip de newlines/controles', () => {
    const s = sanitizeLeadRazon('x'.repeat(500) + '\n\u0000\u001F\t')
    expect(s.length).toBeLessThanOrEqual(120)
    expect(s).not.toMatch(/[\u0000-\u001F\u007F]/)
    expect(s).not.toContain('\n')
  })

  it('sanitizeLeadRazon no altera una razón corta limpia', () => {
    expect(sanitizeLeadRazon('  preguntó por precio  ')).toBe('preguntó por precio')
  })

  it('razón de 500 chars con saltos → deals.notes sin \\n y capada', async () => {
    const { db, state } = makeDb()
    const longRazon = 'a'.repeat(250) + '\n' + 'b'.repeat(250)
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 80,
        razones: [longRazon],
        sugerencia: 'crear_deal',
        tags: ['lead_caliente'],
      },
    })
    const notes = String(state.dealInserts[0].notes)
    expect(notes).not.toContain('\n')
    // Si no se capara, la nota tendría ~500+ chars solo de razón.
    expect(notes.length).toBeLessThan(320)
  })
})

describe('ventana de scoring multi-turno (FIX 6)', () => {
  it('lead caliente que cierra con "gracias" MANTIENE la temperatura', async () => {
    // Reciente (FIX 6): la ventana incluye los turnos previos de intención.
    const { recentUserMessages } = await import('./query')
    const text = recentUserMessages([
      { role: 'user', content: 'hola, ¿cuánto cuesta la mensualidad?' },
      { role: 'assistant', content: '¡Hola! Te cuento los planes.' },
      { role: 'user', content: 'quiero agendar una cita hoy, ¿hay cupo?' },
      { role: 'assistant', content: 'Sí, tenemos cupo a las 5pm.' },
      { role: 'user', content: 'gracias' },
    ])
    // Solo el último turno ("gracias") parecería frío…
    expect(scoreFromKeywords('gracias').tags).toEqual(['lead_frio'])
    // …pero la ventana sostiene la intención de compra ⇒ caliente.
    const r = scoreFromKeywords(text)
    expect(r.tags).toEqual(['lead_caliente'])
    expect(text).toContain('gracias')
    expect(text).toContain('cupo')
  })
})

describe('lookup de deal fiel + concurrencia (K1c item 2)', () => {
  const RESULT = {
    score: 80,
    razones: ['pidió precio'],
    sugerencia: 'crear_deal' as const,
    tags: ['lead_caliente'],
  }

  it('dos contactos distintos → dos deals distintos (el lookup filtra por contact_id)', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      result: RESULT,
    })
    await createOrUpdateLeadDeal(db, {
      accountId: 'acct-1',
      conversationId: 'conv-2',
      contactId: 'contact-2',
      result: RESULT,
    })
    const leadDeals = state.deals.filter((d) => d.title === LEAD_DEAL_TITLE)
    expect(leadDeals).toHaveLength(2)
    expect(leadDeals.map((d) => d.contact_id).sort()).toEqual([
      'contact-1',
      'contact-2',
    ])
  })

  it('el mismo contacto dos veces → UN solo deal (segunda corrida actualiza)', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, { ...BASE, result: RESULT })
    await createOrUpdateLeadDeal(db, { ...BASE, result: { ...RESULT, score: 90 } })
    expect(state.deals.filter((d) => d.title === LEAD_DEAL_TITLE)).toHaveLength(1)
    expect(state.dealUpdates).toHaveLength(1)
  })

  it('DOS dispatches concurrentes (Promise.all) → un solo deal, el perdedor resuelve vía 23505', async () => {
    const { db, state } = makeDb()
    const [a, b] = await Promise.all([
      createOrUpdateLeadDeal(db, { ...BASE, result: RESULT }),
      createOrUpdateLeadDeal(db, { ...BASE, result: RESULT }),
    ])
    // El unique index (modelado fielmente en el fake) deja UN deal: el
    // ganador inserta, el perdedor recibe 23505 y hace re-SELECT+update.
    expect(state.deals.filter((d) => d.title === LEAD_DEAL_TITLE)).toHaveLength(1)
    // AMBOS resuelven al mismo deal (el perdedor adopta el ganador, no
    // devuelve null): eso es lo que traduce el branch de 23505.
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a!.dealId).toBe(b!.dealId)
    // Exactamente uno de los dos creó; el otro actualizó.
    expect([a!.created, b!.created].filter(Boolean)).toHaveLength(1)
  })
})

describe('limpieza de temperatura contraria (K1c item 3)', () => {
  it('upsert de la tag corriente con onConflict + ignoreDuplicates, y borra las otras 2', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 80, razones: [], sugerencia: 'crear_deal', tags: ['lead_caliente'] },
    })
    // Upsert idempotente de la tag corriente.
    expect(state.contactTagUpsertOpts).toContainEqual({
      onConflict: 'contact_id,tag_id',
      ignoreDuplicates: true,
    })
    expect(state.contactTagUpserts).toHaveLength(1)
    // Borró las otras dos temperaturas (tibio + frio).
    expect(state.contactTagDeletes).toHaveLength(2)
  })

  it('transición de temperatura: al subir a caliente, el contacto queda SOLO con lead_caliente', async () => {
    const { db, state } = makeDb()
    // Primero frío.
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 10, razones: [], sugerencia: 'tag', tags: ['lead_frio'] },
    })
    expect(state.contactTags).toHaveLength(1)
    // Luego caliente: upsert caliente + delete de tibio y frio.
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { score: 90, razones: [], sugerencia: 'crear_deal', tags: ['lead_caliente'] },
    })
    expect(state.contactTags).toHaveLength(1)
    // La tag vigente es lead_caliente.
    const calienteId = state.tags.find((t) => t.name === 'lead_caliente')!.id
    expect(state.contactTags[0].tag_id).toBe(calienteId)
  })
})

describe('clamps y umbrales (K1c item 4)', () => {
  it('temperatureOf — fronteras exactas 70/69 y 40/39', () => {
    expect(temperatureOf(100)).toBe('lead_caliente')
    expect(temperatureOf(70)).toBe('lead_caliente')
    expect(temperatureOf(69)).toBe('lead_tibio')
    expect(temperatureOf(40)).toBe('lead_tibio')
    expect(temperatureOf(39)).toBe('lead_frio')
    expect(temperatureOf(0)).toBe('lead_frio')
  })

  it('scoreFromKeywords — todos los grupos a la vez clampean a 100', () => {
    const r = scoreFromKeywords(
      'quiero comprar hoy, ¿cuánto cuesta? ¿hay cupo para agendar una cita urgente ya?',
    )
    expect(r.score).toBe(100)
    expect(r.tags).toEqual(['lead_caliente'])
  })

  it('parseQualificationJson — score negativo clampea a 0', () => {
    const fb = scoreFromKeywords('hola')
    const parsed = parseQualificationJson(
      '{"score": -50, "razones": ["x"], "sugerencia": "tag", "tags": []}',
      fb,
    )
    expect(parsed!.score).toBe(0)
    expect(parsed!.tags).toEqual(['lead_frio'])
  })

  it('parseQualificationJson — score >100 clampea a 100', () => {
    const fb = scoreFromKeywords('hola')
    const parsed = parseQualificationJson(
      '{"score": 999, "razones": ["x"], "sugerencia": "crear_deal", "tags": []}',
      fb,
    )
    expect(parsed!.score).toBe(100)
    expect(parsed!.tags).toEqual(['lead_caliente'])
  })
})

describe('Phase 6 — pipeline default server-side', () => {
  it('ensureDefaultPipelineAndStages crea pipeline + 5 stages y es idempotente', async () => {
    const { db, state } = makeDb()
    state.pipelines = []
    state.stages = []

    const first = await ensureDefaultPipelineAndStages(db, {
      accountId: 'acct-1',
      userId: 'user-1',
    })
    expect(first).not.toBeNull()
    expect(first!.stages.map((s) => s.name)).toEqual([
      'Nuevo lead',
      'Calificado',
      'Propuesta enviada',
      'Negociación',
      'Ganado',
    ])
    expect(state.pipelineInserts).toHaveLength(1)
    expect(state.pipelineInserts[0].seed_key).toBe('sales_default')
    expect(state.stageInserts).toHaveLength(5)
    expect(state.stageInserts.map((s) => s.seed_key)).toEqual([
      'new_lead',
      'qualified',
      'proposal_sent',
      'negotiation',
      'won',
    ])

    const second = await ensureDefaultPipelineAndStages(db, {
      accountId: 'acct-1',
      userId: 'user-1',
    })
    expect(second!.pipelineId).toBe(first!.pipelineId)
    expect(state.pipelineInserts).toHaveLength(1)
    expect(state.stageInserts).toHaveLength(5)
  })
})

describe('Phase 6 — etapa automática Calificado', () => {
  function twoStageDb() {
    const made = makeDb()
    made.state.stages = [
      { id: 's-new', pipeline_id: 'pipe-1', name: 'Nuevo lead', position: 0 },
      { id: 's-qual', pipeline_id: 'pipe-1', name: 'CALIFICADO', position: 1 },
      { id: 's-neg', pipeline_id: 'pipe-1', name: 'Negociación', position: 2 },
    ]
    return made
  }

  const HOT = {
    score: 85,
    razones: ['pidió precio'],
    sugerencia: 'crear_deal' as const,
    tags: ['lead_caliente'],
  }

  it('crear lead caliente → etapa Calificado (match case/accent-insensitive)', async () => {
    const { db, state } = twoStageDb()
    await createOrUpdateLeadDeal(db, { ...BASE, result: HOT })
    expect(state.dealInserts).toHaveLength(1)
    expect(state.dealInserts[0].stage_id).toBe('s-qual')
  })

  it('crear lead tibio → primera etapa', async () => {
    const { db, state } = twoStageDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { ...HOT, score: 50, tags: ['lead_tibio'] },
    })
    expect(state.dealInserts[0].stage_id).toBe('s-new')
  })

  it('actualizar Lead WhatsApp en primera etapa que se calienta → mueve a Calificado', async () => {
    const { db, state } = twoStageDb()
    state.deals = [
      {
        id: 'lead-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: LEAD_DEAL_TITLE,
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 's-new',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    const out = await createOrUpdateLeadDeal(db, { ...BASE, result: HOT })
    expect(out).toEqual({ dealId: 'lead-1', created: false })
    expect(state.dealUpdates).toHaveLength(1)
    expect(state.dealUpdates[0].payload.stage_id).toBe('s-qual')
  })

  it('no mueve un deal que un humano ya avanzó', async () => {
    const { db, state } = twoStageDb()
    state.deals = [
      {
        id: 'lead-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: LEAD_DEAL_TITLE,
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 's-neg',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    await createOrUpdateLeadDeal(db, { ...BASE, result: HOT })
    expect(state.dealUpdates[0].payload.stage_id).toBeUndefined()
  })

  it('nunca mueve deals ganados ni perdidos', async () => {
    for (const status of ['won', 'lost']) {
      const { db, state } = twoStageDb()
      state.deals = [
        {
          id: 'lead-1',
          account_id: 'acct-1',
          contact_id: 'contact-1',
          title: LEAD_DEAL_TITLE,
          status,
          pipeline_id: 'pipe-1',
          stage_id: 's-new',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ]
      await createOrUpdateLeadDeal(db, { ...BASE, result: HOT })
      expect(state.dealUpdates[0].payload.stage_id).toBeUndefined()
    }
  })

  it('no retrocede ni cambia de etapa cuando el lead se enfría', async () => {
    const { db, state } = twoStageDb()
    state.deals = [
      {
        id: 'lead-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: LEAD_DEAL_TITLE,
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 's-qual',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { ...HOT, score: 45, sugerencia: 'actualizar_deal', tags: ['lead_tibio'] },
    })
    expect(state.dealUpdates[0].payload.stage_id).toBeUndefined()
    expect(state.dealUpdates[0].payload.lead_temperature).toBe('lead_tibio')
  })
})

describe('Phase 6 — dedupe con deal manual abierto', () => {
  const HOT = {
    score: 85,
    razones: ['pidió precio'],
    sugerencia: 'crear_deal' as const,
    tags: ['lead_caliente'],
  }

  it('no crea Lead WhatsApp; actualiza calificación sobre el deal manual sin pisar título/notas/etapa', async () => {
    const { db, state } = makeDb()
    state.deals = [
      {
        id: 'manual-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: 'Consultoría mensual',
        notes: 'nota escrita por una persona',
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 'stage-1',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    const out = await createOrUpdateLeadDeal(db, { ...BASE, result: HOT })
    expect(out).toEqual({ dealId: 'manual-1', created: false })
    expect(state.dealInserts).toHaveLength(0)
    expect(state.dealUpdates).toHaveLength(1)
    expect(state.dealUpdates[0].id).toBe('manual-1')
    expect(state.dealUpdates[0].payload).toMatchObject({
      lead_score: 85,
      lead_temperature: 'lead_caliente',
    })
    expect(state.dealUpdates[0].payload.notes).toBeUndefined()
    expect(state.dealUpdates[0].payload.title).toBeUndefined()
    expect(state.dealUpdates[0].payload.stage_id).toBeUndefined()
    expect(state.qualificationInserts[0]).toMatchObject({
      deal_id: 'manual-1',
      score: 85,
      temperature: 'lead_caliente',
    })
  })
})

describe('Phase 6 — historial y campos estructurados', () => {
  it('crear deal persiste score/temperatura/fecha y agrega fila de historial saneada', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 82,
        razones: ['pidió precio', 'agendar\ncita urgente'],
        sugerencia: 'crear_deal',
        tags: ['lead_caliente'],
      },
    })
    expect(state.dealInserts[0]).toMatchObject({
      lead_score: 82,
      lead_temperature: 'lead_caliente',
    })
    expect(typeof state.dealInserts[0].ai_qualified_at).toBe('string')
    expect(state.qualificationInserts).toHaveLength(1)
    expect(state.qualificationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      deal_id: expect.any(String),
      score: 82,
      temperature: 'lead_caliente',
      suggestion: 'crear_deal',
      reasons: ['pidió precio', 'agendar cita urgente'],
    })
  })

  it("sugerencia 'tag' registra historial con deal_id null y sin crear deal", async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 15,
        razones: ['saludo'],
        sugerencia: 'tag',
        tags: ['lead_frio'],
      },
    })
    expect(state.dealInserts).toHaveLength(0)
    expect(state.qualificationInserts).toHaveLength(1)
    expect(state.qualificationInserts[0]).toMatchObject({
      deal_id: null,
      score: 15,
      temperature: 'lead_frio',
      suggestion: 'tag',
    })
  })

  it('cada recalificación agrega otra fila de historial y actualiza los campos del deal', async () => {
    const { db, state } = makeDb()
    const result = {
      score: 80,
      razones: ['pidió precio'],
      sugerencia: 'crear_deal' as const,
      tags: ['lead_caliente'],
    }
    await createOrUpdateLeadDeal(db, { ...BASE, result })
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: { ...result, score: 90 },
    })
    expect(state.dealInserts).toHaveLength(1)
    expect(state.qualificationInserts).toHaveLength(2)
    expect(state.dealUpdates).toHaveLength(1)
    expect(state.dealUpdates[0].payload).toMatchObject({
      lead_score: 90,
      lead_temperature: 'lead_caliente',
    })
    expect(state.qualificationInserts.map((q) => q.score)).toEqual([80, 90])
  })
})


describe('conversation order context — grounded qualification enrichment', () => {
  const ORDER_CONTEXT = {
    version: 1,
    summary: '3 tortas de queso',
    amountMinor: 41_200_000,
    expectedOrderDate: '2026-12-20',
    evidence: {
      summaryMessageIds: ['m1'],
      amountMessageIds: ['m2'],
      dateMessageIds: ['m2'],
    },
  }

  const MESSAGES = [
    {
      id: 'm1',
      sender_type: 'customer',
      content_text: 'Hola, quiero 3 tortas de queso',
      created_at: '2026-12-18T15:00:00Z',
    },
    {
      id: 'm2',
      sender_type: 'agent',
      content_text: 'Claro, son 3 tortas por $412.000. Entrega el 20 de diciembre',
      created_at: '2026-12-18T15:05:00Z',
    },
  ]

  it('parseQualificationJson attaches validated pedido context only when grounded', () => {
    const fallback = scoreFromKeywords('hola')
    const raw = JSON.stringify({
      score: 70,
      razones: ['pedido concreto'],
      sugerencia: 'crear_deal',
      tags: ['lead_caliente'],
      pedido: {
        resumen_cita: '3 tortas de queso',
        valor_total: 412000,
        valor_cita: '$412.000',
        fecha_entrega: '2026-12-20',
        fecha_cita: '20 de diciembre',
      },
    })
    const parsed = parseQualificationJson(raw, fallback, {
      messages: MESSAGES,
      now: new Date('2026-12-18T18:00:00Z'),
      currency: 'COP',
    })
    expect(parsed?.orderContext).toEqual(ORDER_CONTEXT)

    const fabricated = parseQualificationJson(
      raw,
      fallback,
      {
        messages: [
          { ...MESSAGES[0], content_text: 'Hola, quiero una torta' },
          { ...MESSAGES[1], content_text: 'Claro, te confirmo' },
        ],
        now: new Date('2026-12-18T18:00:00Z'),
        currency: 'COP',
      },
    )
    expect(fabricated?.orderContext).toBeUndefined()
  })

  it('creates a new Lead WhatsApp deal with grounded value, date, summary notes and history context', async () => {
    const { db, state } = makeDb()
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 50,
        razones: ['pidió precio'],
        sugerencia: 'crear_deal',
        tags: ['lead_tibio'],
        orderContext: ORDER_CONTEXT as never,
      },
    })
    expect(state.dealInserts).toHaveLength(1)
    expect(state.dealInserts[0]).toMatchObject({
      value: 412000,
      expected_close_date: '2026-12-20',
    })
    expect(String(state.dealInserts[0].notes)).toContain('Pedido: 3 tortas de queso')
    expect(state.qualificationInserts[0]).toMatchObject({
      context: ORDER_CONTEXT,
    })
  })

  it('fills an empty Lead WhatsApp value/date through conditional updates', async () => {
    const { db, state } = makeDb()
    state.deals = [
      {
        id: 'lead-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: LEAD_DEAL_TITLE,
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 'stage-1',
        value: 0,
        expected_close_date: null,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 45,
        razones: ['pidió precio'],
        sugerencia: 'actualizar_deal',
        tags: ['lead_tibio'],
        orderContext: ORDER_CONTEXT as never,
      },
    })
    expect(state.dealUpdates).toHaveLength(3)
    const [base, valueFill, dateFill] = state.dealUpdates
    expect(base.payload.value).toBeUndefined()
    expect(base.payload.expected_close_date).toBeUndefined()
    expect(base.payload.notes).toContain('Pedido: 3 tortas de queso')

    expect(valueFill.matched).toBe(true)
    expect(valueFill.payload.value).toBe(412000)
    expect(valueFill.eqFilters).toContainEqual({ value: 0 })

    expect(dateFill.matched).toBe(true)
    expect(dateFill.payload.expected_close_date).toBe('2026-12-20')
    expect(dateFill.isNullCols).toContain('expected_close_date')

    expect(state.deals[0].value).toBe(412000)
    expect(state.deals[0].expected_close_date).toBe('2026-12-20')
  })

  it('never overwrites a human-entered Lead WhatsApp value or date', async () => {
    const { db, state } = makeDb()
    state.deals = [
      {
        id: 'lead-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: LEAD_DEAL_TITLE,
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 'stage-1',
        value: 999000,
        expected_close_date: '2026-12-31',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 45,
        razones: ['pidió precio'],
        sugerencia: 'actualizar_deal',
        tags: ['lead_tibio'],
        orderContext: ORDER_CONTEXT as never,
      },
    })
    expect(state.dealUpdates).toHaveLength(1)
    expect(state.dealUpdates[0].payload.value).toBeUndefined()
    expect(state.dealUpdates[0].payload.expected_close_date).toBeUndefined()
    expect(state.deals[0].value).toBe(999000)
    expect(state.deals[0].expected_close_date).toBe('2026-12-31')
  })

  it('leaves a manual open deal value/date/notes/title/stage untouched while recording context', async () => {
    const { db, state } = makeDb()
    state.deals = [
      {
        id: 'manual-1',
        account_id: 'acct-1',
        contact_id: 'contact-1',
        title: 'Consultoría mensual',
        notes: 'nota humana',
        status: 'open',
        pipeline_id: 'pipe-1',
        stage_id: 'stage-1',
        value: 500000,
        expected_close_date: '2026-12-30',
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ]
    await createOrUpdateLeadDeal(db, {
      ...BASE,
      result: {
        score: 85,
        razones: ['pidió precio'],
        sugerencia: 'crear_deal',
        tags: ['lead_caliente'],
        orderContext: ORDER_CONTEXT as never,
      },
    })
    expect(state.dealInserts).toHaveLength(0)
    expect(state.dealUpdates).toHaveLength(1)
    const payload = state.dealUpdates[0].payload
    expect(payload.value).toBeUndefined()
    expect(payload.expected_close_date).toBeUndefined()
    expect(payload.notes).toBeUndefined()
    expect(payload.title).toBeUndefined()
    expect(payload.stage_id).toBeUndefined()
    expect(state.deals[0]).toMatchObject({
      value: 500000,
      expected_close_date: '2026-12-30',
      notes: 'nota humana',
      title: 'Consultoría mensual',
      stage_id: 'stage-1',
    })
    expect(state.qualificationInserts[0]).toMatchObject({
      deal_id: 'manual-1',
      context: ORDER_CONTEXT,
    })
  })

  it('qualifyLead sends the raw transcript, caches the context and enriches the deal', async () => {
    const createdAt = new Date().toISOString()
    const createdAtEarlier = new Date(Date.now() - 1000).toISOString()
    const today = createdAt.slice(0, 10)
    h.generateReply.mockResolvedValue({
      text: JSON.stringify({
        score: 70,
        razones: ['pedido concreto'],
        sugerencia: 'crear_deal',
        tags: ['lead_caliente'],
        pedido: {
          resumen_cita: '3 tortas de queso',
          valor_total: 412000,
          valor_cita: '$412.000',
          fecha_entrega: today,
          fecha_cita: 'para hoy',
        },
      }),
      usage: null,
      modelUsed: 'gpt-test',
    })
    const { db, state } = makeDb()
    state.messages = [
      {
        id: 'm1',
        conversation_id: 'conv-1',
        sender_type: 'customer',
        content_type: 'text',
        content_text: 'Hola, quiero 3 tortas de queso',
        created_at: createdAtEarlier,
      },
      {
        id: 'm2',
        conversation_id: 'conv-1',
        sender_type: 'agent',
        content_type: 'text',
        content_text: 'Claro, son 3 tortas por $412.000. Listas para hoy',
        created_at: createdAt,
      },
    ]
    const result = await qualifyLead({
      db,
      ...BASE,
      text: 'Hola, quiero 3 tortas de queso',
      config: aiConfig(),
      customerTurnCount: 3,
    })
    expect(result.orderContext).toMatchObject({
      summary: '3 tortas de queso',
      amountMinor: 41_200_000,
      expectedOrderDate: today,
    })
    const promptContent = String(
      h.generateReply.mock.calls[0][0].messages[0].content,
    )
    expect(promptContent).toContain('[m1]')
    expect(promptContent).toContain('[m2]')
    expect(promptContent).toContain('Cliente:')
    expect(promptContent).toContain('Agente:')
    expect(state.dealInserts[0]).toMatchObject({
      value: 412000,
      expected_close_date: today,
    })
    expect(state.qualificationInserts[0].context).toMatchObject({
      summary: '3 tortas de queso',
      amountMinor: 41_200_000,
      expectedOrderDate: today,
    })
    expect(state.conversationUpdates).toHaveLength(1)
    expect(state.conversationUpdates[0].payload).toMatchObject({
      ai_order_context_message_id: 'm2',
      ai_order_context_version: 1,
    })
    expect(
      (state.conversationUpdates[0].payload.ai_order_context as Record<string, unknown>)
        .summary,
    ).toBe('3 tortas de queso')
  })
})
