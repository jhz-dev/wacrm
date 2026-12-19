/**
 * GET /api/billing/usage — contadores del mes + límites del plan.
 *
 * Corre el código real de `@/lib/billing/usage` y `subscription`
 * contra la DB fake (solo se mockea el admin-client).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  throwUnauthorized: false,
  throwForbidden: false,
  db: null as ReturnType<typeof createFakeDb> | null,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers ?? {},
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.throwUnauthorized) throw new actual.UnauthorizedError();
      if (h.throwForbidden) throw new actual.ForbiddenError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

import { currentPeriodKey } from "@/lib/billing/usage";
import { GET } from "./route";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: {
    period?: string;
    counters?: { metric: string; used: number }[];
    limits?: { max_agents: number | null; max_conversations_mo: number | null; max_broadcasts_mo?: number | null };
    plan_id?: string | null;
    billing_interval?: string | null;
    error?: string;
  };
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.throwForbidden = false;
  const period = currentPeriodKey();
  h.db = createFakeDb({
    usage_counters: [
      { account_id: "acc-1", period, metric: "ai_messages", used: 42 },
      { account_id: "acc-1", period, metric: "conversations", used: 7 },
      // Ruido de otra cuenta y de otro período — no debe aparecer.
      { account_id: "acc-2", period, metric: "ai_messages", used: 999 },
      { account_id: "acc-1", period: "2020-01-01", metric: "ai_messages", used: 5 },
    ],
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "starter",
        status: "active",
        trial_ends_at: null,
        current_period_start: "2026-12-01T00:00:00Z",
        current_period_end: "2027-01-01T00:00:00Z",
        cancel_at_period_end: false,
        payment_provider: "wompi",
      },
    ],
    plans: [
      {
        id: "starter",
        name: "Starter",
        price_cop_monthly: 90000,
        price_cop_yearly: 900000,
        modules: ["crm_ai", "collections"],
        max_agents: 2,
        max_conversations_mo: 1000,
      },
    ],
  });
  h.ctx = {
    supabase: {},
    userId: "user-1",
    accountId: "acc-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  };
});

describe("GET /api/billing/usage", () => {
  it("devuelve los contadores del mes en curso, solo de la cuenta del caller", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.period).toMatch(/^\d{4}-\d{2}-01$/);
    expect(res.body.counters).toEqual([
      { metric: "ai_messages", used: 42 },
      { metric: "conversations", used: 7 },
    ]);
  });

  it("adjunta los límites del plan contratado y el intervalo de facturación (monthly default)", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.body.plan_id).toBe("starter");
    expect(res.body.billing_interval).toBe("monthly");
    expect(res.body.limits).toEqual({
      max_agents: 2,
      max_conversations_mo: 1000,
      max_broadcasts_mo: null,
    });
  });

  it("expone billing_interval yearly cuando la suscripción es anual", async () => {
    h.db = createFakeDb({
      usage_counters: [],
      subscriptions: [
        {
          id: "sub-1",
          account_id: "acc-1",
          plan_id: "starter",
          status: "active",
          trial_ends_at: null,
          current_period_start: "2026-12-01T00:00:00Z",
          current_period_end: "2027-12-01T00:00:00Z",
          cancel_at_period_end: false,
          payment_provider: "wompi",
          billing_interval: "yearly",
        },
      ],
      plans: [
        {
          id: "starter",
          name: "Starter",
          price_cop_monthly: 90000,
          price_cop_yearly: 990000,
          modules: ["crm_ai", "collections"],
          max_agents: 2,
          max_conversations_mo: 1000,
        },
      ],
    });
    const res = (await GET()) as unknown as Res;
    expect(res.body.billing_interval).toBe("yearly");
  });

  it("Business híbrido: max_agents es el cupo efectivo de asientos (seats)", async () => {
    h.db = createFakeDb({
      usage_counters: [],
      subscriptions: [
        {
          id: "sub-1",
          account_id: "acc-1",
          plan_id: "business",
          status: "active",
          trial_ends_at: null,
          current_period_start: "2026-12-01T00:00:00Z",
          current_period_end: "2027-01-01T00:00:00Z",
          cancel_at_period_end: false,
          payment_provider: "wompi",
          seats: 4,
        },
      ],
      plans: [
        {
          id: "business",
          name: "Business",
          price_cop_monthly: 249000,
          price_cop_yearly: 2739000,
          modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
          max_agents: null,
          max_conversations_mo: null,
          is_free: false,
          allow_byok: true,
          allow_ai_packs: false,
          included_seats: 2,
          extra_seat_price_cop_monthly: 69000,
          extra_seat_price_cop_yearly: 759000,
          trial_days: 20,
        },
      ],
    });
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.plan_id).toBe("business");
    expect(res.body.limits?.max_agents).toBe(4);
    expect(res.body.limits?.max_conversations_mo).toBeNull();
  });

  it("cuenta legacy sin suscripción → límites null", async () => {
    h.db = createFakeDb({ usage_counters: [], subscriptions: [], plans: [] });
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.plan_id).toBeNull();
    expect(res.body.limits).toEqual({
      max_agents: null,
      max_conversations_mo: null,
      max_broadcasts_mo: null,
    });
  });

  it("sin sesión → 401", async () => {
    h.throwUnauthorized = true;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
  });

  it("sesión sin cuenta (ForbiddenError) → 403 vía toErrorResponse (F7)", async () => {
    h.throwForbidden = true;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(403);
    expect(res.body.error).toBeTruthy();
  });
});

describe("GET /api/billing/usage — rate limit (T6.2)", () => {
  it("presupuesto de lecturas agotado → 429 con Retry-After", async () => {
    for (let i = 0; i < RATE_LIMITS.billingRead.limit; i++) {
      const res = (await GET()) as unknown as Res;
      expect(res.status).toBe(200);
    }
    const limited = (await GET()) as unknown as Res;
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
  });
});
