import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  role: "admin" as string,
  status: {
    period: "2026-12-01",
    enabled: true,
    eligible: true,
    reason: "ok" as string | null,
    packs: [] as Record<string, unknown>[],
    remaining: { ai_conversations: 0, packs: [] as Record<string, unknown>[] },
  },
  calls: [] as { db: unknown; accountId: string }[],
  rateAllowed: true,
  rateCalls: [] as { key: string; opts: unknown }[],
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
    requireRole: vi.fn(async (min: string) => {
      if (min === "admin" && h.role !== "admin" && h.role !== "owner") {
        throw new actual.ForbiddenError();
      }
      return {
        userId: "user-1",
        accountId: "acc-1",
        role: h.role,
        supabase: {},
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/billing/addons", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/addons")>();
  return {
    ...actual,
    getAddonsStatus: vi.fn(async (db: unknown, accountId: string) => {
      h.calls.push({ db, accountId });
      return h.status;
    }),
  };
});

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (key: string, opts: unknown) => {
    h.rateCalls.push({ key, opts });
    return { success: h.rateAllowed, remaining: 0, reset: Date.now() + 1000, limit: 1 };
  },
  rateLimitResponse: () => ({
    body: { error: "rate limit" },
    status: 429,
    headers: {},
  }),
  RATE_LIMITS: {
    billingRead: { limit: 120, windowMs: 60_000 },
    adminAction: { limit: 30, windowMs: 60_000 },
  },
}));

import { GET } from "./route";

type Res = { status: number; body: Record<string, unknown> };

beforeEach(() => {
  h.role = "admin";
  h.calls = [];
  h.rateAllowed = true;
  h.rateCalls = [];
  h.status = {
    period: "2026-12-01",
    enabled: true,
    eligible: true,
    reason: "ok",
    packs: [
      {
        id: "ai_conv_10",
        name: "Paquete de 10 conversaciones IA",
        description: null,
        quantity: 10,
        price_cop: 30000,
        metric: "ai_conversations",
        is_active: true,
      },
    ],
    remaining: {
      ai_conversations: 7,
      packs: [
        {
          purchase_id: "pur-1",
          pack_id: "ai_conv_10",
          name: "Paquete de 10 conversaciones IA",
          quantity: 10,
          remaining: 7,
          expires_at: "2027-01-01T00:00:00.000Z",
        },
      ],
    },
  };
});

describe("GET /api/billing/addons", () => {
  it("admin recibe catálogo, remaining y elegibilidad; usa billingRead y db admin", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      period: "2026-12-01",
      enabled: true,
      eligible: true,
      reason: "ok",
    });
    expect(res.body.remaining).toMatchObject({ ai_conversations: 7 });
    expect(h.calls).toEqual([{ db: { tag: "admin-db" }, accountId: "acc-1" }]);
    expect(h.rateCalls[0]).toMatchObject({
      key: "billing-addons:user-1",
      opts: { limit: 120, windowMs: 60_000 },
    });
  });

  it("owner también puede leer", async () => {
    h.role = "owner";
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
  });

  it("agente/viewer → 403 y no consulta addons", async () => {
    h.role = "agent";
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it("rate limit excedido → 429 sin consultar addons", async () => {
    h.rateAllowed = false;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(429);
    expect(h.calls).toHaveLength(0);
  });
});
