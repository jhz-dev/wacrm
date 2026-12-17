import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EmbeddingsConfig } from './types'

const h = vi.hoisted(() => ({ embedTexts: vi.fn() }))
vi.mock('./embeddings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./embeddings')>()
  return {
    ...actual,
    embedTexts: h.embedTexts,
    toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
  }
})

import {
  retrieveKnowledge,
  ingestDocument,
  toKnowledgeVectorLiteral,
  isDocumentStale,
  KNOWLEDGE_VECTOR_DIMS,
} from './knowledge'

const CFG: EmbeddingsConfig = {
  baseUrl: 'https://embeddings.example/v1',
  apiKey: 'sk-x',
  model: 'test-embedding',
  dimensions: 2,
}

interface DocUpdate {
  patch: Record<string, unknown>
  documentId: string
  accountId: string
}

interface FakeState {
  semantic: { id: string; content: string }[]
  fts: { id: string; content: string }[]
  chunkCount: number
  rpcCalls: { name: string; args: Record<string, unknown> }[]
  inserted: Record<string, unknown>[] | null
  deletedIds: string[] | null
  existingChunkIds: string[]
  events: string[]
  insertError: unknown
  docUpdates: DocUpdate[]
}

function makeDb() {
  const state: FakeState = {
    semantic: [],
    fts: [],
    chunkCount: 5, // account has a non-empty KB by default
    rpcCalls: [],
    inserted: null,
    deletedIds: null,
    existingChunkIds: ['old-1', 'old-2'],
    events: [],
    insertError: null,
    docUpdates: [],
  }
  const db = {
    rpc: (name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push({ name, args })
      if (name === 'match_ai_knowledge_semantic')
        return Promise.resolve({ data: state.semantic, error: null })
      if (name === 'match_ai_knowledge_fts')
        return Promise.resolve({ data: state.fts, error: null })
      return Promise.resolve({ data: null, error: null })
    },
    from: (table: string) => {
      if (table === 'ai_knowledge_documents') {
        return {
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, documentId: string) => ({
              eq: (_col2: string, accountId: string) => {
                state.events.push('doc-update')
                state.docUpdates.push({ patch, documentId, accountId })
                return Promise.resolve({ error: null })
              },
            }),
          }),
        }
      }
      return {
        // retrieveKnowledge's empty-KB count guard.
        select: () => ({
          eq: () => {
            state.events.push('list')
            return Promise.resolve({
              count: state.chunkCount,
              data: state.existingChunkIds.map((id) => ({ id })),
              error: null,
            })
          },
        }),
        delete: () => ({
          in: (_col: string, ids: string[]) => {
            state.events.push('delete')
            state.deletedIds = [...(state.deletedIds ?? []), ...ids]
            return Promise.resolve({ error: null })
          },
        }),
        insert: (rows: Record<string, unknown>[]) => {
          state.events.push('insert')
          if (state.insertError) return Promise.resolve({ error: state.insertError })
          state.inserted = rows
          return Promise.resolve({ error: null })
        },
      }
    },
  }
  return { db: db as unknown as SupabaseClient, state }
}

beforeEach(() => {
  h.embedTexts.mockReset()
  h.embedTexts.mockImplementation(async (_cfg: EmbeddingsConfig, inputs: string[]) =>
    inputs.map((_, i) => [i + 1, i + 2]),
  )
})

describe('toKnowledgeVectorLiteral', () => {
  it('zero-pads shorter vectors to the 4096 column dimension', () => {
    const literal = toKnowledgeVectorLiteral([0.5, -0.5])
    const values = JSON.parse(literal) as number[]
    expect(values).toHaveLength(KNOWLEDGE_VECTOR_DIMS)
    expect(values.slice(0, 2)).toEqual([0.5, -0.5])
    expect(values.slice(2).every((v) => v === 0)).toBe(true)
  })

  it('keeps 4096-dim vectors unchanged', () => {
    const vec = new Array<number>(KNOWLEDGE_VECTOR_DIMS).fill(0.1)
    expect(toKnowledgeVectorLiteral(vec)).toBe(`[${vec.join(',')}]`)
  })

  it('rejects vectors larger than the column dimension', () => {
    const vec = new Array<number>(KNOWLEDGE_VECTOR_DIMS + 1).fill(0.1)
    expect(() => toKnowledgeVectorLiteral(vec)).toThrow(/4096/)
  })
})

describe('isDocumentStale', () => {
  it('is stale on model or dimension mismatch, fresh when they match', () => {
    expect(isDocumentStale({ embedding_model: CFG.model, embedding_dims: 2 }, CFG)).toBe(false)
    expect(isDocumentStale({ embedding_model: 'old', embedding_dims: 2 }, CFG)).toBe(true)
    expect(isDocumentStale({ embedding_model: CFG.model, embedding_dims: 1536 }, CFG)).toBe(true)
    expect(isDocumentStale({ embedding_model: null, embedding_dims: null }, CFG)).toBe(true)
  })
})

describe('retrieveKnowledge', () => {
  it('returns [] for an empty query without touching the DB', async () => {
    const { db, state } = makeDb()
    expect(await retrieveKnowledge(db, 'acct', { embeddings: null }, '  ')).toEqual([])
    expect(state.rpcCalls).toEqual([])
  })

  it('short-circuits (no embed, no RPC) when the KB is empty', async () => {
    const { db, state } = makeDb()
    state.chunkCount = 0
    const out = await retrieveKnowledge(db, 'acct', { embeddings: CFG }, 'q')
    expect(out).toEqual([])
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(state.rpcCalls).toEqual([])
  })

  it('uses lexical FTS only when there is no embeddings config', async () => {
    const { db, state } = makeDb()
    state.fts = [{ id: 'f1', content: 'F1' }]
    const out = await retrieveKnowledge(db, 'acct', { embeddings: null }, 'q')
    expect(out).toEqual(['F1'])
    expect(state.rpcCalls.map((c) => c.name)).toEqual(['match_ai_knowledge_fts'])
    expect(h.embedTexts).not.toHaveBeenCalled()
  })

  it('uses semantic search with the configured provider (literal padded to 4096)', async () => {
    const { db, state } = makeDb()
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
      { id: 's3', content: 'S3' },
    ]
    const out = await retrieveKnowledge(db, 'acct', { embeddings: CFG }, 'q', 3)
    expect(out).toEqual(['S1', 'S2', 'S3'])
    expect(h.embedTexts).toHaveBeenCalledTimes(1)
    expect(h.embedTexts).toHaveBeenCalledWith(CFG, ['q'], { accountId: 'acct' })
    expect(state.rpcCalls.map((c) => c.name)).toEqual(['match_ai_knowledge_semantic'])
    const literal = state.rpcCalls[0].args.p_query_embedding as string
    expect(JSON.parse(literal)).toHaveLength(KNOWLEDGE_VECTOR_DIMS)
    expect(state.rpcCalls[0].args.p_account_id).toBe('acct')
  })

  it('falls back to lexical FTS when the embeddings call fails', async () => {
    const { db, state } = makeDb()
    h.embedTexts.mockRejectedValueOnce(new Error('provider down'))
    state.fts = [{ id: 'f1', content: 'F1' }]
    const out = await retrieveKnowledge(db, 'acct', { embeddings: CFG }, 'q')
    expect(out).toEqual(['F1'])
    expect(state.rpcCalls.map((c) => c.name)).toEqual(['match_ai_knowledge_fts'])
  })

  it('excludes needs_review documents until approved active (RPC contract from migration 088)', async () => {
    const docs = [
      {
        id: 'c1',
        documentId: 'd1',
        status: 'needs_review' as 'needs_review' | 'active',
        content: 'Corte $25.000',
      },
    ]
    const db = {
      from: () => ({
        select: () => ({
          eq: () =>
            Promise.resolve({
              count: docs.length,
              data: [],
              error: null,
            }),
        }),
      }),
      rpc: async () => ({
        data: docs
          .filter((d) => d.status === 'active')
          .map((d) => ({ id: d.id, content: d.content })),
        error: null,
      }),
    } as unknown as SupabaseClient

    // needs_review → excluded from retrieval.
    expect(await retrieveKnowledge(db, 'acct', { embeddings: null }, 'Corte')).toEqual([])
    // PATCH /api/ai/knowledge/[id] { status: 'active' } → now retrievable.
    docs[0].status = 'active'
    expect(await retrieveKnowledge(db, 'acct', { embeddings: null }, 'Corte')).toEqual([
      'Corte $25.000',
    ])
  })

  it('tops up with FTS and dedupes when semantic is short', async () => {
    const { db, state } = makeDb()
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
    ]
    state.fts = [
      { id: 's2', content: 'S2-dup' }, // dedup by id
      { id: 'f1', content: 'F1' },
    ]
    const out = await retrieveKnowledge(db, 'acct', { embeddings: CFG }, 'q', 3)
    expect(out).toEqual(['S1', 'S2', 'F1'])
    expect(state.rpcCalls.map((c) => c.name)).toEqual([
      'match_ai_knowledge_semantic',
      'match_ai_knowledge_fts',
    ])
  })
})

describe('ingestDocument', () => {
  it('embeds chunks when a config is present and records doc metadata', async () => {
    const { db, state } = makeDb()
    const result = await ingestDocument(db, 'acct', { embeddings: CFG }, 'doc-1', 'hello world')
    expect(result).toEqual({ keywordOnly: false, embedError: null })
    expect(h.embedTexts).toHaveBeenCalledTimes(1)
    expect(h.embedTexts).toHaveBeenCalledWith(CFG, ['hello world'], { accountId: 'acct' })
    expect(state.deletedIds).toEqual(['old-1', 'old-2'])
    expect(state.inserted).toHaveLength(1)
    expect(state.inserted![0].embedding).toBe(toKnowledgeVectorLiteral([1, 2]))
    expect(state.inserted![0].account_id).toBe('acct')
    expect(state.docUpdates).toEqual([
      {
        patch: { embedding_model: CFG.model, embedding_dims: CFG.dimensions },
        documentId: 'doc-1',
        accountId: 'acct',
      },
    ])
  })

  it('stores chunks without embeddings when there is no config and clears metadata', async () => {
    const { db, state } = makeDb()
    await ingestDocument(db, 'acct', { embeddings: null }, 'doc-1', 'hello world')
    expect(h.embedTexts).not.toHaveBeenCalled()
    expect(state.inserted![0].embedding).toBeNull()
    expect(state.docUpdates[0].patch).toEqual({
      embedding_model: null,
      embedding_dims: null,
    })
  })

  it('deletes existing chunks and inserts nothing for empty content', async () => {
    const { db, state } = makeDb()
    await ingestDocument(db, 'acct', { embeddings: CFG }, 'doc-1', '   ')
    expect(state.deletedIds).toEqual(['old-1', 'old-2'])
    expect(state.inserted).toBeNull()
    expect(h.embedTexts).not.toHaveBeenCalled()
  })

  it('reports keyword-only success when embedding fails and clears metadata', async () => {
    const { db, state } = makeDb()
    const embedError = new Error('rate limited')
    h.embedTexts.mockRejectedValueOnce(embedError)
    const result = await ingestDocument(db, 'acct', { embeddings: CFG }, 'doc-1', 'hello world')
    expect(result).toEqual({ keywordOnly: true, embedError })
    // Chunks were inserted (lexical search works) despite the embed failure…
    expect(state.inserted).toHaveLength(1)
    expect(state.inserted![0].embedding).toBeNull()
    expect(state.docUpdates[0].patch).toEqual({
      embedding_model: null,
      embedding_dims: null,
    })
  })

  it('keeps the existing chunks until the embed has finished', async () => {
    const { db, state } = makeDb()
    h.embedTexts.mockImplementationOnce(async () => {
      expect(state.events).toEqual([])
      throw new Error('timeout')
    })
    await ingestDocument(db, 'acct', { embeddings: CFG }, 'doc-1', 'hello world')
    expect(state.events).toEqual(['list', 'insert', 'delete', 'doc-update'])
  })

  it('keeps the existing chunks when the insert fails', async () => {
    const { db, state } = makeDb()
    state.insertError = new Error('insert failed')
    await expect(
      ingestDocument(db, 'acct', { embeddings: null }, 'doc-1', 'hello world'),
    ).rejects.toThrow('insert failed')
    expect(state.deletedIds).toBeNull()
  })

  it('deletes previous chunks in batches', async () => {
    const { db, state } = makeDb()
    state.existingChunkIds = Array.from({ length: 250 }, (_, i) => `old-${i}`)
    await ingestDocument(db, 'acct', { embeddings: null }, 'doc-1', 'hello world')
    expect(state.events.filter((e) => e === 'delete')).toHaveLength(3)
    expect(state.deletedIds).toHaveLength(250)
  })
})
