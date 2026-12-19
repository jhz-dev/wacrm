import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  allowed: true,
  parent: {
    data: { id: "b1", status: "sending" } as
      | { id: string; status: string }
      | null,
    error: null as unknown,
  },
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
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => h.parent,
            }),
          }),
        }),
      }),
    },
    accountId: "acc-1",
    userId: "user-1",
    role: "agent",
    account: { id: "acc-1", name: "Test" },
  })),
  toErrorResponse: vi.fn((err: unknown) => ({
    body: { error: err instanceof Error ? err.message : "error" },
    status: 500,
  })),
}));

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async (_accountId: string, module: string) => {
    if (module !== "broadcasts") throw new Error("unexpected module");
    return h.allowed;
  }),
}));

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => ({ body: {}, status: 429 }),
  RATE_LIMITS: { broadcast: { limit: 1, windowMs: 1 } },
}));

import { POST } from "./route";

function req(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/whatsapp/broadcast", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.allowed = true;
  h.parent = { data: { id: "b1", status: "sending" }, error: null };
});

describe("POST /api/whatsapp/broadcast — module + parent broadcast gate", () => {
  it("rejects accounts without the broadcasts module (403)", async () => {
    h.allowed = false;
    const res = (await POST(
      req({
        broadcast_id: "b1",
        recipients: [{ phone: "+15551234567", params: [] }],
        template_name: "order_ready",
      })
    )) as unknown as { status: number; body: { error?: string } };
    expect(res.status).toBe(403);
    expect(res.body.error).toBeTruthy();
  });

  it("requires a broadcast_id tied to an existing broadcast row", async () => {
    const res = (await POST(
      req({
        recipients: [{ phone: "+15551234567", params: [] }],
        template_name: "order_ready",
      })
    )) as unknown as { status: number; body: { error?: string } };
    expect(res.status).toBe(400);
  });

  it("rejects a foreign/non-sendable broadcast row", async () => {
    h.parent = { data: null, error: null };
    const res = (await POST(
      req({
        broadcast_id: "foreign",
        recipients: [{ phone: "+15551234567", params: [] }],
        template_name: "order_ready",
      })
    )) as unknown as { status: number; body: { error?: string } };
    expect(res.status).toBe(403);
  });

  it("rejects a draft broadcast (not sendable)", async () => {
    h.parent = { data: { id: "b1", status: "draft" }, error: null };
    const res = (await POST(
      req({
        broadcast_id: "b1",
        recipients: [{ phone: "+15551234567", params: [] }],
        template_name: "order_ready",
      })
    )) as unknown as { status: number; body: { error?: string } };
    expect(res.status).toBe(403);
  });
});
