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
import {
  PRIVATE_HOST_ALLOWLIST_ENV,
  allowedPrivateHosts,
  hostOfUrl,
  isOpenRouterHost,
  normalizeOpenAiCompatibleBaseUrl,
} from './base-url'

const t = getT('LibErrors')

export { normalizeOpenAiCompatibleBaseUrl } from './base-url'

function blockedUrlError(): AiError {
  return new AiError(t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
    code: 'blocked_url',
    status: 400,
  })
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
  const host = hostOfUrl(endpoint)
  const openRouterHost = isOpenRouterHost(host)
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

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  }
  if (openRouterHost) {
    const referer =
      args.attribution?.referer?.trim() ||
      process.env.AI_PLATFORM_ATTRIBUTION_URL?.trim() ||
      'https://chatteo.co'
    const title =
      args.attribution?.title?.trim() ||
      process.env.AI_PLATFORM_ATTRIBUTION_TITLE?.trim() ||
      'Chatteo'
    headers['HTTP-Referer'] = referer
    headers['X-OpenRouter-Title'] = title
    headers['X-Title'] = title
  }

  const providerRouting =
    openRouterHost && args.providerRouting ? args.providerRouting : undefined

  let res: Response
  try {
    res = await pinnedFetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...toOpenAiWireMessages(mergeConsecutive(messages)),
        ],
        max_tokens: args.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        // Routing options (ZDR/data_collection/only) are host-gated to
        // OpenRouter and only come from platform config; BYOK/other
        // gateways keep the historical payload byte-compatible.
        ...(providerRouting ? { provider: providerRouting } : {}),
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
