// ============================================================
// Vision support for inbound WhatsApp images (chain F2).
//
// Colombian SMB customers send PHOTOS over WhatsApp constantly —
// payment receipts ("comprobantes"), product shots, catalogs. Before
// this module an inbound image never reached the model: the context
// only carried text. Now the auto-reply dispatch downloads the image
// from Meta, inlines it as a base64 data URL on the customer's turn
// (providers can't be given Meta's authenticated CDN URL — the fetch
// happens server-side with a Bearer token the provider would never
// send), and `generateReply` routes the call to a vision-capable model
// when the account's configured one is text-only.
//
// MODEL FACTS — verified 2026-12-10 against the OpenRouter models API
// (https://openrouter.ai/api/v1/models, `architecture.input_modalities`):
//   - deepseek/deepseek-v4-flash (preset default, decision D7):
//     ["text"] ONLY — a pure chat model, it cannot see images.
//   - google/gemini-3.5-flash: ["text","image"], $1.50/M prompt
//     tokens — the cheap multimodal default the preset routes image
//     turns to. (google/gemini-3.5-flash-lite is cheaper still but we
//     prefer full flash quality for reading payment receipts.)
//
// Failure contract mirrors the STT pipeline (`transcribe.ts`): every
// degradation is a TEXT turn, never a throw — an image the bot can't
// process must not cost the customer a reply.
// ============================================================

import { IMAGE_UNSEEN_NOTE } from './defaults'
import {
  contentText,
  hasImageParts,
  type AiProvider,
  type ChatMessage,
} from './types'

/**
 * Hard cap on image bytes inlined into a turn. 2 MB of raw bytes become
 * ~2.7 MB of base64 in the request body. WhatsApp already recompresses
 * inbound photos (typical 100–500 KB), so 2 MB is ample headroom while
 * halving the RAM/base64 footprint of the previous 4 MB default — this
 * runs inside a serverless webhook where every concurrent photo is a
 * heap spike. Override with `VISION_MAX_IMAGE_BYTES` (STT-style
 * deployment env).
 */
export const VISION_DEFAULT_MAX_IMAGE_BYTES = 2 * 1024 * 1024

export function visionMaxImageBytes(): number {
  const raw = Number(process.env.VISION_MAX_IMAGE_BYTES)
  return Number.isFinite(raw) && raw > 0 ? raw : VISION_DEFAULT_MAX_IMAGE_BYTES
}

const DEFAULT_VISION_TOTAL_TIMEOUT_MS = 20_000

/**
 * Deadline for the WHOLE image operation (Meta resolve + CDN download).
 * Shorter than the STT pipeline's 30 s because there is no third-party
 * inference call here — only Meta legs — and `generateReply` still needs
 * its own budget inside the webhook's `maxDuration = 60`. Override with
 * `VISION_TOTAL_TIMEOUT_MS`.
 */
export function visionTotalTimeoutMs(): number {
  const raw = Number(process.env.VISION_TOTAL_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_VISION_TOTAL_TIMEOUT_MS
}

/**
 * Documented vision-capable model patterns (OpenRouter slug style).
 * Families verified as image-input on the OpenRouter models API or the
 * vendor docs: gemini-*, claude-* (all Claude 3+), gpt-4o*, gpt-4.1*,
 * gpt-5*, gpt-4-turbo, OpenAI o1/o3/o4 reasoning line, llama-3.2-vision
 * and llama-4 (multimodal), qwen*-vl, pixtral, and anything explicitly
 * named "*vision*" (deepseek-v4-flash-vision-exp).
 */
const VISION_CAPABLE_PATTERNS: readonly RegExp[] = [
  /vision/,
  /gemini/,
  /claude/,
  /gpt-4o/,
  /gpt-4\.1/,
  /gpt-4-turbo/,
  /gpt-5/,
  /(^|\/)o[134](-|$)/,
  /llama-?(3\.2|4)/,
  /qwen.*vl/,
  /qwen.*flash/,
  /^mistral-small-(latest|4|2603)/,
  /pixtral/,
]

/**
 * Documented text-only patterns. The deepseek pure-chat line is
 * verified text-only (OpenRouter `input_modalities: ["text"]` for
 * deepseek/deepseek-v4-flash, 2026-12-10); IDs containing "vision" are
 * exempt via the capable list taking precedence below.
 */
const KNOWN_TEXT_ONLY_PATTERNS: readonly RegExp[] = [
  /^~?deepseek\//,
  /^~?deepseek-/,
]

/**
 * Vision-capability check by model ID, with a DELIBERATE conservative
 * bias: an UNKNOWN model (neither capable-list nor text-only-list) is
 * treated as vision-LESS. Rationale — an unknown model that secretly
 * accepts images costs one rerouted/stripped turn; an unknown text-only
 * model fed image parts costs a provider 400 that silently kills the
 * customer's reply. Degrading with the "el modelo no pudo ver la imagen"
 * note is always the cheaper mistake.
 */
export function modelSupportsVision(model: string): boolean {
  const id = model.trim().toLowerCase()
  if (!id) return false
  if (VISION_CAPABLE_PATTERNS.some((re) => re.test(id))) return true
  if (KNOWN_TEXT_ONLY_PATTERNS.some((re) => re.test(id))) return false
  // Unknown → assume text-only (see the bias note above).
  return false
}

/**
 * Default vision model for image turns (Chatteo preset, decision D7):
 * `google/gemini-3.8-flash` on OpenRouter — multimodal, same key and
 * base URL as the text model, so routing is a per-call model swap.
 * Override with `AI_VISION_MODEL` (e.g. the cheaper `qwen/qwen3.8-flash`).
 * Referenced by `PRESET_CHATTEO.visionModel` (presets.ts).
 */
export const DEFAULT_VISION_MODEL = 'google/gemini-3.8-flash'

/** True when the base URL points at openrouter.ai (or a subdomain).
 *  The built-in vision default is an OpenRouter model ID — it only
 *  exists there, so it must never be sent to another gateway. */
export function isOpenRouterBaseUrl(baseUrl?: string | null): boolean {
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase()
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai')
  } catch {
    return false
  }
}

/**
 * The model image-bearing turns route to when `config.model` is
 * vision-less, or null when there is no sensible fallback (→ the caller
 * strips images with a warning instead).
 *
 * Resolution order (FIX 2):
 *  1. `config.visionModel` — the account's own choice (set by the preset
 *     builder or an in-memory override; there is no DB column). An
 *     explicit selection is trusted on any host.
 *  2. `AI_VISION_MODEL` env — the operator's deployment-level choice
 *     (the literal `none` opts out). Names a model that exists on THEIR
 *     gateway, so it is not host-gated either.
 *  3. The built-in OpenRouter default — an OpenRouter model ID, so it
 *     applies ONLY when the account actually talks to openrouter.ai
 *     (FIX 1a). A BYOK account on Groq/Together/vLLM gets null and
 *     degrades to strip+note instead of a guaranteed 400 swap.
 */
export function resolveVisionModel(config: {
  provider: AiProvider
  baseUrl?: string | null
  visionModel?: string | null
}): string | null {
  const own = config.visionModel?.trim()
  if (own) return own

  const env = (process.env.AI_VISION_MODEL ?? '').trim()
  if (env) return env.toLowerCase() === 'none' ? null : env

  return config.provider === 'openai_compatible' &&
    isOpenRouterBaseUrl(config.baseUrl)
    ? DEFAULT_VISION_MODEL
    : null
}

/**
 * Last-resort degradation when a vision-less model has no fallback:
 * rewrite image-bearing turns as plain text, appending the unseen note
 * so the model KNOWS an attachment it can't see was sent (and the
 * customer's caption survives). Pure — never mutates the input.
 */
export function stripImageParts(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (!hasImageParts(m.content)) return m
    const text = contentText(m.content).trim()
    return {
      role: m.role,
      content: text ? `${text}\n${IMAGE_UNSEEN_NOTE}` : IMAGE_UNSEEN_NOTE,
    }
  })
}

/** Inline image bytes as a base64 data URL (the form both OpenAI's
 *  `image_url.url` and our Anthropic adapter accept). */
export function imageDataUrl(
  bytes: Uint8Array | Buffer,
  mimeType: string,
): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`
}
