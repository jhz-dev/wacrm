import type { EvaluationContext } from '@chatteo/feature-flags'
import {
  AiError,
  type EmbeddingsConfig,
  type EmbeddingsEndpointConfig,
} from './types'
import { aiRequestTimeoutMs } from './defaults'
import { providerHttpError, toNetworkError } from './providers/shared'
import {
  PRIVATE_HOST_ALLOWLIST_ENV,
  allowedPrivateHosts,
  normalizeOpenAiCompatibleBaseUrl,
} from './providers/base-url'
import {
  embeddingsModelsCompatible,
  openRouterRoutingForBaseUrl,
  providerNameForHost,
} from './platform'
import {
  breakerEnabled,
  circuitBreakerKey,
  isCircuitOpen,
  recordFailure,
  recordSuccess,
} from './resilience'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { isBlockedDestinationError, pinnedFetch } from '@/lib/webhooks/pinned-fetch'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

export type { EmbeddingsConfig }

// ============================================================
// Embeddings (OpenAI-compatible, parameterized).
//
// Used for the knowledge base's optional semantic-search path: embed
// each chunk at ingest, and embed the query at retrieval. The provider
// (base URL, key, model, dimensions) is resolved per account/config by
// `resolveEmbeddingsConfig` — no hardcoded endpoint, model or dimension
// here. `dimensions` only validates the returned vectors; it is not sent
// to the provider (gateways like NaN qwen3-embedding reject/ignore
// unknown fields and return their native size).
// ============================================================

// OpenAI accepts an array input; keep batches modest so a big re-index
// stays under request-size limits and partial failures are cheap.
const BATCH_SIZE = 96

interface EmbeddingResponse {
  data?: { embedding?: number[]; index?: number }[]
}

/** Format a vector for a pgvector column / RPC param: `[0.1,0.2,...]`.
 *  PostgREST casts this text literal to `vector`; a raw JS array does
 *  not cast reliably. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`
}

function blockedUrlError(): AiError {
  return new AiError(
    t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }),
    { code: 'blocked_url', status: 400 },
  )
}

/**
 * Build the `.../embeddings` endpoint from the configured API base
 * (e.g. `https://api.nan.builders/v1` → `.../v1/embeddings`), reusing the
 * same URL validation/normalization as the chat provider.
 */
function embeddingsEndpoint(baseUrl: string): string {
  const chatEndpoint = normalizeOpenAiCompatibleBaseUrl(baseUrl)
  return `${chatEndpoint.slice(0, -'/chat/completions'.length)}/embeddings`
}

function isRetryableEmbeddingsError(err: unknown): boolean {
  if (!(err instanceof AiError)) return false
  if (
    err.code === 'blocked_url' ||
    err.code === 'invalid_base_url' ||
    err.code === 'embeddings_config_invalid' ||
    err.code === 'embeddings_malformed' ||
    err.code === 'embeddings_dim_mismatch'
  ) {
    return false
  }
  if (err.upstreamStatus !== undefined) {
    const status = err.upstreamStatus
    return (
      status === 401 ||
      status === 402 ||
      status === 403 ||
      status === 429 ||
      status >= 500
    )
  }
  if (
    err.code === 'invalid_key' ||
    err.code === 'rate_limited' ||
    err.code === 'provider_error' ||
    err.code === 'network_error' ||
    err.code === 'timeout' ||
    err.code === 'providers_unavailable'
  ) {
    return true
  }
  return err.status === 401 || err.status === 402 || err.status === 429 || err.status >= 500
}

function embeddingsUnavailableError(): AiError {
  return new AiError('All embeddings providers are unavailable.', {
    code: 'providers_unavailable',
    status: 503,
  })
}

function breakerKeyForEmbeddings(
  config: EmbeddingsEndpointConfig,
  role: 'primary' | 'fallback',
): string {
  return circuitBreakerKey({
    providerName: providerNameForHost(config.baseUrl),
    baseUrl: config.baseUrl,
    model: config.model,
    role,
  })
}

async function requestEmbeddingsBatch(
  config: EmbeddingsEndpointConfig,
  batch: string[],
  timeoutMs: number,
): Promise<number[][]> {
  const endpoint = embeddingsEndpoint(config.baseUrl)
  let deliverable = false
  try {
    deliverable = await isDeliverableUrl(endpoint, {
      allowPrivateHosts: allowedPrivateHosts(),
    })
  } catch {
    deliverable = false
  }
  if (!deliverable) throw blockedUrlError()

  const routing = openRouterRoutingForBaseUrl(config.baseUrl)
  let res: Response
  try {
    res = await pinnedFetch(
      endpoint,
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          input: batch,
          ...(routing ? { provider: routing } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
      { allowPrivateHosts: allowedPrivateHosts() },
    )
  } catch (err) {
    if (isBlockedDestinationError(err)) throw blockedUrlError()
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('Embeddings provider', res)
  }

  const data = (await res.json().catch(() => null)) as EmbeddingResponse | null
  const rows = data?.data
  if (!rows || rows.length !== batch.length) {
    throw new AiError(t('ai.embeddingsMalformed'), {
      code: 'embeddings_malformed',
    })
  }

  // Sort by index so order matches the input batch regardless of how
  // the provider returns them. Require a real numeric index — defaulting
  // a missing one to 0 would silently misalign chunks with their
  // vectors (chunk N gets chunk M's embedding), so fail loud instead.
  if (rows.some((r) => typeof r.index !== 'number')) {
    throw new AiError(t('ai.embeddingsMissingIndices'), {
      code: 'embeddings_malformed',
    })
  }
  const ordered = [...rows].sort((a, b) => a.index! - b.index!)
  const out: number[][] = []
  for (const r of ordered) {
    if (!Array.isArray(r.embedding)) {
      throw new AiError(t('ai.embeddingsMissingVector'), {
        code: 'embeddings_malformed',
      })
    }
    if (r.embedding.length !== config.dimensions) {
      throw new AiError(
        t('ai.embeddingsDimMismatch', {
          expected: config.dimensions,
          actual: r.embedding.length,
        }),
        { code: 'embeddings_dim_mismatch' },
      )
    }
    out.push(r.embedding)
  }
  return out
}

/**
 * Embed a list of strings, preserving input order. Batched; throws
 * `AiError` on provider/network/SSRF/dimension failure so callers can
 * decide whether to degrade (retrieval) or surface (ingest).
 *
 * When `config.fallback` is configured with the same model/dimensions,
 * a retryable failure retries the batch once against the fallback
 * (honoring the shared circuit breaker). OpenRouter endpoints receive
 * the ZDR routing options in the request body.
 */
export async function embedTexts(
  config: EmbeddingsConfig,
  inputs: string[],
  featureFlagContext: EvaluationContext = {},
): Promise<number[][]> {
  if (inputs.length === 0) return []
  if (!Number.isInteger(config.dimensions) || config.dimensions <= 0) {
    throw new AiError(t('ai.embeddingsMalformed'), {
      code: 'embeddings_config_invalid',
      status: 400,
    })
  }

  let fallback = config.fallback
  if (
    fallback &&
    (!Number.isInteger(fallback.dimensions) ||
      fallback.dimensions !== config.dimensions ||
      !embeddingsModelsCompatible(fallback.model, config.model))
  ) {
    console.warn(
      '[ai embeddings] fallback ignored — model/dimensions must match the primary embeddings config.',
    )
    fallback = undefined
  }

  const timeoutMs = aiRequestTimeoutMs()
  const breakerOn = await breakerEnabled(featureFlagContext)
  const out: number[][] = []

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE)

    if (!fallback) {
      out.push(...(await requestEmbeddingsBatch(config, batch, timeoutMs)))
      continue
    }

    const primaryKey = breakerKeyForEmbeddings(config, 'primary')
    const fallbackKey = breakerKeyForEmbeddings(fallback, 'fallback')

    if (isCircuitOpen(primaryKey, Date.now(), breakerOn)) {
      if (isCircuitOpen(fallbackKey, Date.now(), breakerOn)) {
        throw embeddingsUnavailableError()
      }
      try {
        const vectors = await requestEmbeddingsBatch(fallback, batch, timeoutMs)
        recordSuccess(fallbackKey)
        out.push(...vectors)
      } catch (err) {
        if (isRetryableEmbeddingsError(err)) recordFailure(fallbackKey, err, Date.now(), breakerOn)
        throw err
      }
      continue
    }

    try {
      const vectors = await requestEmbeddingsBatch(config, batch, timeoutMs)
      recordSuccess(primaryKey)
      out.push(...vectors)
    } catch (err) {
      if (!isRetryableEmbeddingsError(err)) throw err
      recordFailure(primaryKey, err, Date.now(), breakerOn)
      if (isCircuitOpen(fallbackKey, Date.now(), breakerOn)) {
        throw embeddingsUnavailableError()
      }
      try {
        const vectors = await requestEmbeddingsBatch(fallback, batch, timeoutMs)
        recordSuccess(fallbackKey)
        out.push(...vectors)
      } catch (fallbackErr) {
        if (isRetryableEmbeddingsError(fallbackErr)) {
          recordFailure(fallbackKey, fallbackErr, Date.now(), breakerOn)
        }
        throw fallbackErr
      }
    }
  }

  return out
}
