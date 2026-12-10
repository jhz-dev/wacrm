import { describe, it, expect } from 'vitest'
import { mergeConsecutive, toOpenAiWireContent } from './shared'
import type { ChatMessage } from '../types'

describe('mergeConsecutive — multimodal', () => {
  it('lifts a string turn into parts and preserves order + the image part', () => {
    const merged = mergeConsecutive([
      { role: 'user', content: 'hola, ya pagué' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[Imagen adjunta: image/jpeg] el comprobante' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,AAA' },
          },
        ],
      },
    ])

    expect(merged).toHaveLength(1)
    expect(merged[0].role).toBe('user')
    // A template-string merge would stringify parts into
    // "[object Object]" and an image-dropping merge would lose the
    // attachment — both pinned here.
    expect(merged[0].content).toEqual([
      { type: 'text', text: 'hola, ya pagué' },
      { type: 'text', text: '[Imagen adjunta: image/jpeg] el comprobante' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
    ])
  })

  it('merges two parts turns without dropping images', () => {
    const merged = mergeConsecutive([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'foto 1' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,ONE' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'foto 2' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,TWO' } },
        ],
      },
    ])

    expect(merged).toHaveLength(1)
    const content = merged[0].content as Extract<ChatMessage['content'], unknown[]>
    expect(content).toHaveLength(4)
    expect(content.filter((p: any) => p.type === 'image_url')).toHaveLength(2)
    expect(content.map((p: any) => (p.type === 'text' ? p.text : p.image_url.url))).toEqual([
      'foto 1',
      'data:image/jpeg;base64,ONE',
      'foto 2',
      'data:image/jpeg;base64,TWO',
    ])
  })

  it('keeps the historical joined-string behaviour for text-only merges', () => {
    const merged = mergeConsecutive([
      { role: 'user', content: 'uno' },
      { role: 'user', content: 'dos' },
    ])
    expect(merged).toEqual([{ role: 'user', content: 'uno\n\ndos' }])
  })

  it('does not merge across roles', () => {
    const merged = mergeConsecutive([
      { role: 'user', content: 'pregunta' },
      { role: 'assistant', content: 'respuesta' },
    ])
    expect(merged).toHaveLength(2)
  })
})

describe('toOpenAiWireContent', () => {
  it('passes plain strings through untouched', () => {
    expect(toOpenAiWireContent('hola')).toBe('hola')
  })

  it('serializes parts to the OpenAI wire shape, detail only when set', () => {
    expect(
      toOpenAiWireContent([
        { type: 'text', text: 'mira' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } },
        { type: 'image_url', image_url: { url: 'https://cdn/x.jpg', detail: 'high' } },
      ]),
    ).toEqual([
      { type: 'text', text: 'mira' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,BBB' } },
      { type: 'image_url', image_url: { url: 'https://cdn/x.jpg', detail: 'high' } },
    ])
  })
})
