import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  transcribeAudio,
  TranscribeError,
  STT_MAX_AUDIO_BYTES,
  sttConfigured,
  sttEndpoint,
} from './transcribe'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('STT_API_KEY', 'sk-stt-test')
  fetchMock.mockResolvedValue(jsonResponse({ text: 'hola' }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('transcribeAudio — happy path', () => {
  it('POSTs OpenRouter JSON base64 with ZDR provider options and trims the text', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ text: '  hola, quiero precios  ' }))

    const result = await transcribeAudio({
      audioBuffer: Buffer.from('fake-opus-bytes'),
      mimeType: 'audio/ogg; codecs=opus',
    })

    expect(result).toEqual({ text: 'hola, quiero precios' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer sk-stt-test',
      'Content-Type': 'application/json',
    })
    // A timeout guard must ride along on every provider call.
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const body = JSON.parse(init.body as string) as {
      model: string
      input_audio: { data: string; format: string }
      provider: Record<string, unknown>
    }
    expect(body.model).toBe('openai/whisper-large-v3')
    expect(body.input_audio).toEqual({
      data: Buffer.from('fake-opus-bytes').toString('base64'),
      format: 'ogg',
    })
    expect(body.provider).toEqual({ zdr: true, data_collection: 'deny' })
  })

  it('includes provider.only from AI_PLATFORM_PROVIDER_ONLY and honours STT_ZDR=false', async () => {
    vi.stubEnv('AI_PLATFORM_PROVIDER_ONLY', 'mistral,cohere')
    await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      mimeType: 'audio/mpeg',
    })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string)
    expect(body.input_audio.format).toBe('mp3')
    expect(body.provider).toEqual({
      zdr: true,
      data_collection: 'deny',
      only: ['mistral', 'cohere'],
    })

    fetchMock.mockResolvedValue(jsonResponse({ text: 'hola' }))
    vi.stubEnv('STT_ZDR', 'false')
    await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      mimeType: 'audio/ogg',
    })
    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe('https://openrouter.ai/api/v1/audio/transcriptions')
    const form = init.body as FormData
    expect(form.get('model')).toBe('openai/whisper-large-v3')
    expect((form.get('file') as File).name).toBe('voice-note.ogg')
  })

  it('falls back to multipart for unmapped audio MIME types on OpenRouter', async () => {
    await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      mimeType: 'audio/3gpp',
    })
    const init = fetchMock.mock.calls[0][1]
    expect(init.body).toBeInstanceOf(FormData)
  })

  it('honours STT_BASE_URL / STT_MODEL overrides (non-OpenRouter stays multipart)', async () => {
    vi.stubEnv('STT_BASE_URL', 'https://stt.internal.example/v1/')
    vi.stubEnv('STT_MODEL', 'whisper-1')

    await transcribeAudio({ audioBuffer: Buffer.from('bytes') })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://stt.internal.example/v1/audio/transcriptions')
    const form = init.body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(form.get('model')).toBe('whisper-1')
  })

  it('downloads from url+token first, then transcribes the bytes (OpenRouter JSON)', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ text: 'descargado y transcrito' }))

    const result = await transcribeAudio({
      url: 'https://lookaside.fbsbx.com/whatsapp/voice-1',
      token: 'meta-token',
    })

    expect(result).toEqual({ text: 'descargado y transcrito' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [dlUrl, dlInit] = fetchMock.mock.calls[0]
    expect(dlUrl).toBe('https://lookaside.fbsbx.com/whatsapp/voice-1')
    expect(dlInit.headers).toMatchObject({ Authorization: 'Bearer meta-token' })
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string)
    expect(body.input_audio).toEqual({
      data: Buffer.from([1, 2, 3]).toString('base64'),
      format: 'mp3',
    })
  })
})

describe('transcribeAudio — host-aware key resolution', () => {
  it('uses AI_PLATFORM_API_KEY for the default OpenRouter host when STT_API_KEY is absent', async () => {
    vi.stubEnv('STT_API_KEY', '')
    vi.stubEnv('AI_PLATFORM_API_KEY', 'or-key')
    expect(sttConfigured()).toBe(true)
    await transcribeAudio({ audioBuffer: Buffer.from('bytes') })
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer or-key')
  })

  it('never sends NAN_API_KEY to OpenRouter (fails not configured)', async () => {
    vi.stubEnv('STT_API_KEY', '')
    vi.stubEnv('NAN_API_KEY', 'nan-secret')
    expect(sttConfigured()).toBe(false)
    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch(
      (e) => e,
    )
    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_not_configured')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('allows NAN_API_KEY only on a *.nan.builders STT host', async () => {
    vi.stubEnv('STT_API_KEY', '')
    vi.stubEnv('NAN_API_KEY', 'nan-key')
    vi.stubEnv('STT_BASE_URL', 'https://api.nan.builders/v1')
    expect(sttConfigured()).toBe(true)
    await transcribeAudio({ audioBuffer: Buffer.from('bytes') })
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.nan.builders/v1/audio/transcriptions',
    )
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer nan-key')
  })
})

describe('transcribeAudio — fallback provider', () => {
  it('retries once against Mistral fallback on a retryable failure (multipart)', async () => {
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'down' } }, 503))
      .mockResolvedValueOnce(jsonResponse({ text: 'transcripcion fallback' }))

    const result = await transcribeAudio({
      audioBuffer: Buffer.from('voice-bytes'),
      mimeType: 'audio/ogg; codecs=opus',
    })
    expect(result).toEqual({ text: 'transcripcion fallback' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [url, init] = fetchMock.mock.calls[1]
    expect(url).toBe('https://api.mistral.ai/v1/audio/transcriptions')
    expect(init.headers).toMatchObject({ Authorization: 'Bearer fb-key' })
    const form = init.body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(form.get('model')).toBe('voxtral-mini-transcribe-3')
    expect((form.get('file') as File).name).toBe('voice-note.ogg')
  })

  it('uses MISTRAL_API_KEY for a configured Mistral fallback host', async () => {
    vi.stubEnv('STT_FALLBACK_BASE_URL', 'https://api.mistral.ai/v1')
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-env')
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'bad key' } }, 401))
      .mockResolvedValueOnce(jsonResponse({ text: 'ok from mistral' }))

    const result = await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      mimeType: 'audio/mpeg',
    })
    expect(result).toEqual({ text: 'ok from mistral' })
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe(
      'Bearer mistral-env',
    )
  })

  it('keeps stt_invalid_key when both primary and fallback reject the key', async () => {
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'bad 1' } }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'bad 2' } }, 401))

    const err = await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
    }).catch((e) => e)
    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_invalid_key')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws the provider error when both attempts fail retryably', async () => {
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'down' } }, 503))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'down too' } }, 503))

    const err = await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
    }).catch((e) => e)
    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_provider_error')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not fall back when the outer deadline already aborted', async () => {
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    const controller = new AbortController()
    controller.abort()
    fetchMock.mockRejectedValue(new DOMException('Aborted', 'AbortError'))

    const err = await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      signal: controller.signal,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_timeout')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('never falls back for too_large / unsupported_mime', async () => {
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    const tooLarge = await transcribeAudio({
      audioBuffer: Buffer.alloc(STT_MAX_AUDIO_BYTES + 1),
    }).catch((e) => e)
    expect((tooLarge as TranscribeError).code).toBe('stt_too_large')
    expect(fetchMock).not.toHaveBeenCalled()

    const badMime = await transcribeAudio({
      audioBuffer: Buffer.from('pdf'),
      mimeType: 'application/pdf',
    }).catch((e) => e)
    expect((badMime as TranscribeError).code).toBe('stt_unsupported_mime')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses the fallback as the only provider when primary is not configured', async () => {
    vi.stubEnv('STT_API_KEY', '')
    vi.stubEnv('STT_FALLBACK_API_KEY', 'fb-key')
    fetchMock.mockResolvedValueOnce(jsonResponse({ text: 'solo fallback' }))
    expect(sttConfigured()).toBe(true)
    const result = await transcribeAudio({
      audioBuffer: Buffer.from('bytes'),
      mimeType: 'audio/ogg',
    })
    expect(result).toEqual({ text: 'solo fallback' })
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.mistral.ai/v1/audio/transcriptions',
    )
  })
})

describe('transcribeAudio — guardrails', () => {
  it('refuses audio over the 25 MB multipart cap without calling the provider', async () => {
    const oversized = Buffer.alloc(STT_MAX_AUDIO_BYTES + 1)

    const err = await transcribeAudio({ audioBuffer: oversized }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_too_large')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a non-audio MIME type without calling the provider', async () => {
    const err = await transcribeAudio({
      audioBuffer: Buffer.from('pdf-bytes'),
      mimeType: 'application/pdf',
    }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_unsupported_mime')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws a typed error when no STT_API_KEY is configured', async () => {
    vi.stubEnv('STT_API_KEY', '')

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_not_configured')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('transcribeAudio — provider failures', () => {
  it('maps a 401 to stt_invalid_key', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { message: 'bad key' } }, 401),
    )

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_invalid_key')
    expect((err as TranscribeError).message).toContain('bad key')
  })

  it('maps a 429 to stt_rate_limited', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'slow down' } }, 429))

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect((err as TranscribeError).code).toBe('stt_rate_limited')
  })

  it('maps a 5xx to stt_provider_error with the provider detail', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { message: 'Provider returned error' } }, 502),
    )

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_provider_error')
    expect((err as TranscribeError).status).toBe(502)
    expect((err as TranscribeError).message).toContain('Provider returned error')
  })

  it('maps an abort-by-timeout to stt_timeout', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'))

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect(err).toBeInstanceOf(TranscribeError)
    expect((err as TranscribeError).code).toBe('stt_timeout')
    expect((err as TranscribeError).status).toBe(504)
  })

  it('maps a network rejection to stt_network_error', async () => {
    fetchMock.mockRejectedValue(new Error('fetch failed'))

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect((err as TranscribeError).code).toBe('stt_network_error')
  })

  it('throws stt_empty_response when the provider returns blank text', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ text: '   ' }))

    const err = await transcribeAudio({ audioBuffer: Buffer.from('bytes') }).catch((e) => e)

    expect((err as TranscribeError).code).toBe('stt_empty_response')
  })

  it('maps a failed url download to stt_download_failed', async () => {
    fetchMock.mockResolvedValue(new Response('gone', { status: 404 }))

    const err = await transcribeAudio({ url: 'https://cdn.test/voice', token: 'tok' }).catch(
      (e) => e,
    )

    expect((err as TranscribeError).code).toBe('stt_download_failed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('sttEndpoint', () => {
  it('appends the transcriptions path and tolerates full endpoints / trailing slashes', () => {
    expect(sttEndpoint('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/audio/transcriptions',
    )
    expect(sttEndpoint('https://openrouter.ai/api/v1/')).toBe(
      'https://openrouter.ai/api/v1/audio/transcriptions',
    )
    expect(sttEndpoint('https://x.test/v1/audio/transcriptions')).toBe(
      'https://x.test/v1/audio/transcriptions',
    )
  })
})
