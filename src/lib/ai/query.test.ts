import { describe, it, expect } from 'vitest'
import { latestUserMessage, recentUserMessages } from './query'

describe('latestUserMessage', () => {
  it('returns the most recent user turn', () => {
    expect(
      latestUserMessage([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'latest' },
      ]),
    ).toBe('latest')
  })

  it('falls back to the last message when none are user', () => {
    expect(
      latestUserMessage([{ role: 'assistant', content: 'only assistant' }]),
    ).toBe('only assistant')
  })

  it('returns empty string for no messages', () => {
    expect(latestUserMessage([])).toBe('')
  })
})

describe('recentUserMessages', () => {
  it('devuelve los últimos N turnos del cliente en orden cronológico', () => {
    expect(
      recentUserMessages(
        [
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'user', content: 'u2' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u3' },
        ],
        2,
      ),
    ).toBe('u2\nu3')
  })

  it('tope default = 4 turnos del cliente', () => {
    const msgs = [1, 2, 3, 4, 5, 6].map((n) => ({
      role: 'user' as const,
      content: `u${n}`,
    }))
    expect(recentUserMessages(msgs)).toBe('u3\nu4\nu5\nu6')
  })

  it('ignora turnos del asistente y vacíos', () => {
    expect(
      recentUserMessages([
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: '   ' },
        { role: 'user', content: 'real' },
      ]),
    ).toBe('real')
  })

  it('aplana turnos multimodales a su proyección de texto', () => {
    expect(
      recentUserMessages([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hola' },
            { type: 'image_url', image_url: { url: 'http://x/y.png' } },
          ],
        },
      ]),
    ).toBe('hola')
  })

  it('vacío si no hay turnos del cliente', () => {
    expect(recentUserMessages([{ role: 'assistant', content: 'a' }])).toBe('')
    expect(recentUserMessages([])).toBe('')
  })
})
