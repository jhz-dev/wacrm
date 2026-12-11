/**
 * seedVerticalKnowledge (T4.5 K1): siembra la knowledge base inicial de
 * una vertical (FAQs en ES) REUSANDO el pipeline de ingesta existente
 * (ingestDocument → chunkText + embedTexts). Contrato:
 *
 *  - Idempotente por (account_id, vertical): los documentos siembra se
 *    marcan con el prefijo de título `vertical:<slug>:`; si ya existe
 *    alguno, no se inserta nada.
 *  - Best-effort: NUNCA lanza. Sin key de embeddings (o embed fallido)
 *    los chunks quedan con embedding NULL — "pending" de índice
 *    semántico (no hay columna de estado; NULL ES el estado pending) —
 *    y la búsqueda léxica (FTS 'simple') funciona desde ya.
 *  - Placeholders {{NOMBRE_NEGOCIO}} resueltos antes de insertar.
 *
 * Embeddings mockeados (como knowledge.test.ts) y fake-db en memoria.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  embedTexts: vi.fn(),
  loadEmbeddingsKey: vi.fn(),
}))
vi.mock('./embeddings', () => ({
  embedTexts: h.embedTexts,
  toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
}))
vi.mock('./config', () => ({ loadEmbeddingsKey: h.loadEmbeddingsKey }))

import { seedVerticalKnowledge, VERTICALS } from './vertical-knowledge'

interface FakeState {
  existingDocCount: number
  docInserts: Record<string, unknown>[]
  chunkInserts: Record<string, unknown>[]
  docInsertError: unknown
  chunkInsertError: unknown
}

function makeDb() {
  const state: FakeState = {
    existingDocCount: 0,
    docInserts: [],
    chunkInserts: [],
    docInsertError: null,
    chunkInsertError: null,
  }
  let docSeq = 0
  const db = {
    from: (table: string) => {
      if (table === 'ai_knowledge_documents') {
        return {
          // Idempotency probe: .select('id', {count,head}).eq().like()
          select: () => ({
            eq: () => ({
              like: () =>
                Promise.resolve({
                  data: null,
                  count: state.existingDocCount,
                  error: null,
                }),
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
            const id = `doc-${++docSeq}`
            state.docInserts.push({ ...row, id })
            return {
              select: () => ({
                single: () => Promise.resolve({ data: { id }, error: null }),
              }),
            }
          },
        }
      }
      // ai_knowledge_chunks (driven by the REAL ingestDocument)
      const chain = {
        select: () => chain,
        eq: () => Promise.resolve({ data: [], error: null }),
        insert: (rows: Record<string, unknown>[]) => {
          if (state.chunkInsertError) {
            return Promise.resolve({ error: state.chunkInsertError })
          }
          state.chunkInserts.push(...rows)
          return Promise.resolve({ error: null })
        },
        delete: () => ({ in: () => Promise.resolve({ error: null }) }),
      }
      return chain
    },
  }
  return { db: db as unknown as SupabaseClient, state }
}

beforeEach(() => {
  h.embedTexts.mockReset()
  h.embedTexts.mockImplementation(async (_key: string, inputs: string[]) =>
    inputs.map((_, i) => [i, i]),
  )
  h.loadEmbeddingsKey.mockReset()
  h.loadEmbeddingsKey.mockResolvedValue({ key: 'sk-emb', corrupt: false })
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
    // Todas las filas llevan account_id y el marcador de idempotencia.
    for (const doc of state.docInserts) {
      expect(doc.account_id).toBe('acct-1')
      expect(String(doc.title)).toMatch(/^vertical:gym:/)
    }
    expect(state.chunkInserts.length).toBeGreaterThan(0)
    expect(state.chunkInserts[0].embedding).not.toBeNull()
    expect(state.chunkInserts[0].account_id).toBe('acct-1')
    // Con key presente, TODO queda embeddado (no pending).
    expect(result.keywordOnly).toBe(false)
  })

  it('es idempotente por (account_id, vertical): ya sembrado → no inserta nada', async () => {
    const { db, state } = makeDb()
    state.existingDocCount = 3
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'clinic',
      nombreNegocio: 'Consultorio Sur',
    })
    expect(result.seeded).toBe(false)
    expect(result.documents).toBe(0)
    expect(state.docInserts).toEqual([])
    expect(state.chunkInserts).toEqual([])
    expect(h.embedTexts).not.toHaveBeenCalled()
  })

  it('sin key de embeddings inserta chunks pending (embedding null), keyword-only, sin lanzar', async () => {
    const { db, state } = makeDb()
    h.loadEmbeddingsKey.mockResolvedValue({ key: null, corrupt: false })
    const result = await seedVerticalKnowledge({
      db,
      accountId: 'acct-1',
      vertical: 'shop',
      nombreNegocio: 'La Tiendita',
    })
    expect(result.seeded).toBe(true)
    expect(result.keywordOnly).toBe(true)
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(state.chunkInserts.length).toBeGreaterThan(0)
    for (const chunk of state.chunkInserts) {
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
    expect(state.chunkInserts.length).toBeGreaterThan(0)
    for (const chunk of state.chunkInserts) {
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
    const all = state.docInserts
      .map((d) => `${d.title}\n${d.content}`)
      .join('\n')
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
    const precios = state.docInserts.find((d) =>
      String(d.title).includes('precios'),
    )
    expect(precios).toBeDefined()
    expect(String(precios!.content)).toMatch(/no invent/i)
    expect(String(precios!.content)).toMatch(/los define el negocio/i)
  })

  it('las cuatro verticales siembran horarios, precios, reservas/citas y políticas', async () => {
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
        temas.some((t) => t.includes('reservas') || t.includes('citas') || t.includes('pedidos')),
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
