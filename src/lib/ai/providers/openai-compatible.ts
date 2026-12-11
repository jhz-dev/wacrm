import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  parseOpenAiToolCalls,
  providerHttpError,
  toNetworkError,
  toOpenAiTools,
  toOpenAiWireMessages,
  type ProviderArgs,
} from './shared'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { isBlockedDestinationError, pinnedFetch } from '@/lib/webhooks/pinned-fetch'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const PRIVATE_HOST_ALLOWLIST_ENV = 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS'

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env[PRIVATE_HOST_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map(normalizeHost)
      .filter(Boolean),
  )
}

function blockedUrlError(): AiError {
  return new AiError(t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
    code: 'blocked_url',
    status: 400,
  })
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

interface OpenAiCompatibleResponse {
  choices?: {
    message?: {
      content?: string | null
      tool_calls?: unknown[]
    }
  }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
}

export async function generateOpenAiCompatible(
  args: ProviderArgs,
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, baseUrl, tools } = args
  const endpoint = normalizeOpenAiCompatibleBaseUrl(baseUrl ?? '')
  const hasTools = Boolean(tools && tools.length > 0)

  let deliverable = false
  try {
    deliverable = await isDeliverableUrl(endpoint, {
      allowPrivateHosts: allowedPrivateHosts(),
    })
  } catch {
    deliverable = false
  }

  if (!deliverable) throw blockedUrlError()

  let res: Response
  try {
    res = await pinnedFetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...toOpenAiWireMessages(mergeConsecutive(messages)),
        ],
        max_tokens: MAX_OUTPUT_TOKENS,
        // Sin tools el payload NO lleva estas claves — idéntico al
        // formato histórico (cero regresión con gateways BYOK).
        // parallel_tool_calls:false — ver comentario en openai.ts (J2
        // FIX 1). Los gateways que no conocen la clave la ignoran.
        ...(hasTools
          ? {
              tools: toOpenAiTools(tools!),
              tool_choice: 'auto',
              parallel_tool_calls: false,
            }
          : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    }, { allowPrivateHosts: allowedPrivateHosts() })
  } catch (err) {
    if (isBlockedDestinationError(err)) throw blockedUrlError()
    throw toNetworkError(err)
  }

  if (!res.ok) throw await providerHttpError('OpenAI-compatible provider', res)

  const data = (await res.json().catch(() => null)) as OpenAiCompatibleResponse | null
  const message = data?.choices?.[0]?.message
  const text = message?.content
  const toolCalls = hasTools ? parseOpenAiToolCalls(message?.tool_calls) : undefined
  if ((!text || typeof text !== 'string' || !text.trim()) && !toolCalls) {
    throw new AiError(t('ai.emptyResponse', { provider: 'OpenAI-compatible provider' }), {
      code: 'empty_response',
    })
  }

  return {
    text: text ?? '',
    usage: normalizeUsage({
      prompt: data?.usage?.prompt_tokens,
      completion: data?.usage?.completion_tokens,
      total: data?.usage?.total_tokens,
    }),
    ...(toolCalls ? { toolCalls } : {}),
  }
}
