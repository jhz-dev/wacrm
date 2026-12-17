import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  deliverable: true,
  pinnedFetch: vi.fn(),
  blockedError: false,
}))

vi.mock('@/lib/webhooks/ssrf', () => ({
  isDeliverableUrl: vi.fn(async () => h.deliverable),
}))
vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: h.pinnedFetch,
  isBlockedDestinationError: () => h.blockedError,
}))

import { embedTexts, toVectorLiteral } from './embeddings'
import { AiError, type EmbeddingsConfig } from './types'
import { __resetCircuitBreakerForTests } from './resilience'

const CFG: EmbeddingsConfig = {
  baseUrl: 'https://embeddings.example/v1',
  apiKey: 'sk-x',
  model: 'qwen3-embedding',
  dimensions: 2,
}

function okEmbeddings(count: number, shuffle = false, dims = 2): Response {
  const rows = Array.from({ length: count }, (_, i) => ({
    embedding: Array.from({ length: dims }, (_, d) => i + d),
    index: i,
  }))
  if (shuffle) rows.reverse()
  return {
    ok: true,
    status: 200,
    json: async () => ({ data: rows }),
  } as unknown as Response
}

beforeEach(() => {
  __resetCircuitBreakerForTests()
  h.deliverable = true
  h.blockedError = false
  h.pinnedFetch.mockReset()
})
afterEach(() => {
  __resetCircuitBreakerForTests()
  vi.unstubAllEnvs()
})

describe('toVectorLiteral', () => {
  it('formats a pgvector literal', () => {
    expect(toVectorLiteral([0.1, 0.2, 0.3])).toBe('[0.1,0.2,0.3]')
  })
})

describe('embedTexts', () => {
  it('returns [] and makes no request for empty input', async () => {
    expect(await embedTexts(CFG, [])).toEqual([])
    expect(h.pinnedFetch).not.toHaveBeenCalled()
  })

  it('posts to the configured base URL/model and sends the key', async () => {
    h.pinnedFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n)
    })

    const out = await embedTexts(CFG, ['a', 'b', 'c'])
    expect(out).toHaveLength(3)
    expect(h.pinnedFetch).toHaveBeenCalledTimes(1)
    const [url, opts] = h.pinnedFetch.mock.calls[0]
    expect(url).toBe('https://embeddings.example/v1/embeddings')
    const init = opts as unknown as {
      headers: Record<string, string>
      body: string
      redirect: string
    }
    expect(init.headers.Authorization).toBe('Bearer sk-x')
    expect(init.redirect).toBe('manual')
    const body = JSON.parse(init.body) as Record<string, unknown>
    expect(body.model).toBe('qwen3-embedding')
    expect(body.input).toEqual(['a', 'b', 'c'])
    // `dimensions` is validated client-side, not forced onto gateways.
    expect(body).not.toHaveProperty('dimensions')
  })

  it('splits large inputs into multiple batches', async () => {
    h.pinnedFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n)
    })

    const inputs = Array.from({ length: 100 }, (_, i) => `t${i}`)
    const out = await embedTexts(CFG, inputs)
    expect(out).toHaveLength(100)
    expect(h.pinnedFetch).toHaveBeenCalledTimes(2) // 96 + 4
  })

  it('reorders by index when the provider returns them shuffled', async () => {
    h.pinnedFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n, true)
    })
    const out = await embedTexts(CFG, ['a', 'b', 'c'])
    expect(out[0]).toEqual([0, 1]) // index 0 first despite shuffle
    expect(out[2]).toEqual([2, 3])
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    h.pinnedFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: { message: 'bad key' } }),
    } as unknown as Response)
    await expect(embedTexts(CFG, ['a'])).rejects.toMatchObject({
      code: 'invalid_key',
    })
  })

  it('throws embeddings_dim_mismatch when the provider returns wrong dimensions', async () => {
    h.pinnedFetch.mockResolvedValue(okEmbeddings(1, false, 3))
    await expect(embedTexts(CFG, ['a'])).rejects.toMatchObject({
      code: 'embeddings_dim_mismatch',
      status: 502,
    })
  })

  it('throws when the provider omits result indices', async () => {
    h.pinnedFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ embedding: [0.1] }, { embedding: [0.2] }] }),
    } as unknown as Response)
    await expect(embedTexts(CFG, ['a', 'b'])).rejects.toBeInstanceOf(AiError)
  })

  it('throws on a malformed response (count mismatch)', async () => {
    h.pinnedFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    } as unknown as Response)
    await expect(embedTexts(CFG, ['a', 'b'])).rejects.toBeInstanceOf(AiError)
  })

  it('blocks non-public destinations via the SSRF guard', async () => {
    h.deliverable = false
    await expect(embedTexts(CFG, ['a'])).rejects.toMatchObject({
      code: 'blocked_url',
      status: 400,
    })
    expect(h.pinnedFetch).not.toHaveBeenCalled()
  })

  it('rejects an invalid base URL', async () => {
    await expect(
      embedTexts({ ...CFG, baseUrl: 'not a url' }, ['a']),
    ).rejects.toMatchObject({ code: 'invalid_base_url' })
    expect(h.pinnedFetch).not.toHaveBeenCalled()
  })

  it('maps pinned fetch blocked destinations to blocked_url', async () => {
    h.pinnedFetch.mockRejectedValue(new Error('blocked'))
    h.blockedError = true
    await expect(embedTexts(CFG, ['a'])).rejects.toMatchObject({
      code: 'blocked_url',
    })
  })

  it('maps network failures to a typed AiError', async () => {
    h.pinnedFetch.mockRejectedValue(new Error('socket hang up'))
    await expect(embedTexts(CFG, ['a'])).rejects.toMatchObject({
      code: 'network_error',
    })
  })
})

describe('embedTexts — OpenRouter routing & fallback', () => {
  const PRIMARY: EmbeddingsConfig = {
    baseUrl: 'https://embeddings.example/v1',
    apiKey: 'sk-primary',
    model: 'text-embedding-3-small',
    dimensions: 2,
    fallback: {
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-fallback',
      model: 'openai/text-embedding-3-small',
      dimensions: 2,
    },
  }

  it('sends ZDR provider routing to OpenRouter embeddings hosts only', async () => {
    h.pinnedFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
      const n = JSON.parse(opts.body).input.length
      return okEmbeddings(n)
    })
    await embedTexts(
      {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'or-key',
        model: 'openai/text-embedding-3-small',
        dimensions: 2,
      },
      ['a'],
    )
    const body = JSON.parse(
      (h.pinnedFetch.mock.calls[0][1] as unknown as { body: string }).body,
    ) as Record<string, unknown>
    expect(body.provider).toEqual({ zdr: true, data_collection: 'deny' })
  })

  it('retries once with the fallback on a retryable failure', async () => {
    h.pinnedFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: { message: 'down' } }),
      } as unknown as Response)
      .mockResolvedValueOnce(okEmbeddings(1))

    const out = await embedTexts(PRIMARY, ['a'])
    expect(out).toEqual([[0, 1]])
    expect(h.pinnedFetch).toHaveBeenCalledTimes(2)
    const [primaryUrl] = h.pinnedFetch.mock.calls[0]
    const [fallbackUrl, fallbackOpts] = h.pinnedFetch.mock.calls[1]
    expect(primaryUrl).toBe('https://embeddings.example/v1/embeddings')
    expect(fallbackUrl).toBe('https://openrouter.ai/api/v1/embeddings')
    expect((fallbackOpts as unknown as { headers: Record<string, string> }).headers.Authorization).toBe(
      'Bearer sk-fallback',
    )
    const fallbackBody = JSON.parse(
      (fallbackOpts as unknown as { body: string }).body,
    ) as Record<string, unknown>
    expect(fallbackBody.model).toBe('openai/text-embedding-3-small')
    expect(fallbackBody.provider).toEqual({ zdr: true, data_collection: 'deny' })
  })

  it('does not retry the fallback on a non-retryable 400', async () => {
    h.pinnedFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'bad request' } }),
    } as unknown as Response)
    await expect(embedTexts(PRIMARY, ['a'])).rejects.toMatchObject({
      code: 'provider_error',
    })
    expect(h.pinnedFetch).toHaveBeenCalledTimes(1)
  })

  it('ignores a fallback whose model or dimensions differ and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.pinnedFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: { message: 'down' } }),
    } as unknown as Response)
    await expect(
      embedTexts(
        {
          ...PRIMARY,
          fallback: { ...PRIMARY.fallback!, model: 'other-model' },
        },
        ['a'],
      ),
    ).rejects.toMatchObject({ code: 'provider_error' })
    expect(h.pinnedFetch).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('fallback ignored'),
    )
  })

  it('routes directly to the fallback with no primary request while primary circuit is open', async () => {
    h.pinnedFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'bad key' } }),
      } as unknown as Response)
      .mockResolvedValueOnce(okEmbeddings(1))
      .mockResolvedValueOnce(okEmbeddings(1))

    await embedTexts(PRIMARY, ['a'])
    await embedTexts(PRIMARY, ['b'])
    expect(h.pinnedFetch).toHaveBeenCalledTimes(3)
    const urls = h.pinnedFetch.mock.calls.map((c) => c[0])
    expect(urls).toEqual([
      'https://embeddings.example/v1/embeddings',
      'https://openrouter.ai/api/v1/embeddings',
      'https://openrouter.ai/api/v1/embeddings',
    ])
  })
})
