import {
  AiError,
  contentText,
  type AiUsage,
  type ChatMessage,
  type ContentPart,
  type MessageContent,
  type ToolCallRequest,
  type ToolDefinition,
} from '../types'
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
  /** Tool definitions to offer the model this call (T4.4). Undefined /
    *  empty → payload byte-identical to the pre-tools wire format. */
  tools?: ToolDefinition[]
  /** Optional output cap; adapters fall back to MAX_OUTPUT_TOKENS. */
  maxOutputTokens?: number
  /** Provider-specific routing (OpenRouter ZDR / data_collection / only).
   *  Never sent to non-OpenRouter hosts. */
  providerRouting?: Record<string, unknown>
  /** OpenRouter attribution headers (app URL + title). */
  attribution?: { referer?: string; title?: string }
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
    // can show "invalid key"; everything else is an upstream 502. The
    // raw status rides along for retry/failover/breaker classification.
    status: code === 'invalid_key' ? 401 : 502,
    upstreamStatus: status,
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
 *
 * Tool-loop rules (T4.4 + J2 FIX 4):
 *  - `tool` turns NEVER merge — each `tool_call_id` / `tool_use_id`
 *    pairs 1:1 with a provider turn and results must stay separable.
 *  - Two assistant turns that BOTH carry `toolCalls` never merge —
 *    their respective tool results pair with each message's call ids.
 *  - A PLAIN assistant turn followed by the loop's assistant(toolCalls)
 *    turn DOES merge (content + metadata preserved): a context ending
 *    on an agent reply would otherwise produce two consecutive
 *    assistant messages — an instant 400 on Anthropic.
 */
export function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    const last = out[out.length - 1]
    const mergeable =
      last &&
      last.role === m.role &&
      last.role !== 'tool' &&
      !(last.toolCalls?.length && m.toolCalls?.length)
    if (mergeable) {
      last.content = mergeContent(last.content, m.content)
      if (m.toolCalls?.length) last.toolCalls = m.toolCalls
    } else {
      out.push({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : [...m.content],
        ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
        ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
      })
    }
  }
  return out
}

function mergeContent(
  a: MessageContent,
  b: MessageContent,
): MessageContent {
  if (typeof a === 'string' && typeof b === 'string') {
    // Un lado vacío (típico: el assistant(tool_calls) del loop no trae
    // texto) no debe aportar separadores fantasma.
    if (!a.trim()) return b
    if (!b.trim()) return a
    return `${a}\n\n${b}`
  }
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

// ------------------------------------------------------------
// Tool calling — familia OpenAI (nativo y compatible), T4.4.
// Formatos verificados 2026-12-10 contra la referencia oficial de
// la OpenAI API (chat/completions): request `tools` de tipo
// `{type:'function', function:{name, description, parameters}}` +
// `tool_choice:'auto'`; response `message.tool_calls[]` con
// `{id, type:'function', function:{name, arguments}}` (arguments es
// un STRING JSON); el resultado vuelve como `{role:'tool',
// tool_call_id, content}`.
// ------------------------------------------------------------

/** Serializa ToolDefinitions al wire format de OpenAI. */
export function toOpenAiTools(
  tools: ToolDefinition[],
): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

/**
 * Serializa mensajes al wire format de OpenAI, incluidos los turnos
 * del loop de tools: assistant con `tool_calls` (content null cuando
 * el modelo no acompañó texto) y `role:'tool'` con el resultado
 * JSON-string. Mensajes históricos (user/assistant sin metadata)
 * producen EXACTAMENTE la misma forma que antes de tools.
 */
export function toOpenAiWireMessages(
  messages: ChatMessage[],
): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? '',
        content: typeof m.content === 'string' ? m.content : contentText(m.content),
      }
    }
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const text = typeof m.content === 'string' ? m.content : contentText(m.content)
      return {
        role: 'assistant',
        content: text ? text : null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      }
    }
    return { role: m.role, content: toOpenAiWireContent(m.content) }
  })
}

/**
 * Parse tolerante de `message.tool_calls` de OpenAI al shape neutro.
 * `arguments` llega como string JSON: si viene roto, los args quedan
 * `{}` y la validación del executor responde el error al modelo (un
 * crash acá rompería el dispatch por un capricho del modelo). ids
 * ausentes (gateways compatibles poco fieles) se sintetizan.
 */
export function parseOpenAiToolCalls(
  raw: unknown,
): ToolCallRequest[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ToolCallRequest[] = []
  raw.forEach((entry, i) => {
    const call = entry as {
      id?: unknown
      function?: { name?: unknown; arguments?: unknown }
    }
    const name = call.function?.name
    if (typeof name !== 'string' || !name) return
    let args: Record<string, unknown> = {}
    const rawArgs = call.function?.arguments
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawArgs)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>
        }
      } catch {
        console.warn(
          `[ai provider] tool call ${name} llegó con arguments no-JSON; se pasa {} al executor.`,
        )
      }
    }
    out.push({
      id: typeof call.id === 'string' && call.id ? call.id : `call_${i}`,
      name,
      args,
    })
  })
  return out.length > 0 ? out : undefined
}
