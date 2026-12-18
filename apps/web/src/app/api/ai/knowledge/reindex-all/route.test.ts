import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const SECRET = 'cron-secret-test'

interface DocRow {
  id: string
  account_id: string
  content: string
  embedding_model: string | null
  embedding_dims: number | null
}

const h = vi.hoisted(() => ({
  docs: [] as DocRow[],
  admin: null as unknown,
  configs: new Map<
    string,
    { config: Record<string, unknown> | null; corrupt: boolean }
  >(),
  resolveConfig: vi.fn(),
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

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => h.admin,
}))

vi.mock('@/lib/ai/config', () => ({
  resolveEmbeddingsConfig: h.resolveConfig,
}))

vi.mock('@/lib/ai/knowledge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/knowledge')>()
  return { ...actual, ingestDocument: h.ingest }
})

import { POST } from './route'

const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const A3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const A4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const D1 = '11111111-1111-4111-8111-111111111111'
const D2 = '22222222-2222-4222-8222-222222222222'
const D3 = '33333333-3333-4333-8333-333333333333'
const D4 = '44444444-4444-4444-8444-444444444444'
const D5 = '55555555-5555-4555-8555-555555555555'

const EMB = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-embed-test',
  model: 'text-embedding-3-small',
  dimensions: 1536,
}

function makeAdmin() {
  return {
    from: (table: string) => {
      expect(table).toBe('ai_knowledge_documents')
      let cursorExpr: string | null = null
      let limitN = Number.POSITIVE_INFINITY
      const execute = () => {
        let rows = h.docs.slice()
        if (cursorExpr) {
          const m =
            /^account_id\.gt\.([0-9a-f-]+),and\(account_id\.eq\.([0-9a-f-]+),id\.gt\.([0-9a-f-]+)\)$/i.exec(
              cursorExpr,
            )
          expect(m).not.toBeNull()
          const a = m![1]
          const d = m![3]
          rows = rows.filter(
            (r) =>
              r.account_id > a ||
              (r.account_id === a && r.id > d),
          )
        }
        rows.sort((x, y) =>
          x.account_id === y.account_id
            ? x.id.localeCompare(y.id)
            : x.account_id.localeCompare(y.account_id),
        )
        return { data: rows.slice(0, limitN), error: null }
      }
      const chain = {
        select: () => chain,
        order: () => chain,
        or: (expr: string) => {
          cursorExpr = expr
          return chain
        },
        limit: (n: number) => {
          limitN = n
          return chain
        },
        then: (resolve: (r: unknown) => unknown) =>
          Promise.resolve(execute()).then(resolve),
      }
      return chain
    },
  }
}

function doc(
  account_id: string,
  id: string,
  overrides: Partial<DocRow> = {},
): DocRow {
  return {
    id,
    account_id,
    content: `CONTENIDO-PRIVADO-${id}`,
    embedding_model: 'qwen3-embedding',
    embedding_dims: 4096,
    ...overrides,
  }
}

function postRecent(opts: {
  body?: Record<string, unknown>
  query?: string
  secret?: string | null
} = {}) {
  const headers: Record<string, string> = {}
  if (opts.secret !== null) {
    headers['x-cron-secret'] = opts.secret ?? SECRET
  }
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const qs = opts.query ? `?${opts.query}` : ''
  return POST(
    new Request(`http://t/api/ai/knowledge/reindex-all${qs}`, {
      method: 'POST',
      headers,
      body,
    }),
  ) as unknown as Promise<{
    status: number
    body: {
      success?: boolean
      dry_run?: boolean
      accounts?: number
      processed?: number
      documents?: number
      reindexed?: number
      failed?: string[]
      keyword_only?: string[]
      skipped_accounts?: { account_id: string; reason: string }[]
      remaining?: number
      next_cursor?: string | null
      error?: string
    }
  }>
}

beforeEach(() => {
  vi.stubEnv('AUTOMATION_CRON_SECRET', SECRET)
  h.docs = []
  h.admin = makeAdmin()
  h.configs = new Map([
    [A1, { config: EMB, corrupt: false }],
    [A2, { config: EMB, corrupt: false }],
    [A3, { config: null, corrupt: true }],
    [A4, { config: null, corrupt: false }],
  ])
  h.resolveConfig.mockReset()
  h.resolveConfig.mockImplementation(
    async (_db: unknown, accountId: string) =>
      h.configs.get(accountId) ?? { config: null, corrupt: false },
  )
  h.ingest.mockReset()
  h.ingest.mockResolvedValue({ keywordOnly: false, embedError: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('POST /api/ai/knowledge/reindex-all — auth', () => {
  it('returns 503 when AUTOMATION_CRON_SECRET is not configured', async () => {
    vi.stubEnv('AUTOMATION_CRON_SECRET', '')
    const res = await postRecent()
    expect(res.status).toBe(503)
    expect(h.ingest).not.toHaveBeenCalled()
  })

  it('returns 401 on a wrong/missing secret with constant-time comparison', async () => {
    expect((await postRecent({ secret: 'wrong' })).status).toBe(401)
    expect((await postRecent({ secret: null })).status).toBe(401)
    expect(h.ingest).not.toHaveBeenCalled()
  })

  it('accepts the matching x-cron-secret header', async () => {
    const res = await postRecent()
    expect(res.status).toBe(200)
  })

  it('prefers AI_REINDEX_CRON_SECRET over AUTOMATION_CRON_SECRET', async () => {
    vi.stubEnv('AI_REINDEX_CRON_SECRET', 'reindex-only')
    expect((await postRecent({ secret: 'reindex-only' })).status).toBe(200)
    expect((await postRecent()).status).toBe(401)
  })
})

describe('POST /api/ai/knowledge/reindex-all — stale selection and tenant safety', () => {
  it('reindexes stale docs with each account config, skips fresh docs and unusable accounts', async () => {
    h.docs = [
      doc(A1, D1), // stale qwen3 4096
      doc(A1, D2, {
        embedding_model: 'text-embedding-3-small',
        embedding_dims: 1536,
      }), // fresh
      doc(A2, D3, { embedding_model: null, embedding_dims: null }), // stale
      doc(A3, D4), // account corrupt key
      doc(A4, D5), // account without embeddings config
    ]

    const res = await postRecent()
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      success: true,
      dry_run: false,
      accounts: 2,
      documents: 2,
      processed: 2,
      reindexed: 2,
      failed: [],
      keyword_only: [],
      remaining: 0,
      next_cursor: null,
    })
    expect(res.body.skipped_accounts).toEqual(
      expect.arrayContaining([
        { account_id: A3, reason: 'corrupt_key' },
        { account_id: A4, reason: 'not_configured' },
      ]),
    )
    expect(h.ingest).toHaveBeenCalledTimes(2)
    expect(h.ingest).toHaveBeenNthCalledWith(
      1,
      h.admin,
      A1,
      { embeddings: EMB },
      D1,
      `CONTENIDO-PRIVADO-${D1}`,
    )
    expect(h.ingest).toHaveBeenNthCalledWith(
      2,
      h.admin,
      A2,
      { embeddings: EMB },
      D3,
      `CONTENIDO-PRIVADO-${D3}`,
    )
    expect(h.resolveConfig).toHaveBeenCalledWith(h.admin, A1)
    expect(h.resolveConfig).toHaveBeenCalledWith(h.admin, A2)
  })
})

describe('POST /api/ai/knowledge/reindex-all — batching and cursor resume', () => {
  it('processes bounded batches, reports remaining, and resumes idempotently via next_cursor', async () => {
    h.docs = [
      doc(A1, D1),
      doc(A2, D2),
      doc(A3, D3),
    ]
    h.configs.set(A3, { config: EMB, corrupt: false })

    const first = await postRecent({ body: { limit: 1 } })
    expect(first.body).toMatchObject({
      documents: 1,
      reindexed: 1,
      remaining: 2,
    })
    expect(typeof first.body.next_cursor).toBe('string')
    const processedIds: string[] = []
    processedIds.push(h.ingest.mock.calls[0][3] as string)

    const second = await postRecent({
      query: `cursor=${encodeURIComponent(first.body.next_cursor!)}&limit=1`,
    })
    expect(second.body).toMatchObject({
      documents: 1,
      reindexed: 1,
      remaining: 1,
    })
    processedIds.push(h.ingest.mock.calls[1][3] as string)

    const third = await postRecent({
      body: { cursor: second.body.next_cursor, limit: 1 },
    })
    expect(third.body).toMatchObject({
      documents: 1,
      reindexed: 1,
      remaining: 0,
      next_cursor: null,
    })
    processedIds.push(h.ingest.mock.calls[2][3] as string)
    expect(processedIds).toEqual([D1, D2, D3])

    // A further call after reaching the end is a no-op.
    const endCursor = Buffer.from(
      JSON.stringify({ a: A3, d: D3 }),
    ).toString('base64url')
    const after = await postRecent({
      body: { cursor: endCursor },
    })
    expect(after.body).toMatchObject({
      documents: 0,
      reindexed: 0,
      remaining: 0,
      next_cursor: null,
    })
  })

  it('rejects an invalid cursor with 400', async () => {
    const res = await postRecent({ body: { cursor: 'not-a-cursor' } })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid cursor')
    expect(h.ingest).not.toHaveBeenCalled()
  })
})

describe('POST /api/ai/knowledge/reindex-all — failures and dry_run', () => {
  it('continues past failures/keyword-only docs and logs without content or keys', async () => {
    h.docs = [doc(A1, D1), doc(A1, D2), doc(A2, D3)]
    h.ingest.mockImplementation(async (_db: unknown, _acct: string, _cfg: unknown, id: string) => {
      if (id === D1) throw new Error('provider exploded')
      if (id === D2) return { keywordOnly: true, embedError: new Error('rate') }
      return { keywordOnly: false, embedError: null }
    })

    const res = await postRecent()
    expect(res.body).toMatchObject({
      success: false,
      documents: 3,
      reindexed: 2,
      failed: [D1],
      keyword_only: [D2],
    })
    expect(h.ingest).toHaveBeenCalledTimes(3)
    const logged = vi
      .mocked(console.error)
      .mock.calls.flat()
      .map(String)
      .join('\n')
    expect(logged).not.toContain('CONTENIDO-PRIVADO')
    expect(logged).not.toContain('sk-embed-test')
  })

  it('dry_run selects stale docs without calling ingest', async () => {
    h.docs = [doc(A1, D1), doc(A2, D2)]
    const res = await postRecent({ body: { limit: 1, dry_run: true } })
    expect(res.body).toMatchObject({
      dry_run: true,
      documents: 1,
      reindexed: 0,
      remaining: 1,
    })
    expect(h.ingest).not.toHaveBeenCalled()
  })
})
