// ============================================================
// Speech-to-text for inbound WhatsApp voice notes.
//
// Chatteo's Colombian SMB customers converse by voice note, and a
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
import {
  hostOfUrl,
  isMistralHost,
  isNanHost,
  isOpenRouterHost,
} from './providers/base-url'
import { openRouterRoutingForBaseUrl } from './platform'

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
  readonly upstreamStatus?: number
  constructor(
    message: string,
    opts: { code: TranscribeErrorCode; status?: number; upstreamStatus?: number },
  ) {
    super(message)
    this.name = 'TranscribeError'
    this.code = opts.code
    this.status = opts.status ?? 502
    this.upstreamStatus = opts.upstreamStatus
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
export const STT_FALLBACK_DEFAULT_BASE_URL = 'https://api.mistral.ai/v1'
export const STT_FALLBACK_DEFAULT_MODEL = 'voxtral-mini-transcribe-3'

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

interface SttProviderConfig {
  baseUrl: string
  model: string
  apiKey: string
  host: string | null
}

function envValue(name: string): string | null {
  const value = process.env[name]?.trim()
  return value ? value : null
}

function resolveSttKey(
  host: string | null,
  explicitEnv: string,
): string | null {
  const explicit = envValue(explicitEnv)
  if (explicit) return explicit
  if (isOpenRouterHost(host)) {
    return envValue('AI_PLATFORM_API_KEY') ?? envValue('OPENROUTER_API_KEY')
  }
  if (isMistralHost(host)) return envValue('MISTRAL_API_KEY')
  // NAN_API_KEY is only ever sent to *.nan.builders.
  if (isNanHost(host)) return envValue('NAN_API_KEY')
  return null
}

function resolveSttPrimaryConfig(): SttProviderConfig | null {
  const baseUrl = envValue('STT_BASE_URL') ?? STT_DEFAULT_BASE_URL
  const host = hostOfUrl(baseUrl)
  const apiKey = resolveSttKey(host, 'STT_API_KEY')
  if (!apiKey) return null
  const model = envValue('STT_MODEL') ?? STT_DEFAULT_MODEL
  return { baseUrl, model, apiKey, host }
}

function resolveSttFallbackConfig(): SttProviderConfig | null {
  const explicitBase = envValue('STT_FALLBACK_BASE_URL')
  const explicitKey = envValue('STT_FALLBACK_API_KEY')
  const explicitModel = envValue('STT_FALLBACK_MODEL')
  if (!explicitBase && !explicitKey && !explicitModel) return null

  const baseUrl = explicitBase ?? STT_FALLBACK_DEFAULT_BASE_URL
  const host = hostOfUrl(baseUrl)
  let apiKey = explicitKey
  if (!apiKey && isMistralHost(host)) apiKey = envValue('MISTRAL_API_KEY')
  else if (!apiKey && isNanHost(host)) apiKey = envValue('NAN_API_KEY')
  else if (!apiKey && isOpenRouterHost(host)) {
    apiKey = envValue('AI_PLATFORM_API_KEY') ?? envValue('OPENROUTER_API_KEY')
  }
  if (!apiKey) return null

  const model = explicitModel ?? STT_FALLBACK_DEFAULT_MODEL
  return { baseUrl, model, apiKey, host }
}

/** Whether the deployment has STT credentials at all (primary or
 *  fallback, resolved host-aware — never only raw STT_API_KEY). Lets
 *  callers skip a voice note early (before paying the Meta download)
 *  when the bot simply can't transcribe — a deployment-config fact, not
 *  a per-message failure. */
export function sttConfigured(): boolean {
  return resolveSttPrimaryConfig() !== null || resolveSttFallbackConfig() !== null
}

const STT_FORMAT_BY_MIME: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/webm': 'webm',
  'audio/aac': 'aac',
}

function sttFormatForMime(mime: string | null): string | null {
  if (!mime) return null
  return STT_FORMAT_BY_MIME[mime] ?? null
}

function isRetryableSttError(err: unknown): boolean {
  if (!(err instanceof TranscribeError)) return false
  if (
    err.code === 'stt_too_large' ||
    err.code === 'stt_unsupported_mime' ||
    err.code === 'stt_not_configured' ||
    err.code === 'stt_download_failed' ||
    err.code === 'stt_empty_response'
  ) {
    return false
  }
  if (err.upstreamStatus !== undefined) {
    const status = err.upstreamStatus
    return (
      status === 401 ||
      status === 402 ||
      status === 403 ||
      status === 429 ||
      status >= 500
    )
  }
  return (
    err.code === 'stt_invalid_key' ||
    err.code === 'stt_rate_limited' ||
    err.code === 'stt_provider_error' ||
    err.code === 'stt_network_error' ||
    err.code === 'stt_timeout'
  )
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
  const primary = resolveSttPrimaryConfig()
  const fallback = resolveSttFallbackConfig()
  const firstConfig = primary ?? fallback
  if (!firstConfig) {
    throw new TranscribeError(
      'Speech-to-text is not configured — set STT_API_KEY (optionally STT_BASE_URL / STT_MODEL).',
      { code: 'stt_not_configured', status: 503 },
    )
  }
  const secondConfig = primary && fallback ? fallback : null

  const timeoutMs = args.timeoutMs ?? sttTimeoutMs()
  const makeSignal = (): AbortSignal =>
    // Chain the caller's operation deadline (when it passes one) with the
    // per-call timeout: whichever fires first aborts the fetches.
    args.signal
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
        signal: makeSignal(),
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

  const attempt = (config: SttProviderConfig): Promise<TranscribeResult> =>
    transcribeWithProvider(config, bytes, mime, makeSignal())

  try {
    return await attempt(firstConfig)
  } catch (err) {
    if (
      !secondConfig ||
      !isRetryableSttError(err) ||
      args.signal?.aborted === true
    ) {
      throw err
    }
    return attempt(secondConfig)
  }
}

async function transcribeWithProvider(
  config: SttProviderConfig,
  bytes: Uint8Array,
  mime: string | null,
  signal: AbortSignal,
): Promise<TranscribeResult> {
  // OpenRouter supports per-request ZDR on STT via the JSON base64 wire
  // (`input_audio` + `provider`); mapped formats use JSON, everything
  // else (or other hosts / STT_ZDR=false) keeps the multipart form.
  const routing = isOpenRouterHost(config.host)
    ? openRouterRoutingForBaseUrl(config.baseUrl, 'STT_ZDR')
    : undefined
  const format = routing ? sttFormatForMime(mime) : null

  let res: Response
  try {
    if (routing && format) {
      res = await fetch(sttEndpoint(config.baseUrl), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          input_audio: {
            data: Buffer.from(bytes).toString('base64'),
            format,
          },
          provider: routing,
        }),
        signal,
      })
    } else {
      const form = new FormData()
      const ext = extensionForMime(mime)
      form.append(
        'file',
        new Blob([bytes as BlobPart], {
          type: mime ?? 'application/octet-stream',
        }),
        `voice-note.${ext}`,
      )
      form.append('model', config.model)
      res = await fetch(sttEndpoint(config.baseUrl), {
        method: 'POST',
        // No Content-Type header: fetch sets the multipart boundary itself.
        headers: { Authorization: `Bearer ${config.apiKey}` },
        body: form,
        signal,
      })
    }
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
    upstreamStatus: status,
  })
}
