// ============================================================
// Client-safe base URL normalization for OpenAI-compatible providers.
//
// Kept separate from `openai-compatible.ts` because that module imports
// the SSRF / pinned-fetch helpers (`node:dns`, `node:net`), which cannot
// be bundled into client components. `platform.ts` (reached from client
// UI through config → vertical-knowledge) only needs this pure part.
// ============================================================

import { AiError } from '../types'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

export const PRIVATE_HOST_ALLOWLIST_ENV = 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS'

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

/** Extract the lower-case hostname of a base URL, or null when invalid. */
export function hostOfUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    return normalizeHost(new URL(raw.trim()).hostname)
  } catch {
    return null
  }
}

export function isHostOrSubdomain(host: string | null, domain: string): boolean {
  if (!host) return false
  return host === domain || host.endsWith(`.${domain}`)
}

export function isOpenRouterHost(host: string | null): boolean {
  return isHostOrSubdomain(host, 'openrouter.ai')
}

export function isNanHost(host: string | null): boolean {
  return isHostOrSubdomain(host, 'nan.builders')
}

export function isMistralHost(host: string | null): boolean {
  if (!host) return false
  return (
    host === 'api.mistral.ai' ||
    host === 'api.eu.mistral.ai' ||
    host === 'api.us.mistral.ai' ||
    isHostOrSubdomain(host, 'mistral.ai')
  )
}

export function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env[PRIVATE_HOST_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map(normalizeHost)
      .filter(Boolean),
  )
}

export function normalizeOpenAiCompatibleBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim().replace(/\/+$/, '')
  if (!value) {
    throw new AiError(t('ai.compatBaseUrlRequired'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new AiError(t('ai.compatBaseUrlInvalid'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(t('ai.compatBaseUrlProtocol'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol === 'http:' && !allowedPrivateHosts().has(normalizeHost(parsed.hostname))) {
    throw new AiError(t('ai.compatBaseUrlHttpsRequired', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.username || parsed.password) {
    throw new AiError(t('ai.compatBaseUrlCredentials'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.search || parsed.hash) {
    throw new AiError(t('ai.compatBaseUrlQuery'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  const normalized = parsed.toString().replace(/\/+$/, '')
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`
}
