import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().in().order().limit() → { data, error }. The
 *  `record` out-param captures what `.in()` was actually asked for, so
 *  a query that silently drops 'audio' (or 'text') turns tests red
 *  instead of hiding behind an any-args stub. */
function fakeDb(
  rows: unknown[],
  record: { inArgs?: [string, unknown[]]; neqArgs?: [string, unknown] } = {},
): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    in: (column: string, values: unknown[]) => {
      record.inArgs = [column, values]
      return chain
    },
    neq: (column: string, value: unknown) => {
      record.neqArgs = [column, value]
      return chain
    },
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('includes transcribed voice notes, marked as transcriptions', async () => {
    const out = await buildConversationContext(
      fakeDb([
        {
          sender_type: 'customer',
          content_type: 'audio',
          content_text: 'hola, quiero precios',
        },
        { sender_type: 'customer', content_type: 'text', content_text: 'typo?' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'user', content: 'typo?' },
      {
        role: 'user',
        content: '[Voice note transcription] hola, quiero precios',
      },
    ])
  })

  it('excludes voice notes that were never transcribed', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_type: 'audio', content_text: null },
        { sender_type: 'customer', content_type: 'text', content_text: 'hi' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'hi' }])
  })

  it('scopes the query to text rows, transcribed audio rows AND image rows', async () => {
    const record: { inArgs?: [string, unknown[]] } = {}
    await buildConversationContext(fakeDb([], record), 'conv-1')
    // Removing 'audio' from the query starves follow-up turns of their
    // transcripts; removing 'image' starves them of the "customer sent a
    // photo" marker; removing 'text' starves everything. Pin all three.
    expect(record.inArgs).toEqual(['content_type', ['text', 'audio', 'image']])
  })

  it('includes persisted images as marked text turns (caption or bare)', async () => {
    const out = await buildConversationContext(
      fakeDb([
        {
          sender_type: 'customer',
          content_type: 'image',
          content_text: 'mire el comprobante',
        },
        { sender_type: 'customer', content_type: 'text', content_text: 'hola' },
        { sender_type: 'customer', content_type: 'image', content_text: null },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      { role: 'user', content: '[Imagen adjunta] (el modelo no pudo ver la imagen)' },
      { role: 'user', content: 'hola' },
      {
        role: 'user',
        content: '[Imagen adjunta] (el modelo no pudo ver la imagen) mire el comprobante',
      },
    ])
  })

  it('excludes the inbound row when asked (the dispatch re-attaches it)', async () => {
    const record: { neqArgs?: [string, unknown] } = {}
    await buildConversationContext(fakeDb([], record), 'conv-1', undefined, {
      excludeMessageId: 'wamid.img-1',
    })
    expect(record.neqArgs).toEqual(['message_id', 'wamid.img-1'])
  })

  it('does not filter by message_id without an exclusion', async () => {
    const record: { neqArgs?: [string, unknown] } = {}
    await buildConversationContext(fakeDb([], record), 'conv-1')
    expect(record.neqArgs).toBeUndefined()
  })
})
