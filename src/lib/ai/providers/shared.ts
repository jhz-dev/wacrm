import { AiError, type AiUsage, type ChatMessage, type ContentPart, type MessageContent } from '../types'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

// ============================================================
// Bits shared by the OpenAI + Anthropic adapters.
// ============================================================

export interface ProviderArgs {
  apiKey: string
  model: string
  systemPrompt: string
  messages: ChatMessage[]
  timeoutMs: number
  /** Custom OpenAI-compatible base URL; omitted for native providers. */
  baseUrl?: string | null
}

/**
 * Coerce a provider's usage block into our normalized `AiUsage`, tolerant
 * of missing/partial fields (providers differ and older API versions may
 * omit counts). Returns null when there's nothing usable, so logging can
 * distinguish "no usage reported" from "zero tokens". `total` falls back
 * to prompt + completion when the provider doesn't send it (Anthropic).
 */
export function normalizeUsage(raw: {
  prompt?: unknown
  completion?: unknown
  total?: unknown
}): AiUsage | null {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  const promptTokens = num(raw.prompt)
  const completionTokens = num(raw.completion)
  const total = num(raw.total)
  const totalTokens = total > 0 ? total : promptTokens + completionTokens
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return null
  }
  return { promptTokens, completionTokens, totalTokens }
}

/** Map a fetch rejection (timeout / DNS / offline) to a typed AiError. */
export function toNetworkError(err: unknown): AiError {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError(t('ai.timeout'), {
      code: 'timeout',
      status: 504,
    })
  }
  const msg = err instanceof Error ? err.message : String(err)
  return new AiError(t('ai.unreachable', { message: msg }), {
    code: 'network_error',
    status: 502,
  })
}

/** Build a typed AiError from a non-2xx provider response, pulling the
 *  provider's own error message out of the JSON body when present. */
export async function providerHttpError(
  provider: string,
  res: Response,
): Promise<AiError> {
  let detail = ''
  try {
    const body = (await res.json()) as { error?: { message?: string } | string }
    detail =
      typeof body?.error === 'string'
        ? body.error
        : (body?.error?.message ?? '')
  } catch {
    // Non-JSON error body — fall back to the status line.
  }

  const { status } = res
  const code =
    status === 401 || status === 403
      ? 'invalid_key'
      : status === 429
        ? 'rate_limited'
        : 'provider_error'
  const base =
    code === 'invalid_key'
      ? t('ai.invalidKey', { provider })
      : code === 'rate_limited'
        ? t('ai.rateLimited', { provider })
        : t('ai.apiError', { provider, status: String(status) })

  return new AiError(detail ? `${base}: ${detail}` : base, {
    code,
    // Surface an auth failure as 401 so the settings "Test key" button
    // can show "invalid key"; everything else is an upstream 502.
    status: code === 'invalid_key' ? 401 : 502,
  })
}

/**
 * Collapse consecutive same-role turns into one. Anthropic requires
 * strictly alternating roles; merging is also harmless for OpenAI and
 * keeps the transcript compact.
 *
 * Content-aware: two strings join with blank lines (the historical
 * behaviour); when either side carries parts the merge becomes a parts
 * concatenation (strings lift to a single text part), so image
 * attachments survive a merge instead of being stringified.
 */
export function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    const last = out[out.length - 1]
    if (last && last.role === m.role) {
      last.content = mergeContent(last.content, m.content)
    } else {
      out.push({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : [...m.content],
      })
    }
  }
  return out
}

function mergeContent(
  a: MessageContent,
  b: MessageContent,
): MessageContent {
  if (typeof a === 'string' && typeof b === 'string') return `${a}\n\n${b}`
  return [...toParts(a), ...toParts(b)]
}

function toParts(content: MessageContent): ContentPart[] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : content
}

/**
 * Serialize message content to the OpenAI Chat Completions wire format
 * (shared by the native and openai-compatible adapters — verified
 * 2026-12-10 against the OpenAI API reference: `content` accepts a
 * string or an array of `{type:'text'}` / `{type:'image_url'}` parts,
 * and `image_url.url` takes "a URL of the image or the base64 encoded
 * image data"). Strings pass through untouched; parts are copied into
 * the explicit wire shape (`detail` only when set).
 */
export function toOpenAiWireContent(
  content: MessageContent,
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content
  return content.map((p) =>
    p.type === 'text'
      ? { type: 'text', text: p.text }
      : {
          type: 'image_url',
          image_url: {
            url: p.image_url.url,
            ...(p.image_url.detail ? { detail: p.image_url.detail } : {}),
          },
        },
  )
}
