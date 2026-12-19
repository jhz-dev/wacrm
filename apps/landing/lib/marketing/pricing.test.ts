// ============================================================
// toPricingTier(s) — mapeo defensivo de filas `plans` (snake_case,
// vienen de Supabase) al PricingTier de dominio que renderiza la
// página pública /pricing.
//
// La página es pública y sin auth: cualquier basura que traiga la
// tabla (ids desconocidos, precios malformed, módulos fuera del
// enum, límites IA no numéricos) se filtra acá, no en el render. El
// catálogo TS (PLANS, espejo testeado de los seeds 061/089/092)
// sirve de fallback cuando la DB no responde — catalogTiers() lo
// expone como PricingTier[].
// ============================================================
import { describe, expect, it, vi } from 'vitest';

import { PLANS, TRIAL_DAYS } from '@/lib/billing/plans';
import {
  catalogTiers,
  loadPricingTiers,
  planRowsSource,
  toPricingTier,
  toPricingTiers,
  type PlanRow,
  type PlanRowsSource,
} from './pricing';

/** Fila base válida (réplica de los seeds 061/089/092, plan starter). */
function starterRow(overrides: Partial<PlanRow> = {}): PlanRow {
  return {
    id: 'starter',
    name: 'Starter',
    price_cop_monthly: 90_000,
    price_cop_yearly: 990_000,
    modules: ['crm_ai', 'collections'],
    max_agents: 2,
    max_conversations_mo: 1_000,
    max_broadcasts_mo: null,
    ai_conversations_mo: 30,
    ai_messages_mo: null,
    ai_max_per_conversation: 10,
    is_free: false,
    allow_byok: false,
    allow_ai_packs: true,
    included_seats: 2,
    extra_seat_price_cop_monthly: null,
    extra_seat_price_cop_yearly: null,
    sort_order: 1,
    ...overrides,
  };
}

describe('toPricingTier', () => {
  it('mapea una fila starter del seed a su tier con trial de 15 días (D3)', () => {
    const tier = toPricingTier(starterRow());
    expect(tier).toEqual({
      id: 'starter',
      name: 'Starter',
      priceCopMonthly: 90_000,
      priceCopYearly: 990_000,
      modules: ['crm_ai', 'collections'],
      maxAgents: 2,
      maxConversationsMo: 1_000,
      maxBroadcastsMo: null,
      aiConversationsMo: 30,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      trialDays: TRIAL_DAYS.starter,
      isFree: false,
      allowByok: false,
      allowAiPacks: true,
      includedSeats: 2,
      extraSeatPriceCopMonthly: null,
      extraSeatPriceCopYearly: null,
      sortOrder: 1,
    });
  });

  it('mapea los límites de IA del plan (conversaciones, mensajes internos, respuestas)', () => {
    const pro = toPricingTier(
      starterRow({
        id: 'pro',
        name: 'Pro',
        ai_conversations_mo: 100,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
      })
    );
    expect(pro?.aiConversationsMo).toBe(100);
    expect(pro?.aiMessagesMo).toBeNull();
    expect(pro?.aiMaxPerConversation).toBe(10);

    const business = toPricingTier(
      starterRow({
        id: 'business',
        name: 'Business',
        ai_conversations_mo: null,
        ai_messages_mo: 10_000,
        ai_max_per_conversation: 10,
      })
    );
    expect(business?.aiConversationsMo).toBeNull();
    expect(business?.aiMessagesMo).toBe(10_000);
    expect(business?.aiMaxPerConversation).toBe(10);
  });

  it('normaliza campos de IA no numéricos o ausentes a null', () => {
    const tier = toPricingTier(
      starterRow({
        ai_conversations_mo: '30' as unknown as number,
        ai_messages_mo: Number.NaN,
        ai_max_per_conversation: undefined as unknown as number,
      })
    );
    expect(tier?.aiConversationsMo).toBeNull();
    expect(tier?.aiMessagesMo).toBeNull();
    expect(tier?.aiMaxPerConversation).toBeNull();
  });

  it.each([
    ['pro', 20],
    ['business', 20],
  ] as const)('%s recibe %i días de trial', (id, days) => {
    const tier = toPricingTier(
      starterRow({ id, name: id, modules: ['crm_ai'] })
    );
    expect(tier?.trialDays).toBe(days);
  });

  it('rechaza ids de plan desconocidos', () => {
    expect(toPricingTier(starterRow({ id: 'gold' }))).toBeNull();
    expect(toPricingTier(starterRow({ id: '' }))).toBeNull();
  });

  it('rechaza precios inválidos', () => {
    expect(
      toPricingTier(starterRow({ price_cop_monthly: Number.NaN }))
    ).toBeNull();
    expect(toPricingTier(starterRow({ price_cop_monthly: -1 }))).toBeNull();
    expect(
      toPricingTier(starterRow({ price_cop_monthly: Number.POSITIVE_INFINITY }))
    ).toBeNull();
  });

  it('filtra módulos fuera del enum pero conserva los válidos', () => {
    const tier = toPricingTier(
      starterRow({ modules: ['crm_ai', 'nómina', 'collections'] })
    );
    expect(tier?.modules).toEqual(['crm_ai', 'collections']);
  });

  it('tolera modules null como lista vacía', () => {
    expect(toPricingTier(starterRow({ modules: null }))?.modules).toEqual([]);
  });

  it('normaliza límites no numéricos a null (sin límite)', () => {
    const tier = toPricingTier(
      starterRow({ max_agents: null, max_conversations_mo: null })
    );
    expect(tier?.maxAgents).toBeNull();
    expect(tier?.maxConversationsMo).toBeNull();
  });

  it('acepta price_cop_yearly null (solo mensual)', () => {
    expect(
      toPricingTier(starterRow({ price_cop_yearly: null }))?.priceCopYearly
    ).toBeNull();
  });
});

describe('toPricingTiers', () => {
  const proRow = starterRow({
    id: 'pro',
    name: 'Pro',
    price_cop_monthly: 150_000,
    sort_order: 2,
  });
  const businessRow = starterRow({
    id: 'business',
    name: 'Business',
    price_cop_monthly: 249_000,
    sort_order: 3,
  });

  it('mapea las 3 filas del seed', () => {
    const tiers = toPricingTiers([starterRow(), proRow, businessRow]);
    expect(tiers.map((t) => t.id)).toEqual(['starter', 'pro', 'business']);
  });

  it('ordena por sort_order aunque la consulta venga desordenada', () => {
    const tiers = toPricingTiers([businessRow, starterRow(), proRow]);
    expect(tiers.map((t) => t.id)).toEqual(['starter', 'pro', 'business']);
  });

  it('descarta filas inválidas sin tirar las buenas', () => {
    const tiers = toPricingTiers([starterRow({ id: 'gold' }), proRow]);
    expect(tiers.map((t) => t.id)).toEqual(['pro']);
  });

  it('lista vacía ante entrada vacía o nula', () => {
    expect(toPricingTiers([])).toEqual([]);
    expect(toPricingTiers(null)).toEqual([]);
  });
});

describe('catalogTiers (fallback sin DB)', () => {
  it('expone el catálogo PLANS completo, en orden y con sus trials', () => {
    const tiers = catalogTiers();
    expect(tiers.map((t) => t.id)).toEqual(PLANS.map((p) => p.id));
    for (const tier of tiers) {
      const plan = PLANS.find((p) => p.id === tier.id);
      expect(tier.priceCopMonthly).toBe(plan?.priceCopMonthly);
      expect(tier.priceCopYearly).toBe(plan?.priceCopYearly);
      expect(tier.modules).toEqual(plan?.modules);
      expect(tier.maxAgents).toBe(plan?.maxAgents);
      expect(tier.maxConversationsMo).toBe(plan?.maxConversationsMo);
      expect(tier.aiConversationsMo).toBe(plan?.aiConversationsMo);
      expect(tier.aiMessagesMo).toBe(plan?.aiMessagesMo);
      expect(tier.aiMaxPerConversation).toBe(plan?.aiMaxPerConversation);
      expect(tier.trialDays).toBe(TRIAL_DAYS[tier.id]);
    }
  });

  it('incluye los límites IA y flags de los 4 planes aprobados', () => {
    expect(
      catalogTiers().map((t) => [
        t.id,
        t.aiConversationsMo,
        t.aiMessagesMo,
        t.aiMaxPerConversation,
        t.isFree,
        t.allowByok,
        t.allowAiPacks,
      ])
    ).toEqual([
      ['free', 5, null, 10, true, false, false],
      ['starter', 30, null, 10, false, false, true],
      ['pro', 100, null, 10, false, false, true],
      ['business', null, 10_000, 10, false, true, false],
    ]);
  });

  it('mapea Free (is_free) y Business híbrido (2 asientos + extra)', () => {
    const free = toPricingTier(
      starterRow({
        id: 'free',
        name: 'Free',
        price_cop_monthly: 0,
        price_cop_yearly: 0,
        modules: ['crm_ai'],
        max_agents: 1,
        max_conversations_mo: 50,
        ai_conversations_mo: 5,
        is_free: true,
        allow_ai_packs: false,
        included_seats: 1,
        sort_order: 0,
      })
    );
    expect(free).toMatchObject({
      id: 'free',
      isFree: true,
      trialDays: 0,
      includedSeats: 1,
    });
    const business = toPricingTier(
      starterRow({
        id: 'business',
        name: 'Business',
        modules: ['crm_ai', 'collections', 'scheduling', 'dian', 'parser'],
        max_agents: null,
        max_conversations_mo: null,
        ai_conversations_mo: null,
        ai_messages_mo: 10_000,
        is_free: false,
        allow_byok: true,
        allow_ai_packs: false,
        included_seats: 2,
        extra_seat_price_cop_monthly: 69_000,
        extra_seat_price_cop_yearly: 759_000,
        sort_order: 3,
      })
    );
    expect(business).toMatchObject({
      allowByok: true,
      includedSeats: 2,
      extraSeatPriceCopMonthly: 69_000,
      extraSeatPriceCopYearly: 759_000,
    });
  });
});

// ============================================================
// loadPricingTiers — comportamiento de la carga de /pricing con la
// fuente de datos inyectada (la página pasa el fetcher de Supabase;
// null cuando no hay env). La página pública NUNCA debe quedar
// vacía: toda rama de fallo cae al catálogo espejo.
// ============================================================

function okSource(rows: PlanRow[] | null): PlanRowsSource {
  return async () => ({ rows, error: null });
}

const seedTiers = [
  starterRow(),
  starterRow({
    id: 'pro',
    name: 'Pro',
    price_cop_monthly: 150_000,
    sort_order: 2,
  }),
  starterRow({
    id: 'business',
    name: 'Business',
    price_cop_monthly: 249_000,
    sort_order: 3,
  }),
];

describe('loadPricingTiers (comportamiento de la carga de /pricing)', () => {
  it('DB ok → devuelve los tiers de la DB, no el catálogo', async () => {
    const dbRow = starterRow({ name: 'Starter DB', price_cop_monthly: 95_000 });
    const tiers = await loadPricingTiers(okSource([dbRow]));
    expect(tiers).toHaveLength(1);
    expect(tiers[0].name).toBe('Starter DB');
    expect(tiers[0].priceCopMonthly).toBe(95_000);
  });

  it('DB ok con límites IA override → respeta los valores de la DB', async () => {
    const dbRow = starterRow({
      ai_conversations_mo: 45,
      ai_messages_mo: 500,
      ai_max_per_conversation: 7,
    });
    const tiers = await loadPricingTiers(okSource([dbRow]));
    expect(tiers[0].aiConversationsMo).toBe(45);
    expect(tiers[0].aiMessagesMo).toBe(500);
    expect(tiers[0].aiMaxPerConversation).toBe(7);
  });

  it('DB error → catálogo espejo (y lo loggea)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tiers = await loadPricingTiers(async () => ({
      rows: null,
      error: 'permission denied',
    }));
    expect(tiers).toEqual(catalogTiers());
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it.each([
    ['filas vacías', [] as PlanRow[]],
    ['rows null', null],
  ])('DB sin datos (%s) → catálogo espejo', async (_label, rows) => {
    const tiers = await loadPricingTiers(okSource(rows));
    expect(tiers).toEqual(catalogTiers());
  });

  it('DB devuelve solo basura no publicable → catálogo espejo', async () => {
    const tiers = await loadPricingTiers(
      okSource([
        starterRow({ id: 'gold' }),
        starterRow({ price_cop_monthly: -5 }),
      ])
    );
    expect(tiers).toEqual(catalogTiers());
  });

  it('la fuente lanza (DB caída / sin red) → catálogo espejo (y lo loggea)', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tiers = await loadPricingTiers(async () => {
      throw new Error('fetch failed');
    });
    expect(tiers).toEqual(catalogTiers());
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('sin fuente (env de Supabase ausente) → catálogo espejo, sin llamar nada', async () => {
    const tiers = await loadPricingTiers(null);
    expect(tiers).toEqual(catalogTiers());
  });

  it('invoca la fuente exactamente una vez', async () => {
    const source = vi.fn(okSource(seedTiers));
    const tiers = await loadPricingTiers(source);
    expect(source).toHaveBeenCalledTimes(1);
    expect(tiers.map((t) => t.id)).toEqual(['starter', 'pro', 'business']);
  });
});

// ============================================================
// planRowsSource — adaptador cliente anon → PlanRowsSource.
// La página /pricing lo compone con createAnonClient() (sin
// cookies → render cacheable); el chequeo de env vive en
// createAnonClient, que devuelve null y acá se propaga como
// fuente nula (→ catálogo espejo vía loadPricingTiers).
// ============================================================

/** Fake estructural del chain de PostgREST que usa la fuente. */
function fakePlanClient(result: {
  data?: PlanRow[] | null;
  error?: { message: string } | null;
}) {
  const calls: string[] = [];
  const filter = {
    eq: (column: string, value: unknown) => {
      calls.push(`eq(${column},${String(value)})`);
      return filter;
    },
    order: (column: string) => {
      calls.push(`order(${column})`);
      return Promise.resolve({
        data: result.data ?? null,
        error: result.error ?? null,
      });
    },
  };
  const client = {
    from: (table: string) => ({
      select: (columns: string) => {
        calls.push(`from(${table})`);
        calls.push(`select(${columns})`);
        return filter;
      },
    }),
  };
  return { client, calls };
}

describe('planRowsSource (adaptador del cliente anon)', () => {
  it('cliente null (sin env) → fuente null', () => {
    expect(planRowsSource(null)).toBeNull();
  });

  it('consulta planes activos ordenados y devuelve las filas', async () => {
    const { client, calls } = fakePlanClient({ data: [starterRow()] });
    const source = planRowsSource(client)!;
    expect(source).not.toBeNull();

    const result = await source();

    expect(result.error).toBeNull();
    expect(result.rows).toEqual([starterRow()]);
    expect(calls[0]).toBe('from(plans)');
    expect(calls[1]).toContain('price_cop_monthly');
    expect(calls[1]).toContain('ai_conversations_mo');
    expect(calls[1]).toContain('ai_messages_mo');
    expect(calls[1]).toContain('ai_max_per_conversation');
    expect(calls[1]).toContain('is_free');
    expect(calls[1]).toContain('allow_byok');
    expect(calls[1]).toContain('allow_ai_packs');
    expect(calls[1]).toContain('included_seats');
    expect(calls[1]).toContain('extra_seat_price_cop_monthly');
    expect(calls[1]).toContain('extra_seat_price_cop_yearly');
    expect(calls).toContain('eq(is_active,true)');
    expect(calls).toContain('order(sort_order)');
  });

  it('error del gateway → se propaga como mensaje, sin filas', async () => {
    const { client } = fakePlanClient({
      error: { message: 'relation "plans" does not exist' },
    });
    const result = await planRowsSource(client)!();
    expect(result).toEqual({
      rows: null,
      error: 'relation "plans" does not exist',
    });
  });

  it('data null sin error → rows null (loadPricingTiers cae al catálogo)', async () => {
    const { client } = fakePlanClient({ data: null });
    const tiers = await loadPricingTiers(planRowsSource(client));
    expect(tiers).toEqual(catalogTiers());
  });

  it('extremo a extremo: cliente con las 3 filas del seed → tiers de la DB', async () => {
    const { client } = fakePlanClient({ data: seedTiers });
    const tiers = await loadPricingTiers(planRowsSource(client));
    expect(tiers.map((t) => t.id)).toEqual(['starter', 'pro', 'business']);
    expect(tiers[0].priceCopMonthly).toBe(90_000);
  });
});
