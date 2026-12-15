import { describe, it, expect } from 'vitest'
import {
  findUnsupportedPriceAmounts,
  findUnsupportedPriceReply,
} from './guardrails'

describe('findUnsupportedPriceReply', () => {
  it('flags an invented COP price not backed by active KB', () => {
    const res = findUnsupportedPriceReply(
      'El plan cuesta $150.000 COP.',
      ['Plan básico: $50.000 COP'],
    )
    expect(res.flagged).toBe(true)
    expect(res.offendingAmounts).toEqual(['150000'])
    expect(res.offendingValues).toEqual([150000])
    expect(res.hasPriceLanguage).toBe(true)
  })

  it.each([
    ['El plan cuesta $50.000 COP.', 'Plan básico: $50.000 COP'],
    ['Son 50 mil pesos, precio especial.', 'Precio: $50.000'],
    ['Sale 50k', 'Vale 50.000 pesos'],
    ['Son $ 50,000', '50.000'],
    ['Son $50.000,00', '50.000'],
    ['Son COP 50.000', 'Plan básico: 50.000 COP'],
    ['Son 1.5 millones', 'Plan anual: $1.500.000'],
  ])('passes a supported price: %s', (reply, kb) => {
    const res = findUnsupportedPriceReply(reply, [kb])
    expect(res.flagged).toBe(false)
    expect(res.offendingAmounts).toEqual([])
  })

  it('flags only the unsupported amounts in a multi-price reply', () => {
    const res = findUnsupportedPriceReply(
      'Son $49.900 y el envío $12.000.',
      ['Plan: $49.900'],
    )
    expect(res.flagged).toBe(true)
    expect(res.offendingAmounts).toEqual(['12000'])
  })

  it('flags a bare amount when a price keyword is in the same sentence', () => {
    const res = findUnsupportedPriceReply('El precio es 75000', [
      'Precio: $50.000',
    ])
    expect(res.flagged).toBe(true)
    expect(res.offendingAmounts).toEqual(['75000'])
  })

  it('flags every price-like amount when there is no KB at all', () => {
    const res = findUnsupportedPriceReply('Te sale 50 mil', [])
    expect(res.flagged).toBe(true)
    expect(res.offendingAmounts).toEqual(['50000'])
  })

  it('allows amounts only from trustedContext when explicitly supplied', () => {
    const res = findUnsupportedPriceReply('Cuesta $75.000', [], {
      trustedContext: 'Lista de precios: $75.000',
    })
    expect(res.flagged).toBe(false)
  })

  it('does not authorize an amount just because it appears in untrusted memory/context', () => {
    // Memory is intentionally not an option: only active KB (or explicit
    // trustedContext) authorizes prices.
    const res = findUnsupportedPriceReply('Cuesta $75.000', [
      'Atención de lunes a viernes.',
    ])
    expect(res.flagged).toBe(true)
    expect(res.offendingAmounts).toEqual(['75000'])
  })

  describe('false-positive protection', () => {
    it.each([
      ['Tu pedido 12345 llega el 15/12/2026 a las 3:30 pm. Llámanos al +57 300 123 4567.'],
      ['El código #987654321 ya fue enviado el 2026-12-15.'],
      ['Quedan 3 unidades en 2 días con 10% de descuento.'],
      ['Atendemos de 9 a 18 horas; precio por confirmar.'],
      ['Trabajamos con 3 productos: plan A y plan B.'],
      ['Revisa https://example.com/order/987654 para más detalles.'],
      ['El evento es en 2026 y el plan sigue activo.'],
      ['2x1 en planes este mes.'],
      ['Para precios llámanos al 300 123 4567.'],
    ])('does not flag non-price numbers: %s', (reply) => {
      const res = findUnsupportedPriceReply(reply, [])
      expect(res.flagged).toBe(false)
      expect(res.offendingAmounts).toEqual([])
    })
  })

  it('returns no findings for empty / price-word-only replies', () => {
    expect(findUnsupportedPriceReply('', [])).toEqual({
      flagged: false,
      offendingAmounts: [],
      offendingValues: [],
      hasPriceLanguage: false,
    })
    expect(findUnsupportedPriceReply('El precio depende del plan.', []).flagged).toBe(false)
  })

  it('exposes a log-safe helper returning only canonical offending amounts', () => {
    const amounts = findUnsupportedPriceAmounts(
      'Hola Ana, tu pedido cuesta $150.000 y el envío $12.000.',
      ['Envío: $12.000'],
    )
    expect(amounts).toEqual(['150000'])
    expect(amounts.join(',')).not.toContain('Ana')
    expect(amounts.join(',')).not.toContain('pedido')
  })
})
