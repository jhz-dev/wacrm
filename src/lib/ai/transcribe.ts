// ============================================================
// Speech-to-text for inbound WhatsApp voice notes.
//
// partrio's Colombian SMB customers converse by voice note, and a
// voice note the AI can't read is a voice note the bot silently
// ignores. This module turns audio bytes into text through any
// OpenAI-compatible `POST /audio/transcriptions` endpoint so the
// auto-reply context can carry it like an ordinary customer message.
//
// PROVIDER CHOICE — OpenRouter is the default. Verified 2026-12-10
// against https://openrouter.ai/docs/guides/overview/multimodal/stt
// and https://openrouter.ai/docs/guides/features/compatibility:
//   - "OpenRouter supports the Audio Transcription API, accepting
//     multipart form uploads up to 25 MB" — the same OpenAI-compatible
//     wire format (`curl https://openrouter.ai/api/v1/audio/transcriptions
//     -F file="@audio.wav" -F model="openai/whisper-large-v3"`), so ONE
//     code path also serves openai.com, Groq, or a self-hosted
//     whisper.cpp server by overriding STT_BASE_URL.
//   - `openai/whisper-large-v3` is the model used in OpenRouter's own
//     documented curl example, hence the default.
//   - 25 MB multipart cap: "Multipart uploads are limited to 25 MB, the
//     same cap OpenAI enforces" (same source).
//
// Configuration is deployment-level env (STT_BASE_URL / STT_API_KEY /
// STT_MODEL / STT_TIMEOUT_MS), not per-account: `ai_configs` has no STT
// key column, and voice-note transcription is bot infrastructure rather
// than a tenant-selected feature. Because the base URL comes from the
// operator's own environment — not from tenant input like the chat
// adapter's `baseUrl` — the SSRF gate in providers/openai-compatible.ts
// deliberately does not apply here.
// ============================================================

import { extensionForMime } from '@/lib/media/filename'

export type TranscribeErrorCode =
  | 'stt_not_configured'
  | 'stt_unsupported_mime'
  | 'stt_too_large'
  | 'stt_download_failed'
  | 'stt_timeout'
  | 'stt_network_error'
  | 'stt_invalid_key'
  | 'stt_rate_limited'
  | 'stt_provider_error'
  | 'stt_empty_response'

/**
 * Typed error for every STT failure mode — the speech-to-text sibling of
 * `AiError`. `code` lets the auto-reply degrade on the specific reason
 * (oversized vs timeout vs not-configured) and tests branch cleanly.
 */
export class TranscribeError extends Error {
  readonly code: TranscribeErrorCode
  readonly status: number
  constructor(
    message: string,
    opts: { code: TranscribeErrorCode; status?: number },
  ) {
    super(message)
    this.name = 'TranscribeError'
    this.code = opts.code
    this.status = opts.status ?? 502
  }
}

/**
 * Hard cap on audio bytes handed to the STT provider. OpenRouter:
 * "Multipart uploads are limited to 25 MB, the same cap OpenAI enforces"
 * (https://openrouter.ai/docs/guides/overview/multimodal/stt). Past this
 * the request would be rejected upstream anyway — fail fast and let the
 * caller degrade instead of paying for the upload.
 */
export const STT_MAX_AUDIO_BYTES = 25 * 1024 * 1024

/** Default STT provider — see the header comment for the doc citations. */
export const STT_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
export const STT_DEFAULT_MODEL = 'openai/whisper-large-v3'

const DEFAULT_STT_TIMEOUT_MS = 15_000
const DEFAULT_STT_TOTAL_TIMEOUT_MS = 30_000

/**
 * Per-call provider timeout. Override with `STT_TIMEOUT_MS`.
 *
 * 15 s, not 60: this runs inside the webhook's `after()` block, whose
 * `maxDuration = 60` also has to cover the eligibility gates, the typing
 * indicator, the Meta media download, RAG retrieval and `generateReply`
 * (itself up to `AI_REQUEST_TIMEOUT_MS`, 30 s by default). A Whisper
 * call on a short voice note answers in a couple of seconds; anything
 * still running at 15 s is a hung provider, and the caller degrades.
 */
export function sttTimeoutMs(): number {
  const raw = Number(process.env.STT_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STT_TIMEOUT_MS
}

/**
 * Deadline for the WHOLE voice-note operation — resolve media URL,
 * download the bytes, transcribe. Override with `STT_TOTAL_TIMEOUT_MS`.
 *
 * 30 s default: paired with `generateReply`'s 30 s cap it keeps the
 * worst-case voice inbound inside the after() block's `maxDuration = 60`
 * budget. The per-call `sttTimeoutMs` bounds one provider request; this
 * bounds the pipeline, including the Meta legs that have no timeout of
 * their own.
 */
export function sttTotalTimeoutMs(): number {
  const raw = Number(process.env.STT_TOTAL_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STT_TOTAL_TIMEOUT_MS
}

/** Whether the deployment has STT credentials at all. Lets callers skip
 *  a voice note early (before paying the Meta download) when the bot
 *  simply can't transcribe — a deployment-config fact, not a per-message
 *  failure. */
export function sttConfigured(): boolean {
  return (process.env.STT_API_KEY ?? '').trim().length > 0
}

/** Append the OpenAI-compatible transcriptions path unless the
 *  operator already configured the full endpoint URL. */
export function sttEndpoint(baseUrl: string): string {
  const value = baseUrl.trim().replace(/\/+$/, '')
  return value.endsWith('/audio/transcriptions')
    ? value
    : `${value}/audio/transcriptions`
}

/**
 * Lower-case a MIME type, drop parameters (`audio/ogg; codecs=opus` →
 * `audio/ogg`) and refuse anything that isn't audio — feeding Whisper a
 * PDF is a configuration bug, not a transcription failure. Mirrors
 * `normalizeMimeType` in mirror-inbound-media.ts. Returns null when
 * absent (the provider then sniffs the bytes).
 */
export function normalizeAudioMime(value?: string | null): string | null {
  if (!value) return null
  const base = value.split(';')[0].trim().toLowerCase()
  if (!base.includes('/')) return null
  if (!base.startsWith('audio/')) {
    throw new TranscribeError(
      `MIME type ${base} cannot be transcribed — expected audio/*`,
      { code: 'stt_unsupported_mime', status: 415 },
    )
  }
  return base
}

interface TranscribeBaseArgs {
  /** Meta's MIME for the audio (e.g. `audio/ogg; codecs=opus`).
   *  Parameters are stripped; non-audio types are refused. */
  mimeType?: string | null
  /** Override the per-call timeout (defaults to `sttTimeoutMs()`). */
  timeoutMs?: number
  /** Outer operation deadline (e.g. the voice pipeline's
   *  `sttTotalTimeoutMs()` signal). Chained with the per-call timeout:
   *  whichever fires first aborts the fetches. */
  signal?: AbortSignal
}

/** Either the bytes in hand, or an authenticated URL to fetch them from. */
export type TranscribeAudioArgs =
  | (TranscribeBaseArgs & { audioBuffer: Uint8Array | Buffer })
  | (TranscribeBaseArgs & { url: string; token: string })

export interface TranscribeResult {
  /** The transcription, trimmed. Never empty — blank transcripts throw. */
  text: string
}

/**
 * Transcribe audio through an OpenAI-compatible `/audio/transcriptions`
 * endpoint (multipart form upload: `file` + `model`).
 *
 * Throws `TranscribeError` on every failure mode — never a bare Error —
 * so callers (the auto-reply dispatch) can degrade deliberately. The
 * timeout rides on an `AbortSignal`, so a hung provider can't pin the
 * webhook's `after()` block open past `STT_TIMEOUT_MS`.
 */
export async function transcribeAudio(
  args: TranscribeAudioArgs,
): Promise<TranscribeResult> {
  const apiKey = (process.env.STT_API_KEY ?? '').trim()
  if (!apiKey) {
    throw new TranscribeError(
      'Speech-to-text is not configured — set STT_API_KEY (optionally STT_BASE_URL / STT_MODEL).',
      { code: 'stt_not_configured', status: 503 },
    )
  }
  const baseUrl = (process.env.STT_BASE_URL ?? '').trim() || STT_DEFAULT_BASE_URL
  const model = (process.env.STT_MODEL ?? '').trim() || STT_DEFAULT_MODEL
  const timeoutMs = args.timeoutMs ?? sttTimeoutMs()
  // Chain the caller's operation deadline (when it passes one) with the
  // per-call timeout: whichever fires first aborts the fetches.
  const signal = args.signal
    ? AbortSignal.any([args.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  // Validate an explicitly-supplied MIME BEFORE spending any transfer.
  let mime = normalizeAudioMime(args.mimeType)

  let bytes: Uint8Array
  if ('audioBuffer' in args) {
    bytes = args.audioBuffer
  } else {
    let res: Response
    try {
      res = await fetch(args.url, {
        headers: { Authorization: `Bearer ${args.token}` },
        signal,
      })
    } catch (err) {
      throw toSttNetworkError(err)
    }
    if (!res.ok) {
      throw new TranscribeError(
        `Voice note download failed: ${res.status}`,
        { code: 'stt_download_failed', status: 502 },
      )
    }
    bytes = new Uint8Array(await res.arrayBuffer())
    // The caller's MIME wins; fall back to the CDN's content-type.
    mime ??= normalizeAudioMime(res.headers.get('content-type'))
  }

  if (bytes.byteLength > STT_MAX_AUDIO_BYTES) {
    throw new TranscribeError(
      `Audio is ${bytes.byteLength} bytes — over the ${STT_MAX_AUDIO_BYTES}-byte transcription cap`,
      { code: 'stt_too_large', status: 413 },
    )
  }

  const form = new FormData()
  const ext = extensionForMime(mime)
  form.append(
    'file',
    new Blob([bytes as BlobPart], { type: mime ?? 'application/octet-stream' }),
    `voice-note.${ext}`,
  )
  form.append('model', model)

  let res: Response
  try {
    res = await fetch(sttEndpoint(baseUrl), {
      method: 'POST',
      // No Content-Type header: fetch sets the multipart boundary itself.
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    })
  } catch (err) {
    throw toSttNetworkError(err)
  }

  if (!res.ok) throw await sttHttpError(res)

  const data = (await res.json().catch(() => null)) as { text?: unknown } | null
  const text = typeof data?.text === 'string' ? data.text.trim() : ''
  if (!text) {
    // Silence, unintelligible speech, or a provider hiccup — the caller
    // can't reply to an empty string, so surface it as a distinct code.
    throw new TranscribeError('STT provider returned an empty transcription', {
      code: 'stt_empty_response',
    })
  }
  return { text }
}

/** Map a fetch rejection (timeout / DNS / offline) to a typed error.
 *  Mirrors `toNetworkError` in providers/shared.ts. */
function toSttNetworkError(err: unknown): TranscribeError {
  if (
    (err instanceof DOMException && err.name === 'TimeoutError') ||
    (err instanceof Error && err.name === 'AbortError')
  ) {
    return new TranscribeError('Speech-to-text request timed out', {
      code: 'stt_timeout',
      status: 504,
    })
  }
  const msg = err instanceof Error ? err.message : String(err)
  return new TranscribeError(`Speech-to-text provider unreachable: ${msg}`, {
    code: 'stt_network_error',
    status: 502,
  })
}

/** Build a typed error from a non-2xx STT response, pulling the
 *  provider's own message out of the JSON body when present. Mirrors
 *  `providerHttpError` in providers/shared.ts (OpenRouter/OpenAI error
 *  shape: `{ error: { message } }`). */
async function sttHttpError(res: Response): Promise<TranscribeError> {
  let detail = ''
  try {
    const body = (await res.json()) as {
      error?: { message?: string } | string
    }
    detail =
      typeof body?.error === 'string' ? body.error : (body?.error?.message ?? '')
  } catch {
    // Non-JSON error body — fall back to the status line.
  }

  const { status } = res
  const code: TranscribeErrorCode =
    status === 401 || status === 403
      ? 'stt_invalid_key'
      : status === 429
        ? 'stt_rate_limited'
        : 'stt_provider_error'
  const base = `Speech-to-text provider error (${status})`
  return new TranscribeError(detail ? `${base}: ${detail}` : base, {
    code,
    status: code === 'stt_invalid_key' ? 401 : code === 'stt_rate_limited' ? 429 : 502,
  })
}
