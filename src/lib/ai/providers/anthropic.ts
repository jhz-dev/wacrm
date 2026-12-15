import {
  AiError,
  contentText,
  hasToolMeta,
  type ChatMessage,
  type MessageContent,
  type ProviderResult,
  type ToolCallRequest,
} from '../types'
import { IMAGE_UNSEEN_NOTE, MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'

/**
 * The four image MIME types Anthropic's base64 image source accepts —
 * verified 2026-12-10 against the official SDK types
 * (anthropic-sdk-typescript, `Base64ImageSource.media_type:
 * 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'`). Anything
 * else degrades to a text note rather than a guaranteed 400.
 */
const ANTHROPIC_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

const DATA_URL_RE = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([a-z0-9+/]+={0,2})$/i

/**
 * Re-serialize provider-neutral content parts into Anthropic's Messages
 * wire format: strings pass through (Anthropic accepts a plain string
 * content); parts become `text` / `image` blocks. Image parts carry
 * either a base64 data URL (the auto-reply's inline WhatsApp photos) →
 * `source: {type:'base64', media_type, data}`, or an http(s) URL →
 * `source: {type:'url', url}`. Mimes Anthropic can't accept degrade to
 * the unseen-note text block — never a crash.
 */
export function toAnthropicContent(
  content: MessageContent,
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content

  const blocks: Array<Record<string, unknown>> = []
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.trim()) blocks.push({ type: 'text', text: part.text })
      continue
    }
    const url = part.image_url?.url ?? ''
    const dataUrl = DATA_URL_RE.exec(url)
    if (dataUrl && ANTHROPIC_IMAGE_MIMES.has(dataUrl[1].toLowerCase())) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: dataUrl[1].toLowerCase(),
          data: dataUrl[2],
        },
      })
    } else if (/^https?:\/\//i.test(url)) {
      blocks.push({ type: 'image', source: { type: 'url', url } })
    } else {
      // Unacceptable mime / malformed data URL — Anthropic would 400 on
      // the whole request; the model gets told it can't see the image.
      blocks.push({ type: 'text', text: IMAGE_UNSEEN_NOTE })
    }
  }
  // Anthropic rejects empty content blocks; a fully-dropped parts array
  // still has to say something.
  if (blocks.length === 0) blocks.push({ type: 'text', text: IMAGE_UNSEEN_NOTE })
  return blocks
}

interface AnthropicResponse {
  content?: {
    type?: string
    text?: string
    id?: string
    name?: string
    input?: Record<string, unknown>
  }[]
  stop_reason?: string | null
  usage?: { input_tokens?: number; output_tokens?: number }
}

/**
 * Anthropic's Messages API requires strictly alternating roles that
 * begin with `user`. Merge consecutive turns, then drop any leading
 * PLAIN assistant turns (an agent greeting before the customer said
 * anything) so the transcript always starts on the customer. Tool-loop
 * turns are never dropped — a `tool_calls` assistant turn anchors the
 * `tool_result` turns that follow it. Guarantees a valid, non-empty
 * payload.
 */
function normalizeForAnthropic(messages: ChatMessage[]): ChatMessage[] {
  const merged = mergeConsecutive(messages)
  while (
    merged.length > 0 &&
    merged[0].role === 'assistant' &&
    !hasToolMeta(merged[0])
  ) {
    merged.shift()
  }
  if (merged.length === 0) {
    return [{ role: 'user', content: '(The customer has not sent a message yet.)' }]
  }
  return merged
}

/**
 * Serialize provider-neutral turns (including the T4.4 tool loop) to
 * Anthropic's Messages wire format:
 *  - assistant + toolCalls → content blocks `text?` + `tool_use`
 *    (verificado 2026-12-10 contra el ejemplo de tool-use manual del
 *    SDK oficial: el assistant se re-inyecta con sus bloques y el
 *    resultado vuelve como `tool_result` en un turno `user`);
 *  - `tool` turns → bloques `tool_result` con `tool_use_id`; corridas
 *    de resultados paralelos se agrupan en UN solo turno user porque
 *    Anthropic exige alternancia estricta de roles;
 *  - el resto pasa por `toAnthropicContent` (strings / partes de
 *    imagen), idéntico al formato histórico.
 */
function toAnthropicMessages(
  messages: ChatMessage[],
): Array<{ role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> }> {
  const out: Array<{
    role: 'user' | 'assistant'
    content: string | Array<Record<string, unknown>>
  }> = []

  const lastIsToolResultRun = (): Record<string, unknown>[] | null => {
    const last = out[out.length - 1]
    if (
      last &&
      last.role === 'user' &&
      Array.isArray(last.content) &&
      last.content.length > 0 &&
      last.content.every((b) => b.type === 'tool_result')
    ) {
      return last.content
    }
    return null
  }

  for (const m of normalizeForAnthropic(messages)) {
    if (m.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: m.toolCallId ?? '',
        content: typeof m.content === 'string' ? m.content : contentText(m.content),
      }
      const run = lastIsToolResultRun()
      if (run) run.push(block)
      else out.push({ role: 'user', content: [block] })
      continue
    }

    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = []
      const text = typeof m.content === 'string' ? m.content : contentText(m.content)
      if (text.trim()) blocks.push({ type: 'text', text })
      for (const tc of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args })
      }
      out.push({ role: 'assistant', content: blocks })
      continue
    }

    out.push({
      role: m.role as 'user' | 'assistant',
      content: toAnthropicContent(m.content),
    })
  }
  return out
}

/** Parse tolerante de los bloques `tool_use` de la respuesta al shape
 *  neutro del loop (input ausente/no-objeto → {}). */
function parseAnthropicToolCalls(
  blocks: AnthropicResponse['content'],
): ToolCallRequest[] | undefined {
  if (!blocks) return undefined
  const out: ToolCallRequest[] = []
  blocks.forEach((b, i) => {
    if (b.type !== 'tool_use' || typeof b.name !== 'string' || !b.name) return
    out.push({
      id: typeof b.id === 'string' && b.id ? b.id : `toolu_${i}`,
      name: b.name,
      args:
        b.input && typeof b.input === 'object' && !Array.isArray(b.input)
          ? b.input
          : {},
    })
  })
  return out.length > 0 ? out : undefined
}

/**
 * Call Anthropic's Messages endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`). With `tools` in args the request carries them as
 * `{name, description, input_schema}` and the response may contain
 * `tool_use` blocks (parsed into the provider-neutral shape for the
 * generate loop); text may legitimately be empty in that case.
 */
export async function generateAnthropic(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, tools } = args
  const hasTools = Boolean(tools && tools.length > 0)

  let res: Response
  try {
    res = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        system: systemPrompt,
        max_tokens: args.maxOutputTokens ?? MAX_OUTPUT_TOKENS,
        messages: toAnthropicMessages(messages),
        // Sin tools el payload NO lleva la clave — idéntico al formato
        // histórico (cero regresión).
        ...(hasTools
          ? {
              tools: tools!.map((tool) => ({
                name: tool.name,
                description: tool.description,
                input_schema: tool.parameters,
              })),
            }
          : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await providerHttpError('Anthropic', res)
  }

  const data = (await res.json().catch(() => null)) as AnthropicResponse | null
  const text = (data?.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
  const toolCalls = hasTools ? parseAnthropicToolCalls(data?.content) : undefined
  if (!text && !toolCalls) {
    throw new AiError(t('ai.emptyResponse', { provider: 'Anthropic' }), {
      code: 'empty_response',
    })
  }
  // Anthropic reports input/output but no total — normalizeUsage sums.
  const usage = normalizeUsage({
    prompt: data?.usage?.input_tokens,
    completion: data?.usage?.output_tokens,
  })
  return { text, usage, ...(toolCalls ? { toolCalls } : {}) }
}
