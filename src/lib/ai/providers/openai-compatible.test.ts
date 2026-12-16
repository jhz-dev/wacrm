import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
  isBlockedDestinationError: () => false,
}))
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '104.18.11.2', family: 4 }]),
}))
import { generateOpenAiCompatible, normalizeOpenAiCompatibleBaseUrl } from './openai-compatible'

describe('normalizeOpenAiCompatibleBaseUrl', () => {
  it('appends /chat/completions to a base URL', () => {
    expect(normalizeOpenAiCompatibleBaseUrl('https://8.8.8.8/v1')).toBe(
      'https://8.8.8.8/v1/chat/completions',
    )
  })

  it('does not duplicate an existing endpoint path', () => {
    expect(
      normalizeOpenAiCompatibleBaseUrl('https://8.8.8.8/v1/chat/completions'),
    ).toBe('https://8.8.8.8/v1/chat/completions')
  })

  it('accepts http for explicitly allow-listed self-hosted servers', () => {
    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      expect(normalizeOpenAiCompatibleBaseUrl('http://127.0.0.1:11434/v1')).toBe(
        'http://127.0.0.1:11434/v1/chat/completions',
      )
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('rejects plain http for a host that is not allow-listed', () => {
    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      expect(() => normalizeOpenAiCompatibleBaseUrl('http://8.8.8.8/v1')).toThrow(
        /must use https:\/\//,
      )
      expect(() => normalizeOpenAiCompatibleBaseUrl('http://api.groq.com/openai/v1')).toThrow(
        /must use https:\/\//,
      )
      expect(() => normalizeOpenAiCompatibleBaseUrl('http://127.0.0.2:11434/v1')).toThrow(
        /must use https:\/\//,
      )
      expect(normalizeOpenAiCompatibleBaseUrl('https://api.groq.com/openai/v1')).toBe(
        'https://api.groq.com/openai/v1/chat/completions',
      )
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('rejects plain http when no allow-list is configured', () => {
    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    try {
      expect(() => normalizeOpenAiCompatibleBaseUrl('http://127.0.0.1:11434/v1')).toThrow(
        /must use https:\/\//,
      )
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('rejects credentials, query strings, fragments, and unsupported protocols', () => {
    expect(() => normalizeOpenAiCompatibleBaseUrl('https://user:pass@8.8.8.8/v1')).toThrow(
      /embedded credentials/,
    )
    expect(() => normalizeOpenAiCompatibleBaseUrl('https://8.8.8.8/v1?x=1')).toThrow(
      /query string or fragment/,
    )
    expect(() => normalizeOpenAiCompatibleBaseUrl('https://8.8.8.8/v1#x')).toThrow(
      /query string or fragment/,
    )
    expect(() => normalizeOpenAiCompatibleBaseUrl('ftp://8.8.8.8/v1')).toThrow(
      /http:\/\/ or https:\/\//,
    )
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('generateOpenAiCompatible', () => {
  it('blocks private addresses by default', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    try {
      await expect(
        generateOpenAiCompatible({
          apiKey: 'test-key',
          model: 'llama3.2',
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'Hi' }],
          timeoutMs: 1000,
          baseUrl: 'https://127.0.0.1:11434/v1',
        }),
      ).rejects.toMatchObject({ code: 'blocked_url', status: 400 })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('allows a private address only when the operator explicitly allow-lists it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Local reply' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      const result = await generateOpenAiCompatible({
        apiKey: 'test-key',
        model: 'llama3.2',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
        timeoutMs: 1000,
        baseUrl: 'http://127.0.0.1:11434/v1',
      })
      expect(result).toEqual({
        text: 'Local reply',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      })
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('uses manual redirects', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateOpenAiCompatible({
        apiKey: 'test-key',
        model: 'llama3.2',
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
        timeoutMs: 1000,
        baseUrl: 'https://8.8.8.8/v1',
      }),
    ).rejects.toMatchObject({ code: 'provider_error' })

    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
  })

  function okOpenAiResponse(data: unknown = { choices: [{ message: { content: 'ok' } }] }) {
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  it('sends provider routing and OpenRouter attribution headers only to openrouter.ai', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okOpenAiResponse())
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('AI_PLATFORM_ATTRIBUTION_URL', 'https://app.example')
    vi.stubEnv('AI_PLATFORM_ATTRIBUTION_TITLE', 'App Name')

    await generateOpenAiCompatible({
      apiKey: 'or-key',
      model: 'deepseek/deepseek-v4-flash',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
      timeoutMs: 1000,
      baseUrl: 'https://openrouter.ai/api/v1',
      providerRouting: { zdr: true, data_collection: 'deny', only: ['cohere'] },
    })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer or-key',
      'HTTP-Referer': 'https://app.example',
      'X-OpenRouter-Title': 'App Name',
      'X-Title': 'App Name',
    })
    expect(JSON.parse(init.body).provider).toEqual({
      zdr: true,
      data_collection: 'deny',
      only: ['cohere'],
    })
  })

  it('never sends OpenRouter provider routing or headers to non-OpenRouter hosts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okOpenAiResponse())
    vi.stubGlobal('fetch', fetchMock)

    await generateOpenAiCompatible({
      apiKey: 'mistral-key',
      model: 'mistral-small-latest',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
      timeoutMs: 1000,
      baseUrl: 'https://api.mistral.ai/v1',
      providerRouting: { zdr: true, data_collection: 'deny' },
      attribution: { referer: 'https://app.example', title: 'App Name' },
    })

    const [, init] = fetchMock.mock.calls[0]
    // Body provider is host-gated too.
    expect(JSON.parse(init.body)).not.toHaveProperty('provider')
    expect(init.headers).not.toHaveProperty('HTTP-Referer')
    expect(init.headers).not.toHaveProperty('X-OpenRouter-Title')
    expect(init.headers).not.toHaveProperty('X-Title')
  })

  it('uses default attribution headers on OpenRouter and keeps legacy body without providerRouting', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okOpenAiResponse())
    vi.stubGlobal('fetch', fetchMock)

    await generateOpenAiCompatible({
      apiKey: 'byok-key',
      model: 'deepseek/deepseek-v4-flash',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
      timeoutMs: 1000,
      baseUrl: 'https://openrouter.ai/api/v1',
    })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toMatchObject({
      'HTTP-Referer': 'https://chatteo.co',
      'X-OpenRouter-Title': 'Chatteo',
      'X-Title': 'Chatteo',
    })
    expect(JSON.parse(init.body)).not.toHaveProperty('provider')
  })
})
