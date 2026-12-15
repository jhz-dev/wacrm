/**
 * seedVerticalKnowledge (T4.5 K1 + FIX 3): siembra la KB inicial de una
 * vertical (FAQs en ES) REUSANDO el pipeline de ingesta existente
 * (ingestDocument → chunkText + embedTexts). Contrato:
 *
 *  - IDEMPOTENTE POR DOCUMENTO (FIX 3): probe por título exacto
 *    `vertical:<slug>:<tema>`. No existe → insert+ingesta; existe SIN
 *    chunks → re-ingesta; existe CON chunks → saltea (no duplica). Una
 *    siembra parcial se completa en el próximo llamado.
 *  - Best-effort: NUNCA lanza. Sin key de embeddings (o embed fallido)
 *    los chunks quedan con embedding NULL — "pending" de índice
 *    semántico (no hay columna de estado; NULL ES el estado pending) —
 *    y la búsqueda léxica (FTS 'simple') funciona desde ya.
 *  - Placeholders {{NOMBRE_NEGOCIO}} resueltos antes de insertar.
 *
 * El fake-db es FIEL: evalúa eq(account_id)/like(title) contra las filas
 * sembradas (no devuelve un count fijo), y expone las filas por documento
 * para que docHasChunks decida re-ingesta. Embeddings mockeados.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  embedTexts: vi.fn(),
  resolveEmbeddingsConfig: vi.fn(),
}))
vi.mock('./embeddings', () => ({
  embedTexts: h.embedTexts,
  toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
}))
vi.mock('./config', () => ({ resolveEmbeddingsConfig: h.resolveEmbeddingsConfig }))

import { seedVerticalKnowledge, VERTICALS } from './vertical-knowledge'

const EMBEDDINGS_CONFIG = {
  baseUrl: 'https://embeddings.example/v1',
  apiKey: 'sk-emb',
  model: 'qwen3-embedding',
  dimensions: 2,
}

interface DocRow {
  id: string
  account_id: string
  title: string
  content: string
  embedding_model?: string | null
  embedding_dims?: number | null
}
interface ChunkRow {
  id: string
  document_id: string
  account_id: string
  content: string
  embedding: string | null
}

interface FakeState {
  docs: DocRow[]
  chunks: ChunkRow[]
  docInserts: DocRow[]
  docInsertError: unknown
  chunkInsertError: unknown
}

function likeToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escaped.replace(/%/g, '.*')}$`)
}

function makeDb() {
  const state: FakeState = {
    docs: [],
    chunks: [],
    docInserts: [],
    docInsertError: null,
    chunkInsertError: null,
  }
  let seq = 0
  const db = {
    from: (table: string) => {
      if (table === 'ai_knowledge_documents') {
        return {
          // .select('id, title').eq('account_id', X).like('title', pattern)
          // FIEL: eq('account_id') es la barrera de tenancy; cualquier otra
          // columna ⇒ sin aislamiento (modela un probe que olvidó el scope
          // de cuenta y ve docs de OTRAS cuentas). like evalúa el marker.
          select: () => ({
            eq: (col: string, val: unknown) => {
              const scoped =
                col === 'account_id'
                  ? state.docs.filter((d) => d.account_id === val)
                  : state.docs
              return {
                like: (col2: string, pattern: string) => {
                  const re = likeToRegex(pattern)
                  const rows = scoped.filter((d) =>
                    re.test(String(d[col2 as keyof DocRow])),
                  )
                  return Promise.resolve({
                    data: rows.map((d) => ({ id: d.id, title: d.title })),
                    count: rows.length,
                    error: null,
                  })
                },
              }
            },
          }),
          // .update(patch).eq('id', id).eq('account_id', acct)
          update: (patch: Record<string, unknown>) => ({
            eq: (col: string, val: unknown) => ({
              eq: (col2: string, val2: unknown) => {
                for (const d of state.docs) {
                  if (
                    (col !== 'id' || d.id === val) &&
                    (col2 !== 'account_id' || d.account_id === val2)
                  ) {
                    Object.assign(d, patch)
                  }
                }
                return Promise.resolve({ error: null })
              },
            }),
          }),
          // .insert(row).select('id').single()
          insert: (row: Record<string, unknown>) => {
            if (state.docInsertError) {
              return {
                select: () => ({
                  single: () =>
                    Promise.resolve({ data: null, error: state.docInsertError }),
                }),
              }
            }
            const id = `doc-${++seq}`
            const stored = { ...(row as unknown as DocRow), id }
            state.docs.push(stored)
            state.docInserts.push(stored)
            return {
              select: () => ({
                single: () => Promise.resolve({ data: { id }, error: null }),
              }),
            }
          },
        }
      }
      // ai_knowledge_chunks (docHasChunks probe + the REAL ingestDocument)
      return {
        select: () => ({
          eq: (col: string, val: unknown) => {
            const rows = state.chunks.filter(
              (c) => c[col as keyof ChunkRow] === val,
            )
            return Promise.resolve({
              data: rows.map((c) => ({ id: c.id })),
              count: rows.length,
              error: null,
            })
          },
        }),
        insert: (rows: Record<string, unknown>[]) => {
          if (state.chunkInsertError) {
            return Promise.resolve({ error: state.chunkInsertError })
          }
          for (const r of rows) {
            state.chunks.push({ ...(r as unknown as ChunkRow), id: `chunk-${++seq}` })
          }
          return Promise.resolve({ error: null })
        },
        delete: () => ({
          in: (_col: string, ids: string[]) => {
            state.chunks = state.chunks.filter((c) => !ids.includes(c.id))
            return Promise.resolve({ error: null })
          },
        }),
      }
    },
  }
  return { db: db as unknown as SupabaseClient, state }
}

/** Siembra a mano un doc completo (con chunks) en el fake. */
function seedCompleteDoc(
  state: FakeState,
  accountId: string,
  title: string,
  id: string,
): void {
  state.docs.push({ id, account_id: accountId, title, content: 'x' })
  state.chunks.push({
    id: `${id}-c0`,
    document_id: id,
    account_id: accountId,
    content: 'x',
    embedding: '[0,0]',
  })
}
/** Siembra un doc a mitad: existe la fila pero NO sus chunks. */
function seedHalfDoc(state: FakeState, accountId: string, title: string, id: string): void {
  state.docs.push({ id, account_id: accountId, title, content: 'x' })
}

beforeEach(() => {
  h.embedTexts.mockReset()
  h.embedTexts.mockImplementation(async (_cfg: unknown, inputs: string[]) =>
    inputs.map((_, i) => [i, i]),
  )
  h.resolveEmbeddingsConfig.mockReset()
  h.resolveEmbeddingsConfig.mockResolvedValue({
    config: EMBEDDINGS_CONFIG,
    corrupt: false,
  })
})

describe('seedVerticalKnowledge', () => {
  it('siembra documentos marcados + chunks con embedding cuando hay key', async () => {
    const { db, state } = makeDb()
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(result.seeded).toBe(true)
    expect(result.errors).toEqual([])
    expect(state.docInserts.length).toBeGreaterThan(0)
    for (const doc of state.docInserts) {
      expect(doc.account_id).toBe('acct-1')
      expect(String(doc.title)).toMatch(/^vertical:gym:/)
    }
    expect(state.chunks.length).toBeGreaterThan(0)
    expect(state.chunks[0].embedding).not.toBeNull()
    expect(state.chunks[0].account_id).toBe('acct-1')
    expect(result.keywordOnly).toBe(false)
  })

  it('idempotente por documento: vertical ya completa → no inserta ni re-ingesta nada', async () => {
    const { db, state } = makeDb()
    for (const tema of ['horarios', 'precios', 'reservas', 'politicas']) {
      seedCompleteDoc(state, 'acct-1', `vertical:gym:${tema}`, `doc-${tema}`)
    }
    const chunksBefore = state.chunks.length
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(result.seeded).toBe(false)
    expect(result.documents).toBe(0)
    expect(result.reingested).toBe(0)
    expect(state.docInserts).toEqual([])
    expect(state.chunks.length).toBe(chunksBefore) // no re-ingesta
    expect(h.embedTexts).not.toHaveBeenCalled()
  })

  it('el probe es por cuenta: docs de OTRA cuenta no cuentan como sembrados', async () => {
    const { db, state } = makeDb()
    // Otra cuenta ya tiene la vertical gym completa.
    for (const tema of ['horarios', 'precios', 'reservas', 'politicas']) {
      seedCompleteDoc(state, 'acct-OTRA', `vertical:gym:${tema}`, `doc-${tema}`)
    }
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    // acct-1 no tiene nada ⇒ siembra sus propios 4 docs.
    expect(result.seeded).toBe(true)
    expect(result.documents).toBe(4)
    expect(state.docInserts.every((d) => d.account_id === 'acct-1')).toBe(true)
  })

  it('el probe es por marker: docs de OTRA vertical no cuentan como sembrados', async () => {
    const { db, state } = makeDb()
    for (const tema of ['horarios', 'precios', 'citas', 'politicas']) {
      seedCompleteDoc(state, 'acct-1', `vertical:clinic:${tema}`, `doc-${tema}`)
    }
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(result.documents).toBe(4) // gym no estaba sembrado pese a clinic
  })

  it('siembra parcial: completa lo que falta y re-ingesta el doc sin chunks, sin duplicar el completo', async () => {
    const { db, state } = makeDb()
    // 1 doc completo, 1 doc a mitad (sin chunks), 2 ausentes.
    seedCompleteDoc(state, 'acct-1', 'vertical:gym:horarios', 'doc-horarios')
    seedHalfDoc(state, 'acct-1', 'vertical:gym:precios', 'doc-precios')
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    // horarios: completo → salteado (no duplicado). precios: re-ingestado.
    // reservas + politicas: insertados.
    expect(result.reingested).toBe(1)
    expect(result.documents).toBe(2)
    // No duplicó el doc completo: solo 2 inserts nuevos (reservas, politicas).
    expect(state.docInserts.map((d) => d.title).sort()).toEqual([
      'vertical:gym:politicas',
      'vertical:gym:reservas',
    ])
    // El doc a mitad ahora tiene chunks.
    expect(
      state.chunks.some((c) => c.document_id === 'doc-precios'),
    ).toBe(true)
  })

  it('segundo llamado tras siembra parcial → completa sin duplicar los completos', async () => {
    const { db, state } = makeDb()
    // Primer llamado: solo logra el doc de horarios (simulamos insert error
    // para los demás apagándolo tras el primero… en su lugar, pre-sembramos
    // horarios completo y verificamos que el 2do llamado no lo toca).
    seedCompleteDoc(state, 'acct-1', 'vertical:gym:horarios', 'doc-horarios')
    const first = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(first.documents).toBe(3) // precios, reservas, politicas
    const docsAfterFirst = state.docs.length
    expect(docsAfterFirst).toBe(4)

    // Segundo llamado: TODO completo → cero trabajo, cero duplicados.
    const second = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(second.seeded).toBe(false)
    expect(second.documents).toBe(0)
    expect(state.docs.length).toBe(docsAfterFirst) // sin duplicar
  })

  it('sin key de embeddings inserta chunks pending (embedding null), keyword-only', async () => {
    const { db, state } = makeDb()
    h.resolveEmbeddingsConfig.mockResolvedValue({ config: null, corrupt: false })
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'shop',
      nombreNegocio: 'La Tiendita',
    })
    expect(result.seeded).toBe(true)
    expect(result.keywordOnly).toBe(true)
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(state.chunks.length).toBeGreaterThan(0)
    for (const chunk of state.chunks) {
      expect(chunk.embedding).toBeNull() // NULL = pending de índice semántico
    }
  })

  it('embeddings caídos → chunks pending igual (best-effort, sin throw)', async () => {
    const { db, state } = makeDb()
    h.embedTexts.mockRejectedValue(new Error('rate limited'))
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(result.seeded).toBe(true)
    expect(result.keywordOnly).toBe(true)
    expect(state.chunks.length).toBeGreaterThan(0)
    for (const chunk of state.chunks) {
      expect(chunk.embedding).toBeNull()
    }
  })

  it('resuelve {{NOMBRE_NEGOCIO}} y nunca deja el placeholder crudo', async () => {
    const { db, state } = makeDb()
    await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'classes',
      nombreNegocio: 'Estudio Movimiento',
    })
    const all = state.docInserts.map((d) => `${d.title}\n${d.content}`).join('\n')
    expect(all).toContain('Estudio Movimiento')
    expect(all).not.toContain('{{NOMBRE_NEGOCIO}}')
  })

  it('el documento de precios NO inventa: ordena remitir al negocio', async () => {
    const { db, state } = makeDb()
    await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    const precios = state.docInserts.find((d) => String(d.title).includes('precios'))
    expect(precios).toBeDefined()
    expect(String(precios!.content)).toMatch(/no invent/i)
    expect(String(precios!.content)).toMatch(/los define el negocio/i)
  })

  it('las cuatro verticales siembran horarios, precios, reservas/citas/pedidos y políticas', async () => {
    for (const vertical of VERTICALS) {
      const { db, state } = makeDb()
      const result = await seedVerticalKnowledge({
        db,
        accountId: 'acct-1',
        vertical,
        nombreNegocio: 'Negocio Test',
      })
      expect(result.seeded, vertical).toBe(true)
      const temas = state.docInserts.map((d) => String(d.title))
      expect(temas.some((t) => t.includes('horarios')), vertical).toBe(true)
      expect(temas.some((t) => t.includes('precios')), vertical).toBe(true)
      expect(
        temas.some(
          (t) => t.includes('reservas') || t.includes('citas') || t.includes('pedidos'),
        ),
        vertical,
      ).toBe(true)
      expect(temas.some((t) => t.includes('politicas')), vertical).toBe(true)
    }
  })

  it('falla best-effort: error de DB al insertar documentos → no lanza', async () => {
    const { db, state } = makeDb()
    state.docInsertError = { message: 'insert failed', code: '42501' }
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'clinic',
      nombreNegocio: 'Consultorio Sur',
    })
    expect(state.docInserts).toEqual([])
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.seeded).toBe(false)
  })

  it('falla best-effort: error de DB al insertar chunks → no lanza', async () => {
    const { db, state } = makeDb()
    state.chunkInsertError = { message: 'chunk insert failed' }
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym El Barrio',
    })
    expect(result.errors.length).toBeGreaterThan(0)
  })
})

describe('replaceAll de placeholders (K1c item 5)', () => {
  it('gym:horarios tiene 2 apariciones de {{NOMBRE_NEGOCIO}} → ambas resueltas', async () => {
    const { db, state } = makeDb()
    await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'gym',
      nombreNegocio: 'Gym Test',
    })
    const horarios = state.docInserts.find(
      (d) => d.title === 'vertical:gym:horarios',
    )
    expect(horarios).toBeDefined()
    // Cero placeholders crudos…
    expect(horarios!.content).not.toContain('{{NOMBRE_NEGOCIO}}')
    // …y el nombre aparece al menos 2 veces (las 2 apariciones resueltas).
    const apariciones = horarios!.content.match(/Gym Test/g) ?? []
    expect(apariciones.length).toBeGreaterThanOrEqual(2)
  })
})
