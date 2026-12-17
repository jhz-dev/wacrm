import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  __resetCircuitBreakerForTests,
  breakerAuthCooldownMs,
  breakerCooldownMs,
  breakerEnabled,
  breakerThreshold,
  circuitBreakerKey,
  isCircuitOpen,
  recordFailure,
  recordSuccess,
} from './resilience'
import { AiError } from './types'

const ENV_KEYS = [
  'AI_BREAKER_THRESHOLD',
  'AI_BREAKER_COOLDOWN_MS',
  'AI_BREAKER_AUTH_COOLDOWN_MS',
]

const KEY = 'openrouter|openrouter.ai|deepseek/deepseek-v4-flash|primary'

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  __resetCircuitBreakerForTests()
})

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  __resetCircuitBreakerForTests()
  vi.restoreAllMocks()
})

describe('breaker env knobs', () => {
  it('resolves breakerEnabled from the DB flag and falls back to ON on error', async () => {
    await expect(
      breakerEnabled({}, { isEnabled: async () => true }),
    ).resolves.toBe(true)
    await expect(
      breakerEnabled({ accountId: 'acc-1' }, { isEnabled: async () => false }),
    ).resolves.toBe(false)
    await expect(
      breakerEnabled(
        {},
        {
          isEnabled: async () => {
            throw new Error('db down')
          },
        },
      ),
    ).resolves.toBe(true)
  })

  it('has documented defaults and honors overrides', () => {
    expect(breakerThreshold()).toBe(3)
    expect(breakerCooldownMs()).toBe(300_000)
    expect(breakerAuthCooldownMs()).toBe(900_000)

    process.env.AI_BREAKER_THRESHOLD = '5'
    process.env.AI_BREAKER_COOLDOWN_MS = '1000'
    process.env.AI_BREAKER_AUTH_COOLDOWN_MS = '2000'
    expect(breakerThreshold()).toBe(5)
    expect(breakerCooldownMs()).toBe(1000)
    expect(breakerAuthCooldownMs()).toBe(2000)
  })

  it('ignores junk values and falls back to defaults', () => {
    process.env.AI_BREAKER_THRESHOLD = 'abc'
    process.env.AI_BREAKER_COOLDOWN_MS = '-5'
    process.env.AI_BREAKER_AUTH_COOLDOWN_MS = '0'
    expect(breakerThreshold()).toBe(3)
    expect(breakerCooldownMs()).toBe(300_000)
    expect(breakerAuthCooldownMs()).toBe(900_000)
  })
})

describe('circuitBreakerKey', () => {
  it('includes provider, host, model, and role', () => {
    expect(
      circuitBreakerKey({
        providerName: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'deepseek/deepseek-v4-flash',
        role: 'primary',
      }),
    ).toBe('openrouter|openrouter.ai|deepseek/deepseek-v4-flash|primary')
    expect(
      circuitBreakerKey({
        providerName: 'mistral',
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'mistral-small-latest',
        role: 'fallback',
      }),
    ).toBe('mistral|api.mistral.ai|mistral-small-latest|fallback')
    expect(
      circuitBreakerKey({
        providerName: 'openai',
        baseUrl: null,
        model: 'gpt-5.4-mini',
        role: 'primary',
      }),
    ).toBe('openai|native|gpt-5.4-mini|primary')
  })
})

describe('circuit breaker lifecycle', () => {
  it('opens after threshold retryable failures and resets on success', () => {
    const err = new AiError('server error', {
      code: 'provider_error',
      status: 502,
      upstreamStatus: 503,
    })
    const now = 1_000_000
    recordFailure(KEY, err, now)
    recordFailure(KEY, err, now)
    expect(isCircuitOpen(KEY, now)).toBe(false)
    recordFailure(KEY, err, now)
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen(KEY, now + 299_999)).toBe(true)

    // Cooldown elapsed: first caller becomes the half-open probe.
    expect(isCircuitOpen(KEY, now + 300_000)).toBe(false)
    // A concurrent/next caller stays blocked while the probe is in flight.
    expect(isCircuitOpen(KEY, now + 300_001)).toBe(true)

    recordSuccess(KEY)
    expect(isCircuitOpen(KEY, now + 300_002)).toBe(false)
  })

  it('reopens when a half-open probe fails', () => {
    const err = new AiError('rate limited', {
      code: 'rate_limited',
      status: 502,
      upstreamStatus: 429,
    })
    const now = 2_000_000
    process.env.AI_BREAKER_THRESHOLD = '1'
    recordFailure(KEY, err, now)
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen(KEY, now + 300_000)).toBe(false) // probe allowed
    // Probe failure reopens for a fresh cooldown.
    recordFailure(KEY, err, now + 300_000)
    expect(isCircuitOpen(KEY, now + 300_001)).toBe(true)
    expect(isCircuitOpen(KEY, now + 600_000)).toBe(false)
  })

  it('opens immediately for 401/402 with the auth cooldown', () => {
    const now = 3_000_000
    recordFailure(
      KEY,
      new AiError('bad key', {
        code: 'invalid_key',
        status: 401,
        upstreamStatus: 401,
      }),
      now,
    )
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen(KEY, now + 899_999)).toBe(true)
    expect(isCircuitOpen(KEY, now + 900_000)).toBe(false)

    __resetCircuitBreakerForTests()
    recordFailure(
      KEY,
      new AiError('payment required', {
        code: 'provider_error',
        status: 502,
        upstreamStatus: 402,
      }),
      now,
    )
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen(KEY, now + 899_999)).toBe(true)
  })

  it('classifies network and timeout errors as retryable threshold failures', () => {
    const now = 4_000_000
    process.env.AI_BREAKER_THRESHOLD = '2'
    recordFailure(
      KEY,
      new AiError('timeout', { code: 'timeout', status: 504 }),
      now,
    )
    expect(isCircuitOpen(KEY, now)).toBe(false)
    recordFailure(
      KEY,
      new AiError('network', { code: 'network_error', status: 502 }),
      now,
    )
    expect(isCircuitOpen(KEY, now)).toBe(true)
  })

  it('can be disabled with enabled=false', () => {
    const now = 5_000_000
    recordFailure(
      KEY,
      new AiError('bad key', {
        code: 'invalid_key',
        status: 401,
        upstreamStatus: 401,
      }),
      now,
      false,
    )
    expect(isCircuitOpen(KEY, now, false)).toBe(false)
    expect(isCircuitOpen(KEY, now)).toBe(false)
  })

  it('honors custom threshold/cooldown envs', () => {
    process.env.AI_BREAKER_THRESHOLD = '5'
    process.env.AI_BREAKER_COOLDOWN_MS = '60000'
    const now = 6_000_000
    const err = new AiError('down', {
      code: 'provider_error',
      status: 502,
      upstreamStatus: 500,
    })
    for (let i = 0; i < 4; i += 1) recordFailure(KEY, err, now)
    expect(isCircuitOpen(KEY, now)).toBe(false)
    recordFailure(KEY, err, now)
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen(KEY, now + 59_999)).toBe(true)
    expect(isCircuitOpen(KEY, now + 60_000)).toBe(false)
  })

  it('tracks different keys independently', () => {
    const now = 7_000_000
    recordFailure(
      KEY,
      new AiError('bad key', {
        code: 'invalid_key',
        status: 401,
        upstreamStatus: 401,
      }),
      now,
    )
    expect(isCircuitOpen(KEY, now)).toBe(true)
    expect(isCircuitOpen('mistral|api.mistral.ai|mistral-small-latest|fallback', now)).toBe(
      false,
    )
  })
})
