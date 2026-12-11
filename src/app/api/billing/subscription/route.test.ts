/**
 * GET /api/billing/subscription — suscripción viva del caller.
 *
 * La ruta delega en el núcleo (`getCurrentSubscription`, service
 * role): el test mockea solo el admin-client con la DB fake y deja
 * correr el código real del lib — integración lib+ruta sin red.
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

import { GET } from "./route";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: { subscription?: Record<string, unknown> | null; error?: string };
};

const SUB_ROW = {
  id: "sub-1",
  account_id: "acc-1",
  plan_id: "pro",
  status: "trialing",
  trial_ends_at: "2026-12-30T00:00:00Z",
  current_period_start: "2026-12-10T00:00:00Z",
  current_period_end: "2026-12-30T00:00:00Z",
  cancel_at_period_end: false,
  payment_provider: "wompi",
};

const PLAN_ROW = {
  id: "pro",
  name: "Pro",
  price_cop_monthly: 150000,
  price_cop_yearly: 1500000,
  modules: ["crm_ai", "collections", "scheduling"],
  max_agents: null,
  max_conversations_mo: null,
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.throwForbidden = false;
  h.db = createFakeDb({
    subscriptions: [structuredClone(SUB_ROW)],
    plans: [structuredClone(PLAN_ROW)],
  });
  h.ctx = {
    supabase: {},
    userId: "user-1",
    accountId: "acc-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  };
});

describe("GET /api/billing/subscription", () => {
  it("devuelve la suscripción viva con el plan anidado", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.subscription).toMatchObject({
      id: "sub-1",
      accountId: "acc-1",
      planId: "pro",
      status: "trialing",
    });
    expect(res.body.subscription?.plan).toMatchObject({
      id: "pro",
      modules: ["crm_ai", "collections", "scheduling"],
    });
  });

  it("sin suscripción → 200 con subscription null (cuenta legacy)", async () => {
    h.db = createFakeDb({ subscriptions: [], plans: [] });
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.subscription).toBeNull();
  });

  it("nunca filtra la suscripción de otra cuenta", async () => {
    h.db = createFakeDb({
      subscriptions: [{ ...structuredClone(SUB_ROW), account_id: "acc-OTRA" }],
      plans: [structuredClone(PLAN_ROW)],
    });
    const res = (await GET()) as unknown as Res;
    expect(res.body.subscription).toBeNull();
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

describe("GET /api/billing/subscription — rate limit (T6.2)", () => {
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
