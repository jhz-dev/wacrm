// ============================================================
// Platform AI provider config (server-only).
//
// Env-driven and vendor-agnostic: the deployment points at OpenRouter
// (primary), Mistral (fallback), OpenAI (embeddings), or any other
// OpenAI-compatible gateway (or a native OpenAI/Anthropic provider)
// without touching code. Platform keys are read from `process.env` on
// the server only, never logged and never returned to the client.
//
// Key resolution is HOST-AWARE: `NAN_API_KEY` is only ever sent to
// `*.nan.builders`. With no commercial env configured it remains a
// zero-downtime legacy compatibility path (warn once) so production
// keeps working when code deploys before Render envs are updated.
//
// Rollback switch: `AI_PLATFORM_ENABLED` off/unset keeps the exact
// legacy BYOK-only behaviour (`loadPlatformAiConfig` returns null).
// ============================================================

import { AI_PROVIDER_DEFAULT_MODEL } from './defaults'
import {
  hostOfUrl,
  isMistralHost,
  isNanHost,
  isOpenRouterHost,
  normalizeHost,
  normalizeOpenAiCompatibleBaseUrl,
} from './providers/base-url'
import type {
  AiConfig,
  AiProvider,
  EmbeddingsConfig,
  EmbeddingsEndpointConfig,
} from './types'

const DEFAULT_PLATFORM_PROVIDER: AiProvider = 'openai_compatible'
const DEFAULT_PLATFORM_BASE_URL = 'https://openrouter.ai/api/v1'
const DEFAULT_PLATFORM_MODEL = 'deepseek/deepseek-v4-flash'

const DEFAULT_FALLBACK_PROVIDER: AiProvider = 'openai_compatible'
const DEFAULT_FALLBACK_BASE_URL = 'https://api.mistral.ai/v1'
const DEFAULT_FALLBACK_MODEL = 'mistral-small-latest'

const DEFAULT_EMBEDDINGS_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_EMBEDDINGS_MODEL = 'text-embedding-3-small'
const DEFAULT_EMBEDDINGS_DIMS = 1536

export const LEGACY_NAN_BASE_URL = 'https://api.nan.builders/v1'
export const LEGACY_NAN_MODEL = 'deepseek-v4-flash'
export const LEGACY_NAN_EMBED_MODEL = 'qwen3-embedding'
export const LEGACY_NAN_EMBED_DIMS = 4096

export const DEFAULT_ATTRIBUTION_URL = 'https://chatteo.co'
export const DEFAULT_ATTRIBUTION_TITLE = 'Chatteo'

/** Host-scoped key aliases. `NAN_API_KEY` is intentionally NOT here: it
 *  is only accepted when the target host is `*.nan.builders`. */
const HOST_ENV_KEYS: Record<string, string[]> = {
  'openrouter.ai': ['OPENROUTER_API_KEY'],
  'api.mistral.ai': ['MISTRAL_API_KEY'],
  'api.eu.mistral.ai': ['MISTRAL_API_KEY'],
  'api.us.mistral.ai': ['MISTRAL_API_KEY'],
}

let legacyNanWarned = false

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

function warnLegacyNanOnce(): void {
  if (legacyNanWarned) return
  legacyNanWarned = true
  console.warn(
    '[ai platform] legacy NAN_API_KEY in use — configure AI_PLATFORM_API_KEY/BASE_URL/MODEL.',
  )
}

/** Test-only reset of the once-per-process legacy warning. */
export function __resetLegacyNanWarningForTests(): void {
  legacyNanWarned = false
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

function hostEnvKeysFor(host: string | null): string[] {
  if (!host) return []
  if (HOST_ENV_KEYS[host]) return HOST_ENV_KEYS[host]
  if (isOpenRouterHost(host)) return HOST_ENV_KEYS['openrouter.ai']
  if (isMistralHost(host)) return HOST_ENV_KEYS['api.mistral.ai']
  return []
}

interface HostKeyResolution {
  host: string | null
  explicitEnv: string
  allowLegacyNan?: boolean
}

/**
 * Resolve an API key for a host: explicit env → host-scoped alias env →
 * `NAN_API_KEY` ONLY when the host is `*.nan.builders`.
 */
function resolveKeyForHost(opts: HostKeyResolution): string | null {
  const explicit = envValue(opts.explicitEnv)
  if (explicit) return explicit
  for (const envName of hostEnvKeysFor(opts.host)) {
    const value = envValue(envName)
    if (value) return value
  }
  if (opts.allowLegacyNan && isNanHost(opts.host)) {
    return envValue('NAN_API_KEY')
  }
  return null
}

/** Real vendor name for attribution, derived from provider + host. */
export function providerNameForHost(
  hostOrBaseUrl: string | null,
  provider: AiProvider = 'openai_compatible',
): string {
  if (provider !== 'openai_compatible') return provider
  if (!hostOrBaseUrl) return provider
  const raw = hostOrBaseUrl.trim()
  const host = raw.includes('://')
    ? (hostOfUrl(raw) ?? normalizeHost(raw))
    : normalizeHost(raw)
  if (isOpenRouterHost(host)) return 'openrouter'
  if (isMistralHost(host)) return 'mistral'
  if (isNanHost(host)) return 'nan'
  if (host === 'api.openai.com') return 'openai'
  return provider
}

export function providerNameForConfig(
  provider: AiProvider,
  baseUrl?: string | null,
): string {
  return providerNameForHost(hostOfUrl(baseUrl), provider)
}

export function loadPlatformAttribution(): { referer: string; title: string } {
  return {
    referer: envValue('AI_PLATFORM_ATTRIBUTION_URL') ?? DEFAULT_ATTRIBUTION_URL,
    title: envValue('AI_PLATFORM_ATTRIBUTION_TITLE') ?? DEFAULT_ATTRIBUTION_TITLE,
  }
}

function providerOnlyList(envName: string): string[] | null {
  const raw = envValue(envName)
  if (!raw) return null
  const list = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return list.length > 0 ? list : null
}

/**
 * OpenRouter ZDR/routing request options for a host, or undefined for
 * any other host (never sent to Mistral/BYOK/other gateways). Enabled by
 * default; `AI_PLATFORM_ZDR` (or the given env name) false/0 disables.
 */
export function openRouterRoutingForHost(
  host: string | null,
  zdrEnvName: string = 'AI_PLATFORM_ZDR',
  providerOnlyEnv: string = 'AI_PLATFORM_PROVIDER_ONLY',
): Record<string, unknown> | undefined {
  if (!isOpenRouterHost(host)) return undefined
  const zdrRaw = envValue(zdrEnvName)?.toLowerCase()
  if (zdrRaw === 'false' || zdrRaw === '0') return undefined
  const only = providerOnlyList(providerOnlyEnv)
  return {
    zdr: true,
    data_collection: 'deny',
    ...(only ? { only } : {}),
  }
}

export function openRouterRoutingForBaseUrl(
  baseUrl: string | null,
  zdrEnvName: string = 'AI_PLATFORM_ZDR',
  providerOnlyEnv: string = 'AI_PLATFORM_PROVIDER_ONLY',
): Record<string, unknown> | undefined {
  return openRouterRoutingForHost(hostOfUrl(baseUrl), zdrEnvName, providerOnlyEnv)
}

/**
 * True when two embedding model IDs refer to the same underlying model
 * (allowing an OpenRouter-style vendor prefix such as
 * `openai/text-embedding-3-small` vs `text-embedding-3-small`).
 */
export function embeddingsModelsCompatible(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const trimmed = value.trim().toLowerCase()
    const slash = trimmed.lastIndexOf('/')
    return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  }
  const left = norm(a)
  return left.length > 0 && left === norm(b)
}

/** `AI_PLATFORM_ENABLED` is false unless explicitly `true` or `1`. */
export function isPlatformAiEnabled(): boolean {
  const raw = envValue('AI_PLATFORM_ENABLED')?.toLowerCase()
  return raw === 'true' || raw === '1'
}

function isLegacyNanCompat(
  provider: AiProvider,
  explicitBaseUrl: string | null,
  explicitKey: string | null,
): boolean {
  return (
    provider === 'openai_compatible' &&
    !explicitBaseUrl &&
    !explicitKey &&
    Boolean(envValue('NAN_API_KEY'))
  )
}

/**
 * Resolve the deployment's platform provider config, or null when the
 * feature flag is off, no usable key exists for the target host, or the
 * configured base URL is invalid.
 *
 * Key resolution is host-aware: explicit `AI_PLATFORM_API_KEY` →
 * host-scoped aliases (`OPENROUTER_API_KEY`, `MISTRAL_API_KEY`) →
 * `NAN_API_KEY` ONLY for `*.nan.builders`. A legacy-only deployment
 * (NAN_API_KEY, no commercial env) stays on NAN with a one-time warning.
 */
export function loadPlatformAiConfig(): AiConfig | null {
  if (!isPlatformAiEnabled()) return null

  const provider = parseProvider(
    envValue('AI_PLATFORM_PROVIDER'),
    DEFAULT_PLATFORM_PROVIDER,
    'AI_PLATFORM_PROVIDER',
  )

  if (provider !== 'openai_compatible') {
    const apiKey = envValue('AI_PLATFORM_API_KEY')
    if (!apiKey) return null
    const model =
      envValue('AI_PLATFORM_MODEL') ?? AI_PROVIDER_DEFAULT_MODEL[provider]
    return {
      provider,
      model,
      baseUrl: null,
      apiKey,
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 3,
      handoffAgentId: null,
      embeddingsApiKey: null,
      source: 'platform',
      embeddings: loadPlatformEmbeddingsConfig(),
      providerName: provider,
    }
  }

  const explicitBaseUrl = envValue('AI_PLATFORM_BASE_URL')
  const explicitKey = envValue('AI_PLATFORM_API_KEY')
  const legacyNan = isLegacyNanCompat(provider, explicitBaseUrl, explicitKey)

  let baseUrl: string | null
  let apiKey: string | null
  let model: string

  if (legacyNan) {
    warnLegacyNanOnce()
    baseUrl = LEGACY_NAN_BASE_URL
    apiKey = envValue('NAN_API_KEY')
    model = envValue('AI_PLATFORM_MODEL') ?? LEGACY_NAN_MODEL
  } else {
    const rawBaseUrl = explicitBaseUrl ?? DEFAULT_PLATFORM_BASE_URL
    baseUrl = normalizeCompatBaseUrl(rawBaseUrl, 'AI_PLATFORM_BASE_URL')
    if (!baseUrl) return null
    const host = hostOfUrl(baseUrl)
    apiKey = resolveKeyForHost({
      host,
      explicitEnv: 'AI_PLATFORM_API_KEY',
      allowLegacyNan: true,
    })
    if (!apiKey) {
      if (envValue('NAN_API_KEY') && !isNanHost(host)) {
        console.error(
          `[ai platform] missing API key for ${host ?? 'the configured host'} — set AI_PLATFORM_API_KEY (or the host-scoped key). NAN_API_KEY is never sent to non-NaN hosts.`,
        )
      }
      return null
    }
    model = envValue('AI_PLATFORM_MODEL') ?? DEFAULT_PLATFORM_MODEL
  }

  if (!baseUrl || !apiKey) return null
  const host = hostOfUrl(baseUrl)
  const providerRouting = openRouterRoutingForHost(host)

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
    providerName: providerNameForHost(host, provider),
    ...(providerRouting ? { providerRouting } : {}),
  }
}

function buildEmbeddingsFallback(
  primary: EmbeddingsConfig,
): EmbeddingsEndpointConfig | null {
  const explicitBase = envValue('AI_EMBEDDINGS_FALLBACK_BASE_URL')
  const explicitKey = envValue('AI_EMBEDDINGS_FALLBACK_API_KEY')
  const explicitModel = envValue('AI_EMBEDDINGS_FALLBACK_MODEL')
  if (!explicitBase && !explicitKey && !explicitModel) return null

  const rawBase = explicitBase ?? DEFAULT_EMBEDDINGS_BASE_URL
  const baseUrl = normalizeCompatBaseUrl(
    rawBase,
    'AI_EMBEDDINGS_FALLBACK_BASE_URL',
  )
  if (!baseUrl) return null

  const model = explicitModel ?? primary.model
  if (!embeddingsModelsCompatible(model, primary.model)) {
    console.warn(
      '[ai platform] AI_EMBEDDINGS_FALLBACK_MODEL does not match the primary embeddings model — fallback ignored.',
    )
    return null
  }

  const host = hostOfUrl(baseUrl)
  let apiKey = explicitKey
  if (!apiKey && isOpenRouterHost(host)) {
    apiKey = envValue('AI_PLATFORM_API_KEY') ?? envValue('OPENROUTER_API_KEY')
  } else if (!apiKey && isMistralHost(host)) {
    apiKey = envValue('MISTRAL_API_KEY')
  } else if (!apiKey && isNanHost(host)) {
    apiKey = envValue('NAN_API_KEY')
  }
  if (!apiKey) return null

  return {
    baseUrl,
    apiKey,
    model,
    dimensions: primary.dimensions,
  }
}

/**
 * Resolve the deployment's platform embeddings config, or null when the
 * feature flag is off or no usable key exists for the embeddings host.
 *
 * Commercial defaults: OpenAI (`https://api.openai.com/v1`) +
 * `text-embedding-3-small` at 1536 dimensions, keyed by
 * `AI_EMBEDDINGS_API_KEY`. Reusing the platform key is allowed ONLY when
 * the embeddings base URL itself points at OpenRouter (same host);
 * OpenAI/NAN hosts never receive another provider's key.
 *
 * Zero-downtime legacy compat: when the primary config is legacy NAN and
 * no `AI_EMBEDDINGS_*` env is set, keep NAN `qwen3-embedding` / 4096.
 * Env:
 *  - base/url: `AI_EMBEDDINGS_BASE_URL` / `AI_EMBEDDINGS_MODEL` / `AI_EMBEDDINGS_DIMS`
 *  - key: `AI_EMBEDDINGS_API_KEY` → (openrouter host) `AI_PLATFORM_API_KEY` /
 *    `OPENROUTER_API_KEY` → (nan host) `NAN_API_KEY`
 *  - optional fallback: `AI_EMBEDDINGS_FALLBACK_BASE_URL` / `..._MODEL` /
 *    `..._API_KEY` (same model/dims required)
 */
export function loadPlatformEmbeddingsConfig(): EmbeddingsConfig | null {
  if (!isPlatformAiEnabled()) return null

  const provider = parseProvider(
    envValue('AI_PLATFORM_PROVIDER'),
    DEFAULT_PLATFORM_PROVIDER,
    'AI_PLATFORM_PROVIDER',
  )
  const legacyNan = isLegacyNanCompat(
    provider,
    envValue('AI_PLATFORM_BASE_URL'),
    envValue('AI_PLATFORM_API_KEY'),
  )
  if (legacyNan) warnLegacyNanOnce()

  const embeddingsEnvSet = Boolean(
    envValue('AI_EMBEDDINGS_API_KEY') ||
      envValue('AI_EMBEDDINGS_BASE_URL') ||
      envValue('AI_EMBEDDINGS_MODEL') ||
      envValue('AI_EMBEDDINGS_DIMS'),
  )

  if (legacyNan && !embeddingsEnvSet) {
    const nanKey = envValue('NAN_API_KEY')
    if (!nanKey) return null
    return {
      baseUrl: LEGACY_NAN_BASE_URL,
      apiKey: nanKey,
      model: LEGACY_NAN_EMBED_MODEL,
      dimensions: LEGACY_NAN_EMBED_DIMS,
    }
  }

  const explicitBaseUrl = envValue('AI_EMBEDDINGS_BASE_URL')
  const rawBaseUrl = explicitBaseUrl ?? DEFAULT_EMBEDDINGS_BASE_URL
  const baseUrl = normalizeCompatBaseUrl(
    rawBaseUrl,
    'AI_EMBEDDINGS_BASE_URL',
  )
  if (!baseUrl) return null
  const host = hostOfUrl(baseUrl)

  let apiKey = envValue('AI_EMBEDDINGS_API_KEY')
  if (!apiKey && isOpenRouterHost(host)) {
    apiKey = envValue('AI_PLATFORM_API_KEY') ?? envValue('OPENROUTER_API_KEY')
  } else if (!apiKey && isNanHost(host)) {
    apiKey = envValue('NAN_API_KEY')
  }
  if (!apiKey) return null

  const dimensions = parseEmbeddingsDims(envValue('AI_EMBEDDINGS_DIMS'))
  if (dimensions === null) return null

  const primary: EmbeddingsConfig = {
    baseUrl,
    apiKey,
    model: envValue('AI_EMBEDDINGS_MODEL') ?? DEFAULT_EMBEDDINGS_MODEL,
    dimensions,
  }

  const fallback = buildEmbeddingsFallback(primary)
  return fallback ? { ...primary, fallback } : primary
}

/** True when the platform provider is enabled AND has a usable key. */
export function platformConfigured(): boolean {
  return loadPlatformAiConfig() !== null
}

/**
 * Optional fallback provider (default Mistral) used when a platform-
 * sourced call fails with a retryable error. Returns null unless a key
 * is available for the fallback host: `AI_PLATFORM_FALLBACK_API_KEY`
 * (or `MISTRAL_API_KEY` on a Mistral host / `NAN_API_KEY` only on a
 * `*.nan.builders` host). Non-Mistral custom hosts require the explicit
 * fallback key.
 */
export function loadPlatformFallbackConfig(): AiConfig | null {
  const provider = parseProvider(
    envValue('AI_PLATFORM_FALLBACK_PROVIDER'),
    DEFAULT_FALLBACK_PROVIDER,
    'AI_PLATFORM_FALLBACK_PROVIDER',
  )

  if (provider !== 'openai_compatible') {
    const apiKey = envValue('AI_PLATFORM_FALLBACK_API_KEY')
    if (!apiKey) return null
    const model =
      envValue('AI_PLATFORM_FALLBACK_MODEL') ??
      AI_PROVIDER_DEFAULT_MODEL[provider]
    return {
      provider,
      model,
      baseUrl: null,
      apiKey,
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 3,
      handoffAgentId: null,
      embeddingsApiKey: null,
      source: 'platform',
      embeddings: null,
      providerName: provider,
    }
  }

  const rawBaseUrl =
    envValue('AI_PLATFORM_FALLBACK_BASE_URL') ?? DEFAULT_FALLBACK_BASE_URL
  const baseUrl = normalizeCompatBaseUrl(
    rawBaseUrl,
    'AI_PLATFORM_FALLBACK_BASE_URL',
  )
  if (!baseUrl) return null
  const host = hostOfUrl(baseUrl)

  let apiKey = envValue('AI_PLATFORM_FALLBACK_API_KEY')
  if (!apiKey && isMistralHost(host)) {
    apiKey = envValue('MISTRAL_API_KEY')
  } else if (!apiKey && isNanHost(host)) {
    apiKey = envValue('NAN_API_KEY')
  }
  if (!apiKey) return null

  const model = envValue('AI_PLATFORM_FALLBACK_MODEL') ?? DEFAULT_FALLBACK_MODEL
  const providerRouting = openRouterRoutingForHost(host)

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
    providerName: providerNameForHost(host, provider),
    ...(providerRouting ? { providerRouting } : {}),
  }
}
