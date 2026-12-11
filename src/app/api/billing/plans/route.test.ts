/**
 * GET /api/billing/plans — catálogo de planes activos.
 *
 * Autenticado (cualquier miembro); lee la tabla `plans` con el
 * cliente SSR (la RLS `plans_read_active` respalda). El test usa la
 * DB fake del repo (molde flows/fake-db.test-helper.ts) y solo
 * mockea auth + next/server: las respuestas de error reales
 * (toErrorResponse) se conservan.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  throwUnauthorized: false,
  throwForbidden: false,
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

import { GET } from "./route";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: { plans?: Record<string, unknown>[]; error?: string };
};

const PLANS = [
  {
    id: "starter",
    name: "Starter",
    price_cop_monthly: 90000,
    price_cop_yearly: 900000,
    modules: ["crm_ai", "collections"],
    max_agents: 2,
    max_conversations_mo: 1000,
    is_active: true,
    sort_order: 1,
  },
  {
    id: "pro",
    name: "Pro",
    price_cop_monthly: 150000,
    price_cop_yearly: 1500000,
    modules: ["crm_ai", "collections", "scheduling"],
    max_agents: null,
    max_conversations_mo: null,
    is_active: true,
    sort_order: 2,
  },
  {
    id: "legacy",
    name: "Legacy",
    price_cop_monthly: 1,
    price_cop_yearly: null,
    modules: ["crm_ai"],
    max_agents: null,
    max_conversations_mo: null,
    is_active: false,
    sort_order: 9,
  },
];

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.throwForbidden = false;
  const db = createFakeDb({ plans: structuredClone(PLANS) });
  h.ctx = {
    supabase: db,
    userId: "user-1",
    accountId: "acc-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  };
});

describe("GET /api/billing/plans", () => {
  it("devuelve solo los planes activos", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.plans?.map((p) => p.id)).toEqual(["starter", "pro"]);
  });

  it("sin sesión → 401 (toErrorResponse real)", async () => {
    h.throwUnauthorized = true;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
    expect(res.body.error).toBeTruthy();
  });

  it("sesión sin cuenta (ForbiddenError) → 403 vía toErrorResponse (F7)", async () => {
    h.throwForbidden = true;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(403);
    expect(res.body.error).toBeTruthy();
  });
});

describe("GET /api/billing/plans — rate limit (T6.2)", () => {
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
