import { AiError, type ChatMessage, type MessageContent, type ProviderResult } from '../types'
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
  content?: { type?: string; text?: string }[]
  usage?: { input_tokens?: number; output_tokens?: number }
}

/**
 * Anthropic's Messages API requires strictly alternating roles that
 * begin with `user`. Merge consecutive turns, then drop any leading
 * assistant turns (an agent greeting before the customer said anything)
 * so the transcript always starts on the customer. Guarantees a valid,
 * non-empty payload.
 */
function normalizeForAnthropic(messages: ChatMessage[]): ChatMessage[] {
  const merged = mergeConsecutive(messages)
  while (merged.length > 0 && merged[0].role === 'assistant') {
    merged.shift()
  }
  if (merged.length === 0) {
    return [{ role: 'user', content: '(The customer has not sent a message yet.)' }]
  }
  return merged
}

/**
 * Call Anthropic's Messages endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export async function generateAnthropic(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args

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
        max_tokens: MAX_OUTPUT_TOKENS,
        messages: normalizeForAnthropic(messages).map((m) => ({
          role: m.role,
          content: toAnthropicContent(m.content),
        })),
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
  const text = data?.content
    ?.filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
  if (!text) {
    throw new AiError(t('ai.emptyResponse', { provider: 'Anthropic' }), {
      code: 'empty_response',
    })
  }
  // Anthropic reports input/output but no total — normalizeUsage sums.
  const usage = normalizeUsage({
    prompt: data?.usage?.input_tokens,
    completion: data?.usage?.output_tokens,
  })
  return { text, usage }
}
