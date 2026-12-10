import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  transcribeAudio,
  TranscribeError,
  STT_MAX_AUDIO_BYTES,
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
  it('POSTs multipart form-data to the OpenAI-compatible endpoint and trims the text', async () => {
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
    expect(init.headers).toMatchObject({ Authorization: 'Bearer sk-stt-test' })
    // A timeout guard must ride along on every provider call.
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const form = init.body as FormData
    expect(form.get('model')).toBe('openai/whisper-large-v3')
    const file = form.get('file') as File
    expect(file).toBeInstanceOf(File)
    // `audio/ogg; codecs=opus` — Meta's voice-note MIME — is normalized
    // to its base type and mapped to the .ogg extension.
    expect(file.type).toBe('audio/ogg')
    expect(file.name).toBe('voice-note.ogg')
  })

  it('honours STT_BASE_URL / STT_MODEL overrides', async () => {
    vi.stubEnv('STT_BASE_URL', 'https://stt.internal.example/v1/')
    vi.stubEnv('STT_MODEL', 'whisper-1')

    await transcribeAudio({ audioBuffer: Buffer.from('bytes') })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://stt.internal.example/v1/audio/transcriptions')
    expect((init.body as FormData).get('model')).toBe('whisper-1')
  })

  it('downloads from url+token first, then transcribes the bytes', async () => {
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
    const form = fetchMock.mock.calls[1][1].body as FormData
    expect((form.get('file') as File).name).toBe('voice-note.mp3')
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
