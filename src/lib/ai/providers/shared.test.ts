import { describe, it, expect } from 'vitest'
import { mergeConsecutive, parseOpenAiToolCalls, toOpenAiWireContent } from './shared'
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

// ------------------------------------------------------------
// Tool loop (T4.4): mergeConsecutive jamás fusiona turnos con
// metadata de tools (los ids tool_call/tool_use emparejan 1:1 con
// turnos del provider) y los helpers de serialización OpenAI.
// ------------------------------------------------------------

describe('mergeConsecutive — tool loop', () => {
  const assistantToolCall: ChatMessage = {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'call_1', name: 'create_payment_link', args: { amount_cents: 100 } }],
  }
  const toolResult: ChatMessage = {
    role: 'tool',
    content: '{"ok":true}',
    toolCallId: 'call_1',
  }

  it('no fusiona dos turnos tool consecutivos (resultados paralelos)', () => {
    const out = mergeConsecutive([
      { role: 'user', content: 'dos cobros' },
      assistantToolCall,
      toolResult,
      { ...toolResult, toolCallId: 'call_2', content: '{"ok":false}' },
    ])
    expect(out).toHaveLength(4)
    expect(out[2].toolCallId).toBe('call_1')
    expect(out[3].toolCallId).toBe('call_2')
  })

  it('J2 FIX 4: fusiona assistant plain + assistant(toolCalls) preservando texto y metadata', () => {
    // Un contexto terminado en assistant seguido del assistant(tool_calls)
    // del loop produciría DOS assistants consecutivos → 400 en Anthropic.
    // La fusión correcta preserva el contenido (parts-aware) y los toolCalls.
    const out = mergeConsecutive([
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'texto previo' },
      assistantToolCall,
    ])
    expect(out).toHaveLength(2)
    expect(out[1].role).toBe('assistant')
    // El content vacío del turno de loop no aporta separadores fantasma.
    expect(out[1].content).toBe('texto previo')
    expect(out[1].toolCalls).toEqual(assistantToolCall.toolCalls)
  })

  it('J2 FIX 4: dos assistants CON toolCalls nunca se fusionan (sus results emparejan por id)', () => {
    const out = mergeConsecutive([
      { role: 'user', content: 'hola' },
      assistantToolCall,
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_2', name: 'create_payment_link', args: {} }],
      },
    ])
    expect(out).toHaveLength(3)
    expect(out[1].toolCalls?.[0].id).toBe('call_1')
    expect(out[2].toolCalls?.[0].id).toBe('call_2')
  })

  it('preserva toolCalls/toolCallId en la copia de salida', () => {
    const out = mergeConsecutive([{ role: 'user', content: 'x' }, assistantToolCall, toolResult])
    expect(out[1].toolCalls).toEqual(assistantToolCall.toolCalls)
    expect(out[2].toolCallId).toBe('call_1')
  })

  it('turnos plain siguen fusionándose igual que siempre', () => {
    const out = mergeConsecutive([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
    ])
    expect(out).toEqual([{ role: 'user', content: 'a\n\nb' }])
  })
})

describe('parseOpenAiToolCalls', () => {
  it('parsea arguments JSON y sintetiza ids ausentes con el índice', () => {
    const out = parseOpenAiToolCalls([
      { id: 'call_1', type: 'function', function: { name: 't1', arguments: '{"a":1}' } },
      { type: 'function', function: { name: 't2', arguments: '{}' } },
    ])
    expect(out).toEqual([
      { id: 'call_1', name: 't1', args: { a: 1 } },
      { id: 'call_1', name: 't2', args: {} },
    ])
  })

  it('arguments rotos → args {} (el executor valida y responde ES)', () => {
    const out = parseOpenAiToolCalls([
      { id: 'c', function: { name: 't', arguments: '{roto' } },
    ])
    expect(out).toEqual([{ id: 'c', name: 't', args: {} }])
  })

  it('sin tool_calls o lista vacía → undefined', () => {
    expect(parseOpenAiToolCalls(undefined)).toBeUndefined()
    expect(parseOpenAiToolCalls([])).toBeUndefined()
  })
})
