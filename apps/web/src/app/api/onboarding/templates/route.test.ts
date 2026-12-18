import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Write = {
  kind: 'insert' | 'update'
  row: Record<string, unknown>
  filters: [string, string, unknown][]
}

const h = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  role: 'admin' as 'viewer' | 'agent' | 'admin' | 'owner',
  accountId: 'acct-1',
  wabaConfig: { waba_id: 'waba-1', access_token: 'enc' } as Record<
    string,
    unknown
  > | null,
  catalogRows: [] as Record<string, unknown>[],
  existingTemplates: [] as Record<string, unknown>[],
  writes: [] as Write[],
  catalogFilters: [] as [string, string, unknown][],
  metaCalls: [] as string[],
  metaBehaviors: {} as Record<string, 'ok' | 'fail' | 'rate_limit'>,
  catalogError: null as { message: string } | null,
  saveError: null as { message: string } | null,
  onboardingState: {} as Record<string, unknown>,
  accountUpdates: [] as Record<string, unknown>[],
}))

function catalogRow(
  slug: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `cat-${slug}`,
    slug,
    name: slug,
    category: 'Utility',
    language: 'es_CO',
    header_type: null,
    header_content: null,
    body_text: `Hola {{1}}, ${slug} {{2}}`,
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', 'dato'] },
    sort_order: 1,
    is_active: true,
    ...overrides,
  }
}

const CATALOG = [
  catalogRow('appointment_reminder', { sort_order: 1 }),
  catalogRow('payment_reminder', { sort_order: 2 }),
  catalogRow('quote_followup', { sort_order: 3 }),
  catalogRow('order_ready', { sort_order: 4 }),
  catalogRow('inactive_slug', { sort_order: 5, is_active: false }),
  catalogRow('order_ready', { sort_order: 1, language: 'en_US' }),
]

function makeAdmin() {
  return {
    from: vi.fn((table: string) => {
      if (table === 'accounts') {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: { onboarding_state: h.onboardingState },
                error: null,
              })),
            })),
          })),
          update: vi.fn((patch: Record<string, unknown>) => ({
            eq: vi.fn(async () => {
              h.accountUpdates.push(patch)
              h.onboardingState = (patch.onboarding_state ?? {}) as Record<
                string,
                unknown
              >
              return { error: null }
            }),
          })),
        }
      }
      if (table !== 'template_catalog') {
        throw new Error(`unexpected admin table: ${table}`)
      }
      const filters: [string, string, unknown][] = []
      h.catalogFilters = filters
      let current = [...h.catalogRows]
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
    let write: Write | null = null
    const queryFilters: [string, string, unknown][] = []

    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: h.accountId, account_role: h.role },
            error: null,
          }
        case 'accounts':
          return { data: { id: h.accountId, name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return h.wabaConfig
            ? { data: h.wabaConfig, error: null }
            : { data: null, error: { message: 'no rows' } }
        case 'message_templates': {
          if (write) {
            return {
              data: h.saveError
                ? null
                : {
                    id:
                      write.kind === 'update'
                        ? (write.filters.find((f) => f[1] === 'id')?.[2] ??
                          'tpl-updated')
                        : `tpl-${String(write.row.name)}`,
                    ...write.row,
                  },
              error: h.saveError,
            }
          }
          const matched = h.existingTemplates.find((row) =>
            queryFilters.every(([op, column, value]) => {
              if (op === 'eq') return row[column] === value
              return true
            }),
          )
          return { data: matched ?? null, error: null }
        }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    for (const op of ['eq', 'is']) {
      b[op] = vi.fn((column: string, value: unknown) => {
        if (write) write.filters.push([op, column, value])
        else queryFilters.push([op, column, value])
        return b
      })
    }
    for (const kind of ['insert', 'update'] as const) {
      b[kind] = vi.fn((row: Record<string, unknown>) => {
        write = { kind, row, filters: [] }
        h.writes.push(write)
        return b
      })
    }
    b.single = vi.fn(async () => result())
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

vi.mock('@/lib/whatsapp/meta-api', () => ({
  submitMessageTemplate: vi.fn(
    async (args: { payload: { name: string } }) => {
      const name = args.payload.name
      h.metaCalls.push(name)
      const behavior = h.metaBehaviors[name] ?? 'ok'
      if (behavior === 'rate_limit') throw new Error('Meta API error: 429')
      if (behavior === 'fail') throw new Error('Meta said no')
      return { id: `meta-${name}`, status: 'PENDING' }
    },
  ),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'token'),
}))

vi.mock('@/lib/whatsapp/template-header-handle', () => ({
  ensureMediaHeaderHandle: vi.fn(async () => undefined),
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: unknown, raw = false) {
  return POST(
    new Request('http://t/api/onboarding/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw ? (body as string) : JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.user = { id: 'user-1' }
  h.role = 'admin'
  h.accountId = 'acct-1'
  h.wabaConfig = { waba_id: 'waba-1', access_token: 'enc' }
  h.catalogRows = structuredClone(CATALOG)
  h.existingTemplates = []
  h.writes = []
  h.catalogFilters = []
  h.metaCalls = []
  h.metaBehaviors = {}
  h.catalogError = null
  h.saveError = null
  h.onboardingState = {}
  h.accountUpdates = []
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/onboarding/templates — auth and validation', () => {
  it('without a session → 401', async () => {
    h.user = null
    const res = await post({ slugs: ['appointment_reminder'] })
    expect(res.status).toBe(401)
  })

  it('agent/viewer → 403 (bulk submit is admin-only)', async () => {
    h.role = 'agent'
    expect((await post({ slugs: ['appointment_reminder'] })).status).toBe(403)
    h.role = 'viewer'
    expect((await post({ slugs: ['appointment_reminder'] })).status).toBe(403)
  })

  it('bad JSON / empty / >10 / malformed / unknown / inactive / wrong language → 400', async () => {
    expect((await post('{roto', true)).status).toBe(400)
    expect((await post({})).status).toBe(400)
    expect((await post({ slugs: [] })).status).toBe(400)
    expect(
      (
        await post({
          slugs: Array.from({ length: 11 }, (_, i) => `slug_${i}`),
        })
      ).status,
    ).toBe(400)
    expect((await post({ slugs: ['Bad Slug'] })).status).toBe(400)
    expect((await post({ slugs: ['nope'] })).status).toBe(400)
    expect((await post({ slugs: ['inactive_slug'] })).status).toBe(400)
    expect(
      (
        await post({
          locale: 'en',
          slugs: ['appointment_reminder'],
        })
      ).status,
    ).toBe(400)
    expect(h.metaCalls).toEqual([])
    expect(h.writes).toEqual([])
  })

  it('catalog read failure → 500', async () => {
    h.catalogError = { message: 'db down' }
    const res = await post({ slugs: ['appointment_reminder'] })
    expect(res.status).toBe(500)
  })
})

describe('POST /api/onboarding/templates — submission', () => {
  it('dry-run submits sequentially, dedupes slugs and never requires WABA or Meta', async () => {
    h.wabaConfig = null
    const res = await post({
      locale: 'es',
      slugs: ['appointment_reminder', 'payment_reminder', 'appointment_reminder'],
    })

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.dry_run).toBe(true)
    expect(body.results).toHaveLength(2)
    expect(body.results.map((r: { status: string }) => r.status)).toEqual([
      'submitted',
      'submitted',
    ])
    for (const item of body.results) {
      expect(item.ok).toBe(true)
      expect(item.template.meta_template_id).toMatch(/^dry-run-/)
      expect(item.template.status).toBe('PENDING')
    }
    expect(h.metaCalls).toEqual([])
    expect(h.writes).toHaveLength(2)
    expect(h.writes[0]).toMatchObject({
      kind: 'insert',
      row: { account_id: 'acct-1', user_id: 'user-1', name: 'appointment_reminder' },
    })
    expect(JSON.stringify(body)).not.toContain('token')
  })

  it('missing WABA credentials → actionable 400 before the loop', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    h.wabaConfig = null
    const res = await post({
      slugs: ['appointment_reminder', 'payment_reminder'],
    })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toBeTruthy()
    expect(h.metaCalls).toEqual([])
    expect(h.writes).toEqual([])

    h.wabaConfig = { waba_id: '', access_token: 'enc' }
    const missingWaba = await post({ slugs: ['appointment_reminder'] })
    expect(missingWaba.status).toBe(400)
    expect(h.metaCalls).toEqual([])
  })

  it('existing linked/non-draft is already_exists without a Meta call; draft resubmits in place', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    h.existingTemplates = [
      {
        id: 'tpl-approved',
        account_id: 'acct-1',
        name: 'order_ready',
        language: 'es_CO',
        status: 'APPROVED',
        meta_template_id: 'meta-9',
      },
      {
        id: 'tpl-draft',
        account_id: 'acct-1',
        name: 'quote_followup',
        language: 'es_CO',
        status: 'DRAFT',
        meta_template_id: null,
      },
    ]

    const res = await post({
      locale: 'es',
      slugs: ['order_ready', 'quote_followup'],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results).toEqual([
      {
        slug: 'order_ready',
        ok: true,
        status: 'already_exists',
        template: {
          id: 'tpl-approved',
          status: 'APPROVED',
          meta_template_id: 'meta-9',
        },
      },
      {
        slug: 'quote_followup',
        ok: true,
        status: 'submitted',
        template: {
          id: 'tpl-draft',
          status: 'PENDING',
          meta_template_id: 'meta-quote_followup',
        },
      },
    ])
    expect(h.metaCalls).toEqual(['quote_followup'])
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].kind).toBe('update')
    expect(h.writes[0].row).not.toHaveProperty('user_id')
  })

  it('Meta failure persists submission_error and continues with the next item', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    h.metaBehaviors = { appointment_reminder: 'fail' }

    const res = await post({
      locale: 'es',
      slugs: ['appointment_reminder', 'payment_reminder'],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results).toEqual([
      {
        slug: 'appointment_reminder',
        ok: false,
        status: 'failed',
        error: 'Meta said no',
      },
      {
        slug: 'payment_reminder',
        ok: true,
        status: 'submitted',
        template: {
          id: 'tpl-payment_reminder',
          status: 'PENDING',
          meta_template_id: 'meta-payment_reminder',
        },
      },
    ])
    expect(h.metaCalls).toEqual(['appointment_reminder', 'payment_reminder'])
    expect(h.writes).toHaveLength(2)
    expect(h.writes[0].row).toMatchObject({
      name: 'appointment_reminder',
      status: 'DRAFT',
      meta_template_id: null,
      submission_error: 'Meta said no',
    })
  })

  it('Meta 429 stops the batch and marks remaining items as skipped', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'false')
    h.metaBehaviors = { appointment_reminder: 'rate_limit' }

    const res = await post({
      locale: 'es',
      slugs: ['appointment_reminder', 'payment_reminder', 'order_ready'],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results.map((r: { status: string }) => r.status)).toEqual([
      'failed',
      'skipped',
      'skipped',
    ])
    expect(body.results[0].ok).toBe(false)
    expect(body.results[1]).toMatchObject({ slug: 'payment_reminder', ok: false })
    expect(body.results[2]).toMatchObject({ slug: 'order_ready', ok: false })
    expect(h.metaCalls).toEqual(['appointment_reminder'])
    expect(h.writes).toHaveLength(1)
  })

  it('submits stored AI suggestions and removes them from onboarding_state', async () => {
    h.onboardingState = {
      vertical: 'shop',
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
            body_text: 'Hola {{1}}, tu cita es {{2}}.',
            sample_values: { body: ['Ana', 'viernes'] },
          },
        ],
      },
    }

    const res = await post({
      locale: 'es',
      suggestions: ['recordatorio_cita'],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.results).toEqual([
      {
        slug: 'recordatorio_cita',
        ok: true,
        status: 'submitted',
        template: {
          id: 'tpl-recordatorio_cita',
          status: 'PENDING',
          meta_template_id: expect.stringMatching(/^dry-run-/),
        },
      },
    ])
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].row).toMatchObject({
      account_id: 'acct-1',
      user_id: 'user-1',
      name: 'recordatorio_cita',
      body_text: 'Hola {{1}}, tu cita es {{2}}.',
    })
    expect(h.accountUpdates).toHaveLength(1)
    expect(h.onboardingState.templateSuggestions).toBeUndefined()
  })

  it('unknown or mismatched-language suggestion → 400', async () => {
    const missing = await post({ suggestions: ['recordatorio_cita'] })
    expect(missing.status).toBe(400)

    h.onboardingState = {
      templateSuggestions: {
        generatedAt: '2026-12-18T00:00:00Z',
        language: 'en_US',
        sourceHash: 'hash-1',
        items: [
          {
            slug: 'recordatorio_cita',
            name: 'recordatorio_cita',
            title: 'Reminder',
            description: 'Reminder',
            category: 'Utility',
            language: 'en_US',
            body_text: 'Hi {{1}}, your appointment is {{2}}.',
            sample_values: { body: ['Ana', 'Friday'] },
          },
        ],
      },
    }
    const wrongLanguage = await post({
      locale: 'es',
      suggestions: ['recordatorio_cita'],
    })
    expect(wrongLanguage.status).toBe(400)
    expect(h.writes).toEqual([])
  })

  it('caps combined slugs + suggestions at 10', async () => {
    const res = await post({
      slugs: Array.from({ length: 10 }, (_, i) => `slug_${i}`),
      suggestions: ['recordatorio_cita'],
    })
    expect(res.status).toBe(400)
  })

  it('rate limits per user with the whatsapp-admin bucket', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await post({})
      expect(res.status).toBe(400)
    }
    const limited = await post({})
    expect(limited.status).toBe(429)
  })
})
