// ============================================================
// Platform AI provider config (server-only).
//
// Env-driven and vendor-agnostic: the deployment can point at NaN,
// OpenRouter, or any other OpenAI-compatible gateway (or a native
// OpenAI/Anthropic provider) without touching code. The platform key
// is read from `process.env` on the server only, never logged and
// never returned to the client.
//
// Rollback switch: `AI_PLATFORM_ENABLED` off/unset keeps the exact
// legacy BYOK-only behaviour (`loadPlatformAiConfig` returns null).
// ============================================================

import { AI_PROVIDER_DEFAULT_MODEL } from './defaults'
import { PRESET_CHATTEO } from './presets'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/base-url'
import type { AiConfig, AiProvider, EmbeddingsConfig } from './types'

const DEFAULT_PLATFORM_PROVIDER: AiProvider = 'openai_compatible'
const DEFAULT_PLATFORM_BASE_URL = 'https://api.nan.builders/v1'
const DEFAULT_PLATFORM_MODEL = 'deepseek-v4-flash'

const DEFAULT_EMBEDDINGS_BASE_URL = 'https://api.nan.builders/v1'
const DEFAULT_EMBEDDINGS_MODEL = 'qwen3-embedding'
const DEFAULT_EMBEDDINGS_DIMS = 4096

const DEFAULT_FALLBACK_PROVIDER: AiProvider = 'openai_compatible'
const DEFAULT_FALLBACK_BASE_URL = PRESET_CHATTEO.baseUrl
const DEFAULT_FALLBACK_MODEL = PRESET_CHATTEO.model

function envValue(name: string): string | null {
  const value = process.env[name]?.trim()
  return value ? value : null
}

function parseProvider(
  raw: string | null,
  fallback: AiProvider,
  envName: string,
): AiProvider {
  if (!raw) return fallback
  if (raw === 'openai' || raw === 'anthropic' || raw === 'openai_compatible') {
    return raw
  }
  console.warn(
    `[ai platform] ${envName} is not a supported provider — using ${fallback}.`,
  )
  return fallback
}

/**
 * Canonical OpenAI-compatible base URL (without `/chat/completions`) or
 * null when the operator-supplied value is invalid. Logs only the env
 * name, never the URL/value.
 */
function normalizeCompatBaseUrl(raw: string, envName: string): string | null {
  try {
    const endpoint = normalizeOpenAiCompatibleBaseUrl(raw)
    return endpoint.endsWith('/chat/completions')
      ? endpoint.slice(0, -'/chat/completions'.length)
      : endpoint
  } catch {
    console.error(`[ai platform] invalid ${envName} — config ignored.`)
    return null
  }
}

function parseEmbeddingsDims(raw: string | null): number | null {
  if (!raw) return DEFAULT_EMBEDDINGS_DIMS
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0 || value > 16000) {
    console.error(
      '[ai platform] invalid AI_EMBEDDINGS_DIMS — platform embeddings ignored.',
    )
    return null
  }
  return value
}

/** `AI_PLATFORM_ENABLED` is false unless explicitly `true` or `1`. */
export function isPlatformAiEnabled(): boolean {
  const raw = envValue('AI_PLATFORM_ENABLED')?.toLowerCase()
  return raw === 'true' || raw === '1'
}

/**
 * Resolve the deployment's platform provider config, or null when the
 * feature flag is off, the platform key is missing, or the configured
 * base URL is invalid.
 *
 * Key resolution: `NAN_API_KEY` (primary) → `AI_PLATFORM_API_KEY`
 * (fallback). Both are server-only and never exposed.
 */
export function loadPlatformAiConfig(): AiConfig | null {
  if (!isPlatformAiEnabled()) return null

  const apiKey =
    envValue('NAN_API_KEY') ?? envValue('AI_PLATFORM_API_KEY')
  if (!apiKey) return null

  const provider = parseProvider(
    envValue('AI_PLATFORM_PROVIDER'),
    DEFAULT_PLATFORM_PROVIDER,
    'AI_PLATFORM_PROVIDER',
  )

  let baseUrl: string | null = null
  if (provider === 'openai_compatible') {
    const rawBaseUrl =
      envValue('AI_PLATFORM_BASE_URL') ?? DEFAULT_PLATFORM_BASE_URL
    baseUrl = normalizeCompatBaseUrl(rawBaseUrl, 'AI_PLATFORM_BASE_URL')
    if (!baseUrl) return null
  }

  const model =
    envValue('AI_PLATFORM_MODEL') ??
    (provider === 'openai_compatible'
      ? DEFAULT_PLATFORM_MODEL
      : AI_PROVIDER_DEFAULT_MODEL[provider])

  return {
    provider,
    model,
    baseUrl,
    apiKey,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    source: 'platform',
    embeddings: loadPlatformEmbeddingsConfig(),
  }
}

/**
 * Resolve the deployment's platform embeddings config, or null when the
 * feature flag is off, no platform key is available, or the configured
 * values are invalid.
 *
 * Defaults: NaN (`https://api.nan.builders/v1`) + `qwen3-embedding` at
 * 4096 dimensions. Env:
 *  - base URL: `AI_EMBEDDINGS_BASE_URL` → `AI_PLATFORM_BASE_URL`
 *  - key: `AI_EMBEDDINGS_API_KEY` → `NAN_API_KEY` → `AI_PLATFORM_API_KEY`
 *  - model/dims: `AI_EMBEDDINGS_MODEL` / `AI_EMBEDDINGS_DIMS`
 *
 * Server-only values; never return this object to the client.
 */
export function loadPlatformEmbeddingsConfig(): EmbeddingsConfig | null {
  if (!isPlatformAiEnabled()) return null

  const apiKey =
    envValue('AI_EMBEDDINGS_API_KEY') ??
    envValue('NAN_API_KEY') ??
    envValue('AI_PLATFORM_API_KEY')
  if (!apiKey) return null

  const explicitBaseUrl = envValue('AI_EMBEDDINGS_BASE_URL')
  const rawBaseUrl =
    explicitBaseUrl ?? envValue('AI_PLATFORM_BASE_URL') ?? DEFAULT_EMBEDDINGS_BASE_URL
  const baseUrl = normalizeCompatBaseUrl(
    rawBaseUrl,
    explicitBaseUrl ? 'AI_EMBEDDINGS_BASE_URL' : 'AI_PLATFORM_BASE_URL',
  )
  if (!baseUrl) return null

  const dimensions = parseEmbeddingsDims(envValue('AI_EMBEDDINGS_DIMS'))
  if (dimensions === null) return null

  return {
    baseUrl,
    apiKey,
    model: envValue('AI_EMBEDDINGS_MODEL') ?? DEFAULT_EMBEDDINGS_MODEL,
    dimensions,
  }
}

/** True when the platform provider is enabled AND has a usable key. */
export function platformConfigured(): boolean {
  return loadPlatformAiConfig() !== null
}

/**
 * Optional fallback provider (e.g. OpenRouter) used once when a
 * platform-sourced call fails with a retryable error. Returns null
 * unless `AI_PLATFORM_FALLBACK_API_KEY` is set and the config is valid.
 */
export function loadPlatformFallbackConfig(): AiConfig | null {
  const apiKey = envValue('AI_PLATFORM_FALLBACK_API_KEY')
  if (!apiKey) return null

  const provider = parseProvider(
    envValue('AI_PLATFORM_FALLBACK_PROVIDER'),
    DEFAULT_FALLBACK_PROVIDER,
    'AI_PLATFORM_FALLBACK_PROVIDER',
  )

  let baseUrl: string | null = null
  if (provider === 'openai_compatible') {
    const rawBaseUrl =
      envValue('AI_PLATFORM_FALLBACK_BASE_URL') ?? DEFAULT_FALLBACK_BASE_URL
    baseUrl = normalizeCompatBaseUrl(
      rawBaseUrl,
      'AI_PLATFORM_FALLBACK_BASE_URL',
    )
    if (!baseUrl) return null
  }

  const model =
    envValue('AI_PLATFORM_FALLBACK_MODEL') ??
    (provider === 'openai_compatible'
      ? DEFAULT_FALLBACK_MODEL
      : AI_PROVIDER_DEFAULT_MODEL[provider])

  return {
    provider,
    model,
    baseUrl,
    apiKey,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    source: 'platform',
    embeddings: null,
  }
}
