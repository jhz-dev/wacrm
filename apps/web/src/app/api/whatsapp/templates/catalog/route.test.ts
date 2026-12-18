import { beforeEach, describe, expect, it, vi } from 'vitest'

type Filter = [op: string, column: string, value: unknown]

const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  role: 'agent' as 'viewer' | 'agent' | 'admin' | 'owner',
  accountId: 'acct-session',
  catalogRows: [] as Record<string, unknown>[],
  accountTemplates: [] as Record<string, unknown>[],
  catalogFilters: [] as Filter[],
  accountFilters: [] as Filter[],
  catalogError: null as { message: string } | null,
  accountOnboardingState: {} as Record<string, unknown>,
}))

function makeAdmin() {
  return {
    from: vi.fn((table: string) => {
      if (table !== 'template_catalog') {
        throw new Error(`unexpected admin table: ${table}`)
      }
      const filters: Filter[] = []
      h.catalogFilters = filters
      let current = [...h.catalogRows]
      const b: Record<string, unknown> = {}
      b.select = vi.fn(() => b)
      b.eq = vi.fn((column: string, value: unknown) => {
        filters.push(['eq', column, value])
        current = current.filter((row) => row[column] === value)
        return b
      })
      b.order = vi.fn((column: string) => {
        current = [...current].sort((a, bRow) =>
          String(a[column]).localeCompare(String(bRow[column])),
        )
        return b
      })
      b.then = (resolve: (value: unknown) => unknown) => {
        const err = h.catalogError
        return Promise.resolve(
          err ? { data: null, error: err } : { data: current, error: null },
        ).then(resolve)
      }
      return b
    }),
  }
}

function makeSsr() {
  function builder(table: string) {
    if (table === 'message_templates') {
      const filters: Filter[] = []
      h.accountFilters = filters
      let current = [...h.accountTemplates]
      const b: Record<string, unknown> = {}
      b.select = vi.fn(() => b)
      b.eq = vi.fn((column: string, value: unknown) => {
        filters.push(['eq', column, value])
        current = current.filter((row) => row[column] === value)
        return b
      })
      b.in = vi.fn((column: string, value: unknown[]) => {
        filters.push(['in', column, value])
        current = current.filter((row) => value.includes(row[column]))
        return b
      })
      b.order = vi.fn(() => b)
      b.then = (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: current, error: null }).then(resolve)
      return b
    }

    const result = () => {
      if (table === 'profiles') {
        return {
          data: { account_id: h.accountId, account_role: h.role },
          error: null,
        }
      }
      if (table === 'accounts') {
        return {
          data: {
            id: h.accountId,
            name: 'Acme',
            onboarding_state: h.accountOnboardingState,
          },
          error: null,
        }
      }
      return { data: null, error: null }
    }
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn(() => b)
    b.maybeSingle = vi.fn(async () => result())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: h.user },
        error: h.user ? null : { message: 'no session' },
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => makeSsr()),
}))

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => makeAdmin(),
}))

import { GET } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const CATALOG_ROWS = [
  {
    id: 'cat-1',
    slug: 'payment_reminder',
    name: 'payment_reminder',
    category: 'Utility',
    language: 'es_CO',
    sort_order: 2,
    is_active: true,
    header_type: null,
    header_content: null,
    body_text: 'Hola {{1}}, pago {{2}}',
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', '$120.000'] },
  },
  {
    id: 'cat-2',
    slug: 'appointment_reminder',
    name: 'appointment_reminder',
    category: 'Utility',
    language: 'es_CO',
    sort_order: 1,
    is_active: true,
    header_type: null,
    header_content: null,
    body_text: 'Hola {{1}}, cita {{2}} {{3}}',
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', 'Corte', 'viernes'] },
  },
  {
    id: 'cat-3',
    slug: 'quote_followup',
    name: 'quote_followup',
    category: 'Utility',
    language: 'es_CO',
    sort_order: 3,
    is_active: false,
    header_type: null,
    header_content: null,
    body_text: 'Hola {{1}}, {{2}}',
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', 'plan'] },
  },
  {
    id: 'cat-4',
    slug: 'order_ready',
    name: 'order_ready',
    category: 'Utility',
    language: 'en_US',
    sort_order: 4,
    is_active: true,
    header_type: null,
    header_content: null,
    body_text: 'Hi {{1}}, {{2}}',
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', 'coffee'] },
  },
]

const EXISTING = [
  {
    id: 'tpl-1',
    account_id: 'acct-session',
    name: 'appointment_reminder',
    language: 'es_CO',
    status: 'PENDING',
    meta_template_id: 'meta-1',
    rejection_reason: null,
    submission_error: null,
  },
  {
    id: 'tpl-other',
    account_id: 'acct-otro',
    name: 'payment_reminder',
    language: 'es_CO',
    status: 'APPROVED',
    meta_template_id: 'meta-other',
    rejection_reason: null,
    submission_error: null,
  },
]

function get(locale?: string) {
  const url = locale
    ? `http://t/api/whatsapp/templates/catalog?locale=${encodeURIComponent(locale)}`
    : 'http://t/api/whatsapp/templates/catalog'
  return GET(new Request(url))
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.user = { id: 'user-1' }
  h.role = 'agent'
  h.accountId = 'acct-session'
  h.catalogRows = structuredClone(CATALOG_ROWS)
  h.accountTemplates = structuredClone(EXISTING)
  h.catalogFilters = []
  h.accountFilters = []
  h.catalogError = null
  h.accountOnboardingState = {}
})

describe('GET /api/whatsapp/templates/catalog', () => {
  it('without a session → 401', async () => {
    h.user = null
    const res = await get('es')
    expect(res.status).toBe(401)
  })

  it('viewer → 403 (catalog requires agent+)', async () => {
    h.role = 'viewer'
    const res = await get('es')
    expect(res.status).toBe(403)
  })

  it('agent gets active es_CO rows sorted by sort_order, slug and can_submit=false', async () => {
    const res = await get('es')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.language).toBe('es_CO')
    expect(body.locale).toBe('es')
    expect(body.can_submit).toBe(false)
    expect(body.templates.map((t: { slug: string }) => t.slug)).toEqual([
      'appointment_reminder',
      'payment_reminder',
    ])
    expect(h.catalogFilters).toContainEqual(['eq', 'language', 'es_CO'])
    expect(h.catalogFilters).toContainEqual(['eq', 'is_active', true])
  })

  it('matches account_template with the caller RLS client and account_id filter', async () => {
    const res = await get('es')
    const body = await res.json()

    expect(h.accountFilters).toContainEqual(['eq', 'account_id', 'acct-session'])
    expect(h.accountFilters).toContainEqual(['eq', 'language', 'es_CO'])
    expect(h.accountFilters).toContainEqual([
      'in',
      'name',
      ['appointment_reminder', 'payment_reminder'],
    ])

    const appointment = body.templates.find(
      (t: { slug: string }) => t.slug === 'appointment_reminder',
    )
    const payment = body.templates.find(
      (t: { slug: string }) => t.slug === 'payment_reminder',
    )
    expect(appointment.account_template).toEqual({
      id: 'tpl-1',
      status: 'PENDING',
      meta_template_id: 'meta-1',
      rejection_reason: null,
      submission_error: null,
    })
    // Another account's approved payment_reminder must not leak in.
    expect(payment.account_template).toBeNull()
  })

  it('maps locales to Meta languages and falls back to es_CO for unknown locales', async () => {
    const cases: Array<[string | undefined, string]> = [
      ['es', 'es_CO'],
      ['en', 'en_US'],
      ['pt', 'pt_BR'],
      ['ko', 'ko'],
      ['fr', 'es_CO'],
      [undefined, 'es_CO'],
    ]
    for (const [locale, expected] of cases) {
      h.catalogRows = structuredClone(CATALOG_ROWS)
      const res = await get(locale)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.language).toBe(expected)
      expect(h.catalogFilters).toContainEqual(['eq', 'language', expected])
    }
  })

  it('admin/owner can_submit is true', async () => {
    h.role = 'admin'
    const admin = await (await get('es')).json()
    expect(admin.can_submit).toBe(true)

    h.role = 'owner'
    const owner = await (await get('es')).json()
    expect(owner.can_submit).toBe(true)
  })

  it('includes persisted AI suggestions for the language, excluding already-created names', async () => {
    h.accountOnboardingState = {
      templateSuggestions: {
        generatedAt: '2026-12-18T00:00:00Z',
        language: 'es_CO',
        sourceHash: 'hash-1',
        items: [
          {
            slug: 'recordatorio_cita',
            name: 'recordatorio_cita',
            title: 'Recordatorio de cita',
            description: 'Recuerda la cita',
            category: 'Utility',
            language: 'es_CO',
            body_text: 'Hola {{1}}',
            sample_values: { body: ['Ana'] },
          },
          {
            slug: 'appointment_reminder',
            name: 'appointment_reminder',
            title: 'Existente',
            description: 'Ya creada',
            category: 'Utility',
            language: 'es_CO',
            body_text: 'Hola {{1}}',
            sample_values: { body: ['Ana'] },
          },
        ],
      },
    }
    const res = await get('es')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.suggestions.map((s: { name: string }) => s.name)).toEqual([
      'recordatorio_cita',
    ])
    expect(h.accountFilters).toContainEqual([
      'in',
      'name',
      [
        'appointment_reminder',
        'payment_reminder',
        'recordatorio_cita',
      ],
    ])
  })

  it('catalog read failure → 500', async () => {
    h.catalogError = { message: 'db down' }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await get('es')
    expect(res.status).toBe(500)
  })
})
