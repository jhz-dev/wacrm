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

  describe('derived totals from KB prices', () => {
    const KATYCA_KB = [
      'Menú Katyca Bakery: cheesecake pequeño $13.000, mediano $80.000, grande $120.000, torta $75.000, especial $90.000.',
    ]

    it('allows 412000 = 3 x 120000 + 4 x 13000', () => {
      const res = findUnsupportedPriceReply(
        'Tres cheesecakes grandes y cuatro pequeños. Total: $412.000.',
        KATYCA_KB,
      )
      expect(res.flagged).toBe(false)
      expect(res.offendingAmounts).toEqual([])
    })

    it('allows 240000 = 2 x 120000', () => {
      const res = findUnsupportedPriceReply('El total es $240.000.', KATYCA_KB)
      expect(res.flagged).toBe(false)
      expect(res.offendingAmounts).toEqual([])
    })

    it('still flags 45000 (not an exact combination)', () => {
      const res = findUnsupportedPriceReply(
        'El tinturado cuesta $45.000.',
        KATYCA_KB,
      )
      expect(res.flagged).toBe(true)
      expect(res.offendingAmounts).toEqual(['45000'])
    })

    it('flags 412000 when the 13000 price is missing from KB', () => {
      const res = findUnsupportedPriceReply(
        'Total: $412.000.',
        ['Menú: cheesecake mediano $80.000, grande $120.000, torta $75.000, especial $90.000.'],
      )
      expect(res.flagged).toBe(true)
      expect(res.offendingAmounts).toEqual(['412000'])
    })

    it('still flags invented fees and discounts even with rich KB prices', () => {
      const res = findUnsupportedPriceReply(
        'El tinturado cuesta $45.000, el domicilio $5.000 y hay descuento 20%.',
        KATYCA_KB,
      )
      expect(res.flagged).toBe(true)
      expect(res.offendingAmounts).toEqual(['45000', '5000'])
    })

    it('does not allow an amount merely because it is larger than a KB price', () => {
      const res = findUnsupportedPriceReply('Cuesta $60.000.', [
        'Precio: $50.000',
      ])
      expect(res.flagged).toBe(true)
      expect(res.offendingAmounts).toEqual(['60000'])
    })

    it('allows multiples up to 50 units and flags 51 units', () => {
      const kb = ['Precio: $50.000', 'Precio: $13.000']
      expect(
        findUnsupportedPriceReply('Total: $2.500.000.', kb).flagged,
      ).toBe(false)
      const overBound = findUnsupportedPriceReply('Total: $2.550.000.', kb)
      expect(overBound.flagged).toBe(true)
      expect(overBound.offendingAmounts).toEqual(['2550000'])
    })

    it('handles single-price KB and duplicated amounts deterministically', () => {
      const kb = [
        'Precio: $13.000',
        'Precio: $13.000',
        'Cheesecake: $120.000',
        'Cheesecake grande: $120.000',
      ]
      expect(
        findUnsupportedPriceReply('Total: $412.000.', kb).flagged,
      ).toBe(false)
      // A single distinct price keeps exact-match strictness (no arbitrary multiples).
      expect(
        findUnsupportedPriceReply('Total: $13.000.', ['Precio: $13.000'])
          .flagged,
      ).toBe(false)
      expect(
        findUnsupportedPriceReply('Total: $650.000.', [
          'Precio: $13.000',
          'Precio: $13.000',
        ]).flagged,
      ).toBe(true)
      expect(
        findUnsupportedPriceReply('Total: $663.000.', [
          'Precio: $13.000',
          'Precio: $13.000',
        ]).flagged,
      ).toBe(true)
    })

    it('handles zero, negative, and huge amounts without crashing', () => {
      expect(
        findUnsupportedPriceReply('Total: $0.', KATYCA_KB).flagged,
      ).toBe(false)
      expect(
        findUnsupportedPriceReply('El precio es $-5.000.', KATYCA_KB).flagged,
      ).toBe(true)
      const huge = findUnsupportedPriceReply(
        'Total: $999.999.999.999.',
        KATYCA_KB,
      )
      expect(huge.flagged).toBe(true)
      expect(huge.offendingAmounts).toEqual(['999999999999'])
    })

    it('allows derived totals from trustedContext too', () => {
      const res = findUnsupportedPriceReply('Total: $36.000.', [], {
        trustedContext: 'Menú: $12.000, $18.000',
      })
      expect(res.flagged).toBe(false)
    })
  })
})
