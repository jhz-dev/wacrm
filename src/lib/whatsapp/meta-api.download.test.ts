import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { downloadMedia } from './meta-api'

// Transfer-cap coverage for downloadMedia: when the caller passes
// `maxBytes` and the response DECLARES a bigger body (Content-Length),
// the download must be refused WITHOUT materializing the arrayBuffer —
// a 40 MB photo must never become a 40 MB heap allocation inside the
// webhook's after() block. When the header is absent the bytes are
// downloaded and the caller's post-download byteLength check remains
// the last line of defense.

function fakeResponse(opts: {
  ok?: boolean
  status?: number
  contentLength?: string | null
  contentType?: string | null
}) {
  const arrayBuffer = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer)
  const cancel = vi.fn(async () => {})
  const res = {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: {
      get: (key: string) => {
        const k = key.toLowerCase()
        if (k === 'content-length') return opts.contentLength ?? null
        if (k === 'content-type') return opts.contentType ?? null
        return null
      },
    },
    arrayBuffer,
    body: { cancel },
  } as unknown as Response
  return { res, arrayBuffer, cancel }
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('downloadMedia — maxBytes transfer cap', () => {
  it('refuses a declared-oversized body WITHOUT materializing it', async () => {
    const { res, arrayBuffer, cancel } = fakeResponse({
      contentLength: String(40 * 1024 * 1024),
      contentType: 'image/jpeg',
    })
    fetchMock.mockResolvedValue(res)

    await expect(
      downloadMedia({
        downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/big',
        accessToken: 'tok',
        maxBytes: 2 * 1024 * 1024,
      }),
    ).rejects.toThrow(/cap/i)

    expect(arrayBuffer).not.toHaveBeenCalled()
    // The connection is released, not left dangling mid-download.
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('downloads normally when the declared size fits the cap', async () => {
    const { res, arrayBuffer } = fakeResponse({
      contentLength: '1024',
      contentType: 'image/jpeg',
    })
    fetchMock.mockResolvedValue(res)

    const out = await downloadMedia({
      downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/ok',
      accessToken: 'tok',
      maxBytes: 2 * 1024 * 1024,
    })

    expect(arrayBuffer).toHaveBeenCalledOnce()
    expect(out.buffer.byteLength).toBe(3)
    expect(out.contentType).toBe('image/jpeg')
  })

  it('materializes when Content-Length is absent — the post-download check is the last line', async () => {
    const { res, arrayBuffer } = fakeResponse({
      contentLength: null,
      contentType: 'image/jpeg',
    })
    fetchMock.mockResolvedValue(res)

    const out = await downloadMedia({
      downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/unknown',
      accessToken: 'tok',
      maxBytes: 2 * 1024 * 1024,
    })

    expect(arrayBuffer).toHaveBeenCalledOnce()
    expect(out.buffer.byteLength).toBe(3)
  })

  it('ignores a junk Content-Length header', async () => {
    const { res, arrayBuffer } = fakeResponse({ contentLength: 'not-a-number' })
    fetchMock.mockResolvedValue(res)

    await downloadMedia({
      downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/junk',
      accessToken: 'tok',
      maxBytes: 2 * 1024 * 1024,
    })

    expect(arrayBuffer).toHaveBeenCalledOnce()
  })

  it('leaves callers without maxBytes completely unaffected', async () => {
    const { res, arrayBuffer } = fakeResponse({
      contentLength: String(90 * 1024 * 1024),
    })
    fetchMock.mockResolvedValue(res)

    const out = await downloadMedia({
      downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/huge',
      accessToken: 'tok',
    })

    expect(arrayBuffer).toHaveBeenCalledOnce()
    expect(out.buffer).toBeInstanceOf(Buffer)
  })
})
