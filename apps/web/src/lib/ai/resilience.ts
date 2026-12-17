// ============================================================
// In-memory per-process circuit breaker for platform AI providers.
//
// State is intentionally process-local (Map keyed by provider + host +
// model + role): Render may run several instances, so cooldown windows
// are not shared across processes. That is acceptable for protecting
// each process from hammering a failing upstream; it is not a global
// quota or a distributed lock.
//
// Env knobs (non-flag config):
//  - AI_BREAKER_THRESHOLD (default 3)
//  - AI_BREAKER_COOLDOWN_MS (default 300000)
//  - AI_BREAKER_AUTH_COOLDOWN_MS (default 900000 for 401/402)
// ============================================================

import {
  FLAG_REGISTRY,
  type EvaluationContext,
} from '@chatteo/feature-flags'

import {
  isFeatureEnabled,
  type FeatureFlagChecker,
} from '@/lib/feature-flags/server'

import { hostOfUrl } from './providers/base-url'

export type CircuitRole = 'primary' | 'fallback'

interface CircuitState {
  failures: number
  openUntil: number
  halfOpenProbe: boolean
}

const DEFAULT_THRESHOLD = 3
const DEFAULT_COOLDOWN_MS = 300_000
const DEFAULT_AUTH_COOLDOWN_MS = 900_000

const circuits = new Map<string, CircuitState>()

function positiveIntEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback
}

/** DB-backed `ai_breaker_enabled` flag; registry default ON. */
export async function breakerEnabled(
  ctx: EvaluationContext = {},
  deps: { isEnabled?: FeatureFlagChecker } = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled
  try {
    return (await checker('ai_breaker_enabled', ctx)) === true
  } catch {
    return FLAG_REGISTRY.ai_breaker_enabled.defaultEnabled
  }
}

export function breakerThreshold(): number {
  return positiveIntEnv('AI_BREAKER_THRESHOLD', DEFAULT_THRESHOLD)
}

export function breakerCooldownMs(): number {
  return positiveIntEnv('AI_BREAKER_COOLDOWN_MS', DEFAULT_COOLDOWN_MS)
}

export function breakerAuthCooldownMs(): number {
  return positiveIntEnv('AI_BREAKER_AUTH_COOLDOWN_MS', DEFAULT_AUTH_COOLDOWN_MS)
}

/** Stable breaker key: providerName | host | model | role. */
export function circuitBreakerKey(input: {
  providerName: string
  baseUrl?: string | null
  model: string
  role: CircuitRole
}): string {
  const host = hostOfUrl(input.baseUrl) ?? 'native'
  return `${input.providerName}|${host}|${input.model}|${input.role}`
}

function upstreamStatusOf(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null
  const candidate = err as {
    upstreamStatus?: unknown
    status?: unknown
  }
  if (
    typeof candidate.upstreamStatus === 'number' &&
    Number.isFinite(candidate.upstreamStatus)
  ) {
    return candidate.upstreamStatus
  }
  if (typeof candidate.status === 'number' && Number.isFinite(candidate.status)) {
    return candidate.status
  }
  return null
}

function isAuthFailure(err: unknown): boolean {
  const status = upstreamStatusOf(err)
  return status === 401 || status === 402
}

/**
 * True when the circuit is open and calls must not reach the provider.
 * When the cooldown has elapsed, the first caller is allowed through as
 * a single half-open probe; concurrent/next callers stay blocked until
 * `recordSuccess` or `recordFailure` settles the probe.
 */
export function isCircuitOpen(
  key: string,
  now: number = Date.now(),
  enabled: boolean = true,
): boolean {
  if (!enabled) return false
  const state = circuits.get(key)
  if (!state) return false
  if (state.openUntil === 0) return false
  if (now < state.openUntil) return true
  if (state.halfOpenProbe) return true
  state.halfOpenProbe = true
  return false
}

/** Close the circuit and reset failure accounting after a success. */
export function recordSuccess(key: string): void {
  circuits.delete(key)
}

/**
 * Record a failed call. Auth/payment failures (401/402) open the circuit
 * immediately with the longer auth cooldown; other retryable failures
 * open after the configured threshold, or immediately re-open when a
 * half-open probe fails.
 */
export function recordFailure(
  key: string,
  err: unknown,
  now: number = Date.now(),
  enabled: boolean = true,
): void {
  if (!enabled) return
  const state = circuits.get(key) ?? {
    failures: 0,
    openUntil: 0,
    halfOpenProbe: false,
  }
  const wasHalfOpen =
    state.halfOpenProbe && state.openUntil > 0 && now >= state.openUntil
  state.halfOpenProbe = false
  state.failures += 1

  if (isAuthFailure(err)) {
    state.openUntil = now + breakerAuthCooldownMs()
  } else if (wasHalfOpen || state.failures >= breakerThreshold()) {
    state.openUntil = now + breakerCooldownMs()
  }
  circuits.set(key, state)
}

/** Test-only reset of all breaker state. */
export function __resetCircuitBreakerForTests(): void {
  circuits.clear()
}
