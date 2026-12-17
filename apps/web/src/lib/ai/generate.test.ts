import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/webhooks/pinned-fetch', () => ({
  pinnedFetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
  isBlockedDestinationError: () => false,
}))
import { generateReply, parseGeneration } from './generate'
import { AiError, type AiConfig } from './types'
import { __resetCircuitBreakerForTests } from './resilience'
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from '@/lib/feature-flags/server'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  __resetCircuitBreakerForTests()
  __resetFeatureFlagsCacheForTests()
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => {
  __resetFeatureFlagsCacheForTests()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    })
  })

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    })
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    })
  })

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    })
  })
})

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
      modelUsed: 'gpt-test',
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.openai.com')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
  })

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(401, { error: { message: 'Incorrect API key' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(okResponse({ choices: [{ message: { content: '' } }] })),
    )
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    })

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
      modelUsed: 'gpt-test',
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toContain('api.anthropic.com')
    expect(opts.headers['x-api-key']).toBe('sk-ant-x')
    expect(opts.headers['anthropic-version']).toBeTruthy()
  })

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] }),
      ),
    )
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    })
    expect(res.handoff).toBe(true)
    expect(res.text).toBe('')
  })

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(okResponse({ content: [{ type: 'text', text: 'ok' }] }))
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    })

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.messages[0].role).toBe('user')
    expect(body.messages).toHaveLength(1)
  })
})


describe('generateReply — OpenAI-compatible', () => {
  it('uses the configured endpoint and max_tokens', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Gateway reply' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'llama-3.3-70b',
        baseUrl: 'https://8.8.8.8/v1/',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(result).toEqual({
      text: 'Gateway reply',
      handoff: false,
      usage: { promptTokens: 12, completionTokens: 4, totalTokens: 16 },
      modelUsed: 'llama-3.3-70b',
    })
    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe('https://8.8.8.8/v1/chat/completions')
    expect(opts.headers.Authorization).toBe('Bearer sk-test')
    expect(JSON.parse(opts.body).max_tokens).toBe(1024)
    expect(opts.redirect).toBe('manual')
  })

  it('blocks private hosts unless the operator explicitly allow-lists them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    try {
      await expect(
        generateReply({
          config: config({
            provider: 'openai_compatible',
            baseUrl: 'https://127.0.0.1:11434/v1',
          }),
          systemPrompt: 'sys',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      ).rejects.toMatchObject({ code: 'blocked_url', status: 400 })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('allows an operator-approved private host', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Local reply' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const previous = process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
    process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1'
    try {
      const result = await generateReply({
        config: config({
          provider: 'openai_compatible',
          model: 'llama3.2',
          baseUrl: 'http://127.0.0.1:11434/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
      expect(result.text).toBe('Local reply')
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      if (previous === undefined) delete process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS
      else process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = previous
    }
  })

  it('passes platform providerRouting and OpenRouter attribution headers to the adapter', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'OpenRouter reply' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('AI_PLATFORM_ATTRIBUTION_URL', 'https://chatteo.example')
    vi.stubEnv('AI_PLATFORM_ATTRIBUTION_TITLE', 'Chatteo QA')

    await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'deepseek/deepseek-v4-flash',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'or-key',
        source: 'platform',
        providerName: 'openrouter',
        providerRouting: { zdr: true, data_collection: 'deny' },
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    const [, init] = fetchMock.mock.calls[0]
    expect(JSON.parse(init.body).provider).toEqual({
      zdr: true,
      data_collection: 'deny',
    })
    expect(init.headers).toMatchObject({
      'HTTP-Referer': 'https://chatteo.example',
      'X-OpenRouter-Title': 'Chatteo QA',
      'X-Title': 'Chatteo QA',
    })
  })

  it('does not follow redirects', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 302 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config({
          provider: 'openai_compatible',
          baseUrl: 'https://8.8.8.8/v1',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'provider_error' })

    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
  })
})

describe('generateReply — platform fallback', () => {
  const platformConfig = () =>
    config({
      provider: 'openai_compatible',
      model: 'primary-model',
      baseUrl: 'https://8.8.8.8/v1',
      apiKey: 'platform-key',
      source: 'platform',
    })

  it('retries once with the env fallback provider on a 401', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    vi.stubEnv('AI_PLATFORM_FALLBACK_MODEL', 'fb-model')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad key' } }))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Fallback reply' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const res = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(res.text).toBe('Fallback reply')
    expect(res.modelUsed).toBe('fb-model')
    expect(res.providerUsed).toBe('openai_compatible')
    expect(res.sourceUsed).toBe('platform')
    expect(res.fallbackUsed).toBe(true)
    expect(res.providerNameUsed).toBe('openai_compatible')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe('https://8.8.8.8/v1/chat/completions')
    expect(fetchMock.mock.calls[1][0]).toBe('https://1.1.1.1/v1/chat/completions')
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer fb-key')
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).model).toBe('fb-model')
  })

  it('retries once on a network error', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('socket hang up'))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Recovered' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const res = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Recovered')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws controlled providers_unavailable (503) when the fallback also fails', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
      .mockResolvedValueOnce(errResponse(503, { error: { message: 'down' } }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'providers_unavailable', status: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('defaults the fallback to Mistral and reports its real providerName', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(503, { error: { message: 'down' } }))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Mistral reply' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const res = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Mistral reply')
    expect(res.modelUsed).toBe('mistral-small-latest')
    expect(res.fallbackUsed).toBe(true)
    expect(res.providerNameUsed).toBe('mistral')
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.mistral.ai/v1/chat/completions',
    )
    const fallbackBody = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(fallbackBody.provider).toBeUndefined()
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('HTTP-Referer')
  })

  it('never falls back for BYOK configs', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config({
          provider: 'openai_compatible',
          baseUrl: 'https://8.8.8.8/v1',
          source: 'byok',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry non-retryable client errors (blocked URL)', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config({
          provider: 'openai_compatible',
          baseUrl: 'https://127.0.0.1:11434/v1',
          source: 'platform',
        }),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'blocked_url', status: 400 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the original error when no fallback is configured', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('routes directly to the fallback with zero primary requests while primary circuit is open', async () => {
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    vi.stubEnv('AI_PLATFORM_FALLBACK_MODEL', 'fb-model')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad key' } }))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Fallback 1' } }] }),
      )
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Fallback 2' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const first = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    const second = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Again' }],
    })
    expect(first.text).toBe('Fallback 1')
    expect(second.text).toBe('Fallback 2')
    expect(second.fallbackUsed).toBe(true)
    expect(second.providerNameUsed).toBe('openai_compatible')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://8.8.8.8/v1/chat/completions',
      'https://1.1.1.1/v1/chat/completions',
      'https://1.1.1.1/v1/chat/completions',
    ])
  })

  it('fails with providers_unavailable without requests when both circuits are open', async () => {
    vi.stubEnv('AI_BREAKER_THRESHOLD', '1')
    vi.stubEnv('AI_PLATFORM_FALLBACK_API_KEY', 'fb-key')
    vi.stubEnv('AI_PLATFORM_FALLBACK_BASE_URL', 'https://1.1.1.1/v1')
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
      .mockResolvedValueOnce(errResponse(503, { error: { message: 'down' } }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'providers_unavailable', status: 503 })
    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi again' }],
      }),
    ).rejects.toMatchObject({ code: 'providers_unavailable', status: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not apply the platform breaker or fallback to BYOK calls', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'BYOK works' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key' })

    const byok = await generateReply({
      config: config({
        provider: 'openai_compatible',
        model: 'primary-model',
        baseUrl: 'https://8.8.8.8/v1',
        apiKey: 'byok-key',
        source: 'byok',
      }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(byok.text).toBe('BYOK works')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(
      'Bearer byok-key',
    )
  })

  it('ai_breaker_enabled=false disables circuit opening', async () => {
    __setFeatureFlagForTests('ai_breaker_enabled', false)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errResponse(401, { error: { message: 'bad' } }))
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: 'Second try' } }] }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: platformConfig(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key' })
    const res = await generateReply({
      config: platformConfig(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    })
    expect(res.text).toBe('Second try')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
