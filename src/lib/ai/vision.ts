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
 * Hard cap on image bytes inlined into a turn. 4 MB of raw bytes become
 * ~5.3 MB of base64 in the request body — big enough for any WhatsApp
 * photo (Meta already recompresses uploads) and small enough to stay
 * inside provider request limits and the webhook's after() budget.
 * Override with `VISION_MAX_IMAGE_BYTES` (STT-style deployment env).
 */
export const VISION_DEFAULT_MAX_IMAGE_BYTES = 4 * 1024 * 1024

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
 * Cheap, conservative vision-capability check by model ID.
 *
 * The known text-only list is the deepseek pure-chat line (verified
 * text-only on OpenRouter — see the header). IDs containing "vision"
 * (deepseek/deepseek-v4-flash-vision-exp) are exempt. Note the bias:
 * a deepseek model that DOES accept images (v4.1-flash) is still
 * classified text-only and its image turns route to the vision
 * fallback — the safe mistake (the image is still seen, no provider
 * 400). Everything else is assumed vision-capable: modern default chat
 * models (gpt-5.4-mini, claude-haiku-4-5, gemini) all see images, and
 * an unknown text-only model still can't crash the dispatch — the
 * provider error degrades through the normal AiError path.
 */
export function modelSupportsVision(model: string): boolean {
  const id = model.trim().toLowerCase()
  if (!id) return false
  if (id.includes('vision')) return true
  return !/^~?deepseek\//.test(id) && !/^~?deepseek-/.test(id)
}

/**
 * Default vision model for image turns (partrio preset, decision D7):
 * `google/gemini-3.5-flash` on OpenRouter — multimodal, cheap, same key
 * and base URL as the text model, so routing is a per-call model swap.
 * Referenced by `PRESET_PARTRIO.visionModel` (presets.ts).
 */
export const DEFAULT_VISION_MODEL = 'google/gemini-3.5-flash'

/**
 * The model image-bearing turns route to when `config.model` is
 * text-only, or null when there is no sensible fallback (→ the caller
 * strips images with a warning instead).
 *
 * Resolution: `AI_VISION_MODEL` env (deployment override; the literal
 * `none` opts out explicitly) → the OpenRouter multimodal default for
 * `openai_compatible` accounts (the partrio preset's world) → null for
 * native providers (their preset defaults already see images, and we
 * don't guess model IDs for an account's own openai/anthropic key).
 */
export function resolveVisionModel(config: {
  provider: AiProvider
}): string | null {
  const env = (process.env.AI_VISION_MODEL ?? '').trim()
  if (env) return env.toLowerCase() === 'none' ? null : env
  return config.provider === 'openai_compatible' ? DEFAULT_VISION_MODEL : null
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
