/**
 * GET /api/billing/invoices — historial de facturas del caller.
 *
 * Lee con el cliente SSR (RLS member-read respalda) filtrado por la
 * cuenta del contexto: el test fija que filas de otra cuenta nunca
 * aparecen en la respuesta.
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
  body: { invoices?: Record<string, unknown>[]; error?: string };
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.throwForbidden = false;
  const db = createFakeDb({
    billing_invoices: [
      {
        id: "inv-1",
        account_id: "acc-1",
        number: "SUB-2026-000001",
        amount_cop: 150000,
        status: "paid",
        period_start: "2026-11-01",
        period_end: "2026-11-30",
        due_date: "2026-12-05",
        paid_at: "2026-12-01T10:00:00Z",
        created_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "inv-2",
        account_id: "acc-1",
        number: "SUB-2026-000002",
        amount_cop: 150000,
        status: "open",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        due_date: "2027-01-05",
        paid_at: null,
        created_at: "2026-12-01T00:00:00Z",
      },
      {
        id: "inv-ajena",
        account_id: "acc-2",
        number: "SUB-2026-999999",
        amount_cop: 90000,
        status: "paid",
        period_start: "2026-12-01",
        period_end: "2026-12-31",
        due_date: "2027-01-05",
        paid_at: null,
        created_at: "2026-12-02T00:00:00Z",
      },
    ],
  });
  h.ctx = {
    supabase: db,
    userId: "user-1",
    accountId: "acc-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  };
});

describe("GET /api/billing/invoices", () => {
  it("devuelve solo las facturas de la cuenta del caller", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.invoices?.map((i) => i.id).sort()).toEqual([
      "inv-1",
      "inv-2",
    ]);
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

describe("GET /api/billing/invoices — rate limit (T6.2)", () => {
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
