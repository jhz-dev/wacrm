/**
 * tools/payment-link (T4.4) — la tool create_payment_link del bot.
 *
 * Invariantes:
 *   - SIN módulo 'collections' (o check fallido) → resultado {ok:false}
 *     con error ES que el modelo comunica, y CERO llamada al core
 *     (⇒ cero Wompi). Nunca crash.
 *   - Validación de args ANTES de todo: monto entero > 0 y ≤ tope
 *     INTEGER (los modelos mandan strings numéricos — se aceptan).
 *   - Idempotencia por turno: mismo wamid + mismos args ⇒ MISMO
 *     requestId (UUID) ⇒ el replay del core devuelve el mismo link.
 *     Args distintos ⇒ requestId distinto.
 *   - Happy path: createCollectionLink con sendToChat:true y las deps
 *     del turno; resultado {ok:true, url, monto COP formateado}.
 *   - Todo fallo ESPERABLE (core o validación) se traduce a
 *     {ok:false, error ES} sin lanzar — condiciones definitivas no
 *     deben consumir el presupuesto de reintento del loop. Un bug
 *     inesperado del core SÍ propaga: el loop lo convierte en error ES
 *     con 1 reintento y degrade (defensa en profundidad).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  hasModule: vi.fn(),
  createCollectionLink: vi.fn(),
}))

vi.mock('@/lib/billing/subscription', () => ({
  hasModule: h.hasModule,
}))

vi.mock('@/lib/collections/payment-links', async (importOriginal) => {
  // El core se mockea (cero red/DB), pero las constantes y validadores
  // REALES se conservan: la tool valida con el mismo parseAmountCents y
  // el mismo tope que la ruta HTTP.
  const actual = await importOriginal<
    typeof import('@/lib/collections/payment-links')
  >()
  return { ...actual, createCollectionLink: h.createCollectionLink }
})

import {
  PAYMENT_LINK_TOOL,
  derivePaymentLinkRequestId,
  executeCreatePaymentLink,
  type PaymentLinkToolDeps,
} from './payment-link'
import { MAX_AMOUNT_CENTS } from '@/lib/collections/payment-links'

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const DEPS: PaymentLinkToolDeps = {
  db: { from: vi.fn() } as never,
  accountId: 'acc-1',
  conversationId: 'conv-1',
  contactId: 'c-turno',
  senderUserId: 'user-owner',
  inboundMessageId: 'wamid.inbound-1',
}

const CREATED = {
  status: 'created' as const,
  id: 'l-1',
  url: 'https://checkout.wompi.co/l/wlink-1',
  gatewayLinkId: 'wlink-1',
  sent: true,
}

beforeEach(() => {
  h.hasModule.mockResolvedValue(true)
  h.createCollectionLink.mockResolvedValue(CREATED)
})

describe('PAYMENT_LINK_TOOL — definición', () => {
  it('name/description/parameters del schema mínimo', () => {
    expect(PAYMENT_LINK_TOOL.name).toBe('create_payment_link')
    expect(PAYMENT_LINK_TOOL.parameters.type).toBe('object')
    expect(PAYMENT_LINK_TOOL.parameters.properties.amount_cents).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_AMOUNT_CENTS,
    })
    expect(PAYMENT_LINK_TOOL.parameters.required).toEqual(['amount_cents'])
    // contact_id y name son opcionales (default: contacto del turno /
    // concepto genérico).
    expect(PAYMENT_LINK_TOOL.parameters.properties.contact_id).toBeDefined()
    expect(PAYMENT_LINK_TOOL.parameters.properties.name).toBeDefined()
  })
})

describe('executeCreatePaymentLink — gating de módulo', () => {
  it('sin módulo collections → {ok:false} ES y CERO llamada al core (cero Wompi)', async () => {
    h.hasModule.mockResolvedValue(false)
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 5000,
    })
    expect(res).toEqual({
      ok: false,
      error: expect.stringMatching(/no está habilitada|no puedes generar/i),
    })
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })

  it('hasModule se consulta server-side por cuenta en CADA ejecución', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 100 })
    expect(h.hasModule).toHaveBeenCalledWith('acc-1', 'collections')
  })

  it('check de módulo que lanza → fail-closed: {ok:false}, cero core', async () => {
    h.hasModule.mockRejectedValue(new Error('db down'))
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 5000,
    })
    expect(res).toMatchObject({ ok: false })
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })
})

describe('executeCreatePaymentLink — validación de args', () => {
  it.each([
    ['faltante', {}],
    ['cero', { amount_cents: 0 }],
    ['negativo', { amount_cents: -500 }],
    ['decimal', { amount_cents: 10.5 }],
    ['sobre el tope INTEGER', { amount_cents: MAX_AMOUNT_CENTS + 1 }],
    ['no numérico', { amount_cents: 'abc' }],
    ['objeto', { amount_cents: { cents: 100 } }],
  ])('monto inválido (%s) → {ok:false} ES sin tocar el core', async (_label, args) => {
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', args)
    expect(res).toMatchObject({ ok: false })
    expect(String((res as { error: string }).error)).toMatch(/monto/i)
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })

  it('string de dígitos del modelo → aceptado como centavos', async () => {
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: '5000',
    })
    expect(res).toMatchObject({ ok: true })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 5000 }),
    )
  })

  it('tool name desconocido → {ok:false} sin tocar el core', async () => {
    const res = await executeCreatePaymentLink(DEPS, 'delete_everything', {})
    expect(res).toMatchObject({ ok: false })
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })
})

describe('executeCreatePaymentLink — happy path y cableado', () => {
  it('llama al core con las deps del turno, sendToChat:true y requestId UUID', async () => {
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 50_000,
    })
    expect(h.createCollectionLink).toHaveBeenCalledWith({
      db: DEPS.db,
      accountId: 'acc-1',
      contactId: 'c-turno',
      conversationId: 'conv-1',
      dealId: null,
      amountCents: 50_000,
      name: expect.any(String),
      requestId: expect.stringMatching(UUID_RE),
      sendToChat: true,
      senderUserId: 'user-owner',
    })
    expect(res).toMatchObject({
      ok: true,
      url: 'https://checkout.wompi.co/l/wlink-1',
    })
  })

  it('resultado al modelo: monto COP formateado', async () => {
    const res = (await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 1_250_000,
    })) as { monto: string }
    // es-CO currency: "$ 12.500" — el punto de miles y el símbolo importan,
    // el espaciado es detalle de ICU.
    expect(res.monto.replace(/\s/g, '')).toBe('$12.500')
  })

  it('name del modelo se usa como concepto; sin name hay default', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 100,
      name: '  Abono diciembre  ',
    })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Abono diciembre' }),
    )
    h.createCollectionLink.mockClear()
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 100 })
    const call = h.createCollectionLink.mock.calls[0][0] as { name: string }
    expect(call.name.trim().length).toBeGreaterThan(0)
  })

  it('contact_id explícito del modelo pisa al contacto del turno (trim)', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 100,
      contact_id: ' c-otro ',
    })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: 'c-otro' }),
    )
  })

  it('replay idempotente del core → {ok:true} igual que created', async () => {
    h.createCollectionLink.mockResolvedValue({ ...CREATED, status: 'replayed' })
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 5000,
    })
    expect(res).toMatchObject({ ok: true, url: CREATED.url })
  })
})

describe('executeCreatePaymentLink — idempotencia por turno', () => {
  it('mismo wamid + mismos args → MISMO requestId (el modelo repite ⇒ mismo link)', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 5000 })
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 5000 })
    const [first, second] = h.createCollectionLink.mock.calls.map(
      (c) => (c[0] as { requestId: string }).requestId,
    )
    expect(first).toBe(second)
    expect(first).toMatch(UUID_RE)
  })

  it('mismo wamid, monto distinto → requestId distinto (otro cobro, otro link)', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 5000 })
    await executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 7000 })
    const [first, second] = h.createCollectionLink.mock.calls.map(
      (c) => (c[0] as { requestId: string }).requestId,
    )
    expect(first).not.toBe(second)
  })

  it('wamid distinto → requestId distinto', () => {
    const a = derivePaymentLinkRequestId(DEPS, { contactId: 'c-1', amountCents: 100, name: 'x' })
    const b = derivePaymentLinkRequestId(
      { ...DEPS, inboundMessageId: 'wamid.otro' },
      { contactId: 'c-1', amountCents: 100, name: 'x' },
    )
    expect(a).not.toBe(b)
  })

  it('sin wamid, el fallback (conversación) sigue siendo determinístico y UUID', () => {
    const deps = { ...DEPS, inboundMessageId: undefined }
    const a = derivePaymentLinkRequestId(deps, { contactId: 'c-1', amountCents: 100, name: 'x' })
    const b = derivePaymentLinkRequestId(deps, { contactId: 'c-1', amountCents: 100, name: 'x' })
    expect(a).toBe(b)
    expect(a).toMatch(UUID_RE)
  })

  it('cuenta distinta → requestId distinto (el hash incluye accountId)', () => {
    const a = derivePaymentLinkRequestId(DEPS, { contactId: 'c-1', amountCents: 100, name: 'x' })
    const b = derivePaymentLinkRequestId({ ...DEPS, accountId: 'acc-2' }, {
      contactId: 'c-1',
      amountCents: 100,
      name: 'x',
    })
    expect(a).not.toBe(b)
  })
})

describe('executeCreatePaymentLink — fallos del core → error ES, nunca throw', () => {
  it.each([
    ['not_configured', /Wompi/i],
    ['contact_not_found', /contacto/i],
    ['conversation_not_found', /conversación|chat/i],
    ['deal_not_found', /negocio|oportunidad|deal/i],
    ['gateway_error', /no pudimos|fall/i],
    ['save_failed', /no pudimos|guard/i],
    ['invalid_amount', /monto/i],
    ['amount_too_large', /monto/i],
    ['invalid_name', /concepto|nombre/i],
    ['invalid_request_id', /intenta/i],
  ])('status %s → {ok:false} con error ES', async (status, pattern) => {
    h.createCollectionLink.mockResolvedValue({ status })
    const res = (await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 5000,
    })) as { ok: boolean; error: string }
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(pattern)
  })

  it('el core NUNCA debe lanzar, pero si lo hace la tool no rompe el contrato', async () => {
    // Defensa en profundidad: el loop sabe reintentar throws; igual la
    // tool prefiere traducir. (createCollectionLink no lanza por fallos
    // esperables — esto cubre un bug inesperado del core.)
    h.createCollectionLink.mockRejectedValue(new Error('bug del core'))
    await expect(
      executeCreatePaymentLink(DEPS, 'create_payment_link', { amount_cents: 5000 }),
    ).rejects.toThrow('bug del core')
  })
})

// ------------------------------------------------------------
// J2 FIX 5 — turno obsoleto: si llegó un inbound más nuevo, NO se
// crea el link (el dispatch del mensaje nuevo es el dueño del turno)
// ni se envía nada al chat. FIX 3 — tope de name. FIX 6 — semilla
// del requestId.
// ------------------------------------------------------------

describe('J2 FIX 5 — hasNewerInbound antes de crear el link', () => {
  it('inbound más nuevo → {ok:false} ES "turno obsoleto" y CERO createCollectionLink', async () => {
    const res = await executeCreatePaymentLink(
      { ...DEPS, hasNewerInbound: async () => true },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: false })
    expect(String((res as { error: string }).error)).toMatch(/obsoleto|no se creó|más nuevo/i)
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })

  it('sin inbound más nuevo → el link se crea normal', async () => {
    const res = await executeCreatePaymentLink(
      { ...DEPS, hasNewerInbound: async () => false },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: true })
    expect(h.createCollectionLink).toHaveBeenCalledTimes(1)
  })

  it('deps sin hasNewerInbound (caller viejo) → comportamiento actual', async () => {
    const res = await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 5000,
    })
    expect(res).toMatchObject({ ok: true })
  })

  it('check que lanza → fail-open con warn (mismo contrato que el guard del dispatch)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await executeCreatePaymentLink(
      {
        ...DEPS,
        hasNewerInbound: async () => {
          throw new Error('db down')
        },
      },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: true })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('el check corre ANTES del gating de módulo? no: después de args/módulo y antes del core', async () => {
    // Sin módulo el error es el de módulo (el chequeo de turno no corre).
    h.hasModule.mockResolvedValue(false)
    const newer = vi.fn(async () => true)
    const res = await executeCreatePaymentLink(
      { ...DEPS, hasNewerInbound: newer },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: false })
    expect(String((res as { error: string }).error)).toMatch(/cobranza/i)
    expect(h.createCollectionLink).not.toHaveBeenCalled()
  })
})

describe('J2 FIX 3 — tope de name en la tool', () => {
  it('name de 150 chars → el core recibe 100 (slice seco tras trim)', async () => {
    await executeCreatePaymentLink(DEPS, 'create_payment_link', {
      amount_cents: 100,
      name: '  ' + 'X'.repeat(150) + '  ',
    })
    const call = h.createCollectionLink.mock.calls[0][0] as { name: string }
    expect(call.name).toBe('X'.repeat(100))
  })
})

describe('J2 FIX 6 — semilla del requestId (mutaciones → rojo)', () => {
  const seed = { contactId: 'c-1', amountCents: 100, name: 'Abono' }

  it('contactId distinto → requestId distinto', () => {
    const a = derivePaymentLinkRequestId(DEPS, seed)
    const b = derivePaymentLinkRequestId(DEPS, { ...seed, contactId: 'c-2' })
    expect(a).not.toBe(b)
  })

  it('name distinto → requestId distinto', () => {
    const a = derivePaymentLinkRequestId(DEPS, seed)
    const b = derivePaymentLinkRequestId(DEPS, { ...seed, name: 'Otro concepto' })
    expect(a).not.toBe(b)
  })
})

describe('resolvePaymentLinkDealId — link de IA asociado al deal abierto', () => {
  it('resuelve el deal open del contacto y lo pasa al core (prefiere Lead WhatsApp con fecha)', async () => {
    const tables: Record<string, Record<string, unknown>[]> = {
      deals: [
        {
          id: 'deal-manual',
          account_id: 'acc-1',
          contact_id: 'c-turno',
          title: 'Propuesta manual',
          status: 'open',
          expected_close_date: '2026-12-20',
          conversation_id: 'conv-1',
          created_at: '2026-12-10T00:00:00.000Z',
        },
        {
          id: 'deal-lead',
          account_id: 'acc-1',
          contact_id: 'c-turno',
          title: 'Lead WhatsApp',
          status: 'open',
          expected_close_date: '2026-12-18',
          conversation_id: 'conv-1',
          created_at: '2026-12-01T00:00:00.000Z',
        },
        {
          id: 'deal-won',
          account_id: 'acc-1',
          contact_id: 'c-turno',
          title: 'Lead WhatsApp',
          status: 'won',
          expected_close_date: '2026-12-01',
          conversation_id: 'conv-1',
          created_at: '2026-12-15T00:00:00.000Z',
        },
        {
          id: 'deal-otra-cuenta',
          account_id: 'acc-2',
          contact_id: 'c-turno',
          title: 'Lead WhatsApp',
          status: 'open',
          expected_close_date: '2026-12-17',
          conversation_id: 'conv-1',
          created_at: '2026-12-16T00:00:00.000Z',
        },
      ],
    }
    function from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = []
      let limited: Record<string, unknown>[] = []
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          filters.push((r) => r[col] === val)
          return builder
        },
        order: () => builder,
        limit: () => builder,
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve().then(() => {
            limited = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
            return resolve({ data: limited, error: null })
          }),
      }
      return builder
    }
    const db = { from } as never
    const res = await executeCreatePaymentLink(
      { ...DEPS, db },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: true })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ dealId: 'deal-lead' }),
    )
  })

  it('sin deal abierto del contacto (solo ajeno/won) → dealId null y el link se crea igual', async () => {
    const db = {
      from: () => {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          order: () => builder,
          limit: () => builder,
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve().then(() =>
              resolve({
                data: [
                  {
                    id: 'deal-won',
                    status: 'won',
                    title: 'Lead WhatsApp',
                    account_id: 'acc-1',
                    contact_id: 'c-turno',
                  },
                ],
                error: null,
              }),
            ),
        }
        return builder
      },
    } as never
    const res = await executeCreatePaymentLink(
      { ...DEPS, db },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: true })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ dealId: null }),
    )
  })

  it('DB caída en la resolución del deal → dealId null, nunca rompe el link', async () => {
    const db = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: null, error: { message: 'db down' } }),
                }),
              }),
            }),
          }),
        }),
      }),
    } as never
    const res = await executeCreatePaymentLink(
      { ...DEPS, db },
      'create_payment_link',
      { amount_cents: 5000 },
    )
    expect(res).toMatchObject({ ok: true })
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ dealId: null }),
    )
  })

  it('contact_id explícito del modelo resuelve el deal de ESE contacto', async () => {
    const db = {
      from: () => {
        const filters: Array<(row: Record<string, unknown>) => boolean> = []
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.push((r) => r[col] === val)
            return builder
          },
          order: () => builder,
          limit: () => builder,
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve().then(() => {
              const rows = [
                {
                  id: 'deal-otro-contacto',
                  account_id: 'acc-1',
                  contact_id: 'c-otro',
                  title: 'Lead WhatsApp',
                  status: 'open',
                  expected_close_date: '2026-12-19',
                  conversation_id: 'conv-1',
                },
              ].filter((r) => filters.every((f) => f(r)))
              return resolve({ data: rows, error: null })
            }),
        }
        return builder
      },
    } as never
    await executeCreatePaymentLink(
      { ...DEPS, db },
      'create_payment_link',
      { amount_cents: 5000, contact_id: ' c-otro ' },
    )
    expect(h.createCollectionLink).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: 'c-otro', dealId: 'deal-otro-contacto' }),
    )
  })
})
