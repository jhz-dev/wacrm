import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  docs: [] as {
    id: string
    title: string
    updated_at: string
    embedding_model: string | null
    embedding_dims: number | null
    source?: string
    source_ref?: string | null
    status?: string
    reviewed_at?: string | null
  }[],
  embeddings: null as Record<string, unknown> | null,
  corrupt: false,
  ingest: vi.fn(),
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

type Chain = {
  select: () => Chain
  eq: () => Chain
  order: () => Promise<{ data: unknown; error: null }>
  insert: (row: Record<string, unknown>) => {
    select: () => { single: () => Promise<{ data: { id: string }; error: null }> }
  }
}

function fakeSupabase() {
  const chain: Chain = {
    select: () => chain,
    eq: () => chain,
    order: async () => ({ data: h.docs, error: null }),
    insert: (row: Record<string, unknown>) => {
      h.docs.push({
        id: 'doc-new',
        title: String(row.title),
        updated_at: '',
        embedding_model: null,
        embedding_dims: null,
        source: String(row.source ?? 'manual'),
        source_ref: null,
        status: String(row.status ?? 'active'),
        reviewed_at: null,
      })
      return {
        select: () => ({
          single: async () => ({ data: { id: 'doc-new' }, error: null }),
        }),
      }
    },
  }
  return { from: () => chain }
}

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: fakeSupabase(),
  }),
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: fakeSupabase(),
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/ai/config', () => ({
  resolveEmbeddingsConfig: async () => ({
    config: h.embeddings,
    corrupt: h.corrupt,
  }),
}))

vi.mock('@/lib/ai/knowledge', () => ({
  ingestDocument: h.ingest,
  isDocumentStale: (
    doc: { embedding_model: string | null; embedding_dims: number | null },
    cfg: { model: string; dimensions: number },
  ) =>
    doc.embedding_model !== cfg.model || doc.embedding_dims !== cfg.dimensions,
}))

import { GET, POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function get() {
  return GET() as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/knowledge', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

const EMBEDDINGS = {
  baseUrl: 'https://api.nan.builders/v1',
  apiKey: 'sk-embed',
  model: 'qwen3-embedding',
  dimensions: 4096,
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.embeddings = EMBEDDINGS
  h.corrupt = false
  h.docs = []
  h.ingest.mockReset()
  h.ingest.mockResolvedValue({ keywordOnly: false, embedError: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('GET /api/ai/knowledge', () => {
  it('flags documents embedded with an older model/dimension as stale', async () => {
    h.docs = [
      {
        id: 'fresh',
        title: 'Fresh',
        updated_at: '2026-01-01',
        embedding_model: EMBEDDINGS.model,
        embedding_dims: EMBEDDINGS.dimensions,
      },
      {
        id: 'stale',
        title: 'Stale',
        updated_at: '2026-01-01',
        embedding_model: 'text-embedding-3-small',
        embedding_dims: 1536,
      },
    ]
    const res = await get()
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.embeddings_configured).toBe(true)
    expect(res.body.stale_document_ids).toEqual(['stale'])
  })

  it('returns source/status/reviewed_at metadata for the UI', async () => {
    h.docs = [
      {
        id: 'doc-1',
        title: 'Precios',
        updated_at: '2026-01-01',
        embedding_model: null,
        embedding_dims: null,
        source: 'onboarding_qa',
        source_ref: 'qa:prices',
        status: 'needs_review',
        reviewed_at: null,
      },
    ]
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.body.documents).toEqual([
      expect.objectContaining({
        id: 'doc-1',
        source: 'onboarding_qa',
        source_ref: 'qa:prices',
        status: 'needs_review',
        reviewed_at: null,
      }),
    ])
  })

  it('reports no stale docs when embeddings are not configured', async () => {
    h.embeddings = null
    h.docs = [
      {
        id: 'doc-1',
        title: 'Doc',
        updated_at: '2026-01-01',
        embedding_model: 'old',
        embedding_dims: 1536,
      },
    ]
    const res = await get()
    expect(res.body.embeddings_configured).toBe(false)
    expect(res.body.stale_document_ids).toEqual([])
  })
})

describe('POST /api/ai/knowledge', () => {
  it('ingests with the resolved embeddings config under the session account', async () => {
    const res = await post({ title: 'FAQ', content: 'Horario 9 a 5' })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(h.docs[0]).toMatchObject({ source: 'manual', status: 'active' })
    expect(h.ingest).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      { embeddings: EMBEDDINGS },
      'doc-new',
      'Horario 9 a 5',
    )
  })

  it('reports keyword-only when the stored embeddings key is corrupt', async () => {
    h.corrupt = true
    h.embeddings = null
    const res = await post({ title: 'FAQ', content: 'Horario 9 a 5' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, id: 'doc-new' })
    expect(res.body.warning).toBeTruthy()
  })
})
