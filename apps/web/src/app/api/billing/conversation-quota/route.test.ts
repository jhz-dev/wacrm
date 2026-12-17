// ============================================================
// GET /api/billing/conversation-quota — entitlement de envío de una
// conversación en el período UTC actual (gate over-limit).
// ============================================================
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { currentPeriodKey } from "@/lib/billing/usage";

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
    requireRole: vi.fn(async () => {
      if (h.throwUnauthorized) throw new actual.UnauthorizedError();
      if (h.throwForbidden) throw new actual.ForbiddenError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

import { GET } from "./route";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown> & {
    allowed?: boolean;
    reason?: string;
    period?: string;
    limit?: number | null;
    used?: number;
    withinQuota?: boolean;
    error?: string;
  };
};

const PERIOD = currentPeriodKey();

function seed(tables: FakeTables = {}) {
  h.db = createFakeDb({
    plans: [
      { id: "starter", max_conversations_mo: 2 },
      { id: "business", max_conversations_mo: null },
    ],
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "starter",
        status: "active",
      },
    ],
    usage_counters: [
      { account_id: "acc-1", period: PERIOD, metric: "conversations", used: 2 },
    ],
    ...tables,
  });
  return h.db;
}

function call(conversationId?: string): Promise<Res> {
  const url = conversationId
    ? `http://t/api/billing/conversation-quota?conversation_id=${conversationId}`
    : "http://t/api/billing/conversation-quota";
  return GET(new Request(url)) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.throwForbidden = false;
  seed({
    conversations: [
      { id: "conv-1", account_id: "acc-1" },
      { id: "conv-2", account_id: "acc-1" },
      { id: "conv-foreign", account_id: "acc-2" },
    ],
    conversation_quota_usage: [
      {
        account_id: "acc-1",
        conversation_id: "conv-1",
        period: PERIOD,
        within_quota: false,
      },
      {
        account_id: "acc-1",
        conversation_id: "conv-2",
        period: PERIOD,
        within_quota: true,
      },
      {
        account_id: "acc-1",
        conversation_id: "conv-3",
        period: PERIOD,
        within_quota: true,
      },
    ],
  });
  h.ctx = {
    supabase: h.db,
    userId: "user-1",
    accountId: "acc-1",
    role: "viewer",
    account: { id: "acc-1", name: "Test" },
  };
});

describe("GET /api/billing/conversation-quota", () => {
  it("returns the entitlement for a within-quota conversation (viewer allowed)", async () => {
    const res = await call("conv-2");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      allowed: true,
      reason: "within_quota",
      period: PERIOD,
      withinQuota: true,
    });
  });

  it("returns allowed=false over_limit for a blocked conversation", async () => {
    const res = await call("conv-1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      allowed: false,
      reason: "over_limit",
      period: PERIOD,
      limit: 2,
      used: 2,
      withinQuota: false,
    });
  });

  it("allows a blocked conversation after a plan upgrade leaves capacity", async () => {
    seed({
      conversations: [{ id: "conv-1", account_id: "acc-1" }],
      conversation_quota_usage: [
        {
          account_id: "acc-1",
          conversation_id: "conv-1",
          period: PERIOD,
          within_quota: false,
        },
      ],
      subscriptions: [
        {
          id: "sub-1",
          account_id: "acc-1",
          plan_id: "starter",
          status: "active",
        },
      ],
      plans: [{ id: "starter", max_conversations_mo: 5 }],
      usage_counters: [
        {
          account_id: "acc-1",
          period: PERIOD,
          metric: "conversations",
          used: 1,
        },
      ],
    });
    const res = await call("conv-1");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      allowed: true,
      reason: "promoted_capacity",
    });
  });

  it("400s when conversation_id is missing", async () => {
    const res = await call();
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it("404s for a conversation from another account without leaking data", async () => {
    const res = await call("conv-foreign");
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("acc-2");
    expect(JSON.stringify(res.body)).not.toContain("allowed");
  });

  it("404s for an unknown conversation", async () => {
    const res = await call("conv-missing");
    expect(res.status).toBe(404);
  });

  it("maps Unauthorized/Forbidden to 401/403", async () => {
    h.throwUnauthorized = true;
    expect((await call("conv-1")).status).toBe(401);
    h.throwUnauthorized = false;
    h.throwForbidden = true;
    expect((await call("conv-1")).status).toBe(403);
  });

  it("rate-limits per user with Retry-After", async () => {
    for (let i = 0; i < 120; i++) {
      const res = await call("conv-2");
      expect(res.status).toBe(200);
    }
    const limited = await call("conv-2");
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
  });
});
