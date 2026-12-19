import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  rpcResult: {
    data: [{ has_module: true, period: "2026-12-01", used: 3, limit_value: 20 }],
    error: null as { code?: string } | null,
  },
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/auth/account", () => ({
  requireRole: vi.fn(async () => ({
    supabase: {},
    accountId: "acc-1",
    userId: "user-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  })),
  toErrorResponse: vi.fn((err: unknown) => ({
    body: { error: err instanceof Error ? err.message : "error" },
    status: 500,
  })),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ fn, args });
      return h.rpcResult;
    },
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => ({ body: {}, status: 429 }),
  RATE_LIMITS: { billingRead: { limit: 1, windowMs: 1 } },
}));

import { GET } from "./route";

beforeEach(() => {
  h.rpcCalls = [];
  h.rpcResult = {
    data: [{ has_module: true, period: "2026-12-01", used: 3, limit_value: 20 }],
    error: null,
  };
});

describe("GET /api/whatsapp/broadcast/quota", () => {
  it("returns the quota status for the session account", async () => {
    const res = (await GET()) as unknown as { status: number; body: Record<string, unknown> };
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      has_module: true,
      period: "2026-12-01",
      used: 3,
      limit: 20,
    });
    expect(h.rpcCalls).toEqual([
      { fn: "broadcast_quota_status", args: { target_account_id: "acc-1" } },
    ]);
  });

  it("keeps Business unlimited as null", async () => {
    h.rpcResult.data = [
      { has_module: true, period: "2026-12-01", used: 4, limit_value: null },
    ] as never;
    const res = (await GET()) as unknown as { status: number; body: Record<string, unknown> };
    expect(res.status).toBe(200);
    expect(res.body.limit).toBeNull();
    expect(res.body.used).toBe(4);
  });

  it("returns a controlled 500 when the RPC fails", async () => {
    h.rpcResult = { data: null as never, error: { code: "XX000" } };
    const res = (await GET()) as unknown as { status: number; body: Record<string, unknown> };
    expect(res.status).toBe(500);
    expect(res.body.error).toBeTruthy();
  });
});
