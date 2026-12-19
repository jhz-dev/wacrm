import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  allowed: true,
  createError: null as Error | null,
  createCalls: [] as unknown[],
}));

vi.mock("next/server", () => ({
  after: (fn: () => unknown) => fn,
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/auth/api-context", () => ({
  requireApiKey: vi.fn(async () => ({
    authType: "api_key",
    supabase: {},
    accountId: "acc-1",
    keyId: "key-1",
    scopes: ["broadcasts:send"],
    createdBy: null,
  })),
}));

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async () => h.allowed),
}));

vi.mock("@/lib/api/v1/respond", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/v1/respond")>();
  return {
    ...actual,
    ok: (data: unknown, status = 200) => ({ status, body: { data } }),
  };
});

vi.mock("@/lib/api/v1/contacts", () => ({
  resolveAuditUserId: vi.fn(async () => "user-1"),
  ContactError: class ContactError extends Error {},
}));

vi.mock("@/lib/whatsapp/broadcast-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/whatsapp/broadcast-core")>();
  return {
    ...actual,
    createBroadcast: vi.fn(async (...args: unknown[]) => {
      h.createCalls.push(args);
      if (h.createError) throw h.createError;
      return {
        broadcastId: "b1",
        planned: [{}],
        rejected: 0,
        duplicates: 0,
      };
    }),
    deliverBroadcast: vi.fn(async () => {}),
  };
});

import { BroadcastError } from "@/lib/whatsapp/broadcast-core";
import { POST } from "./route";

function req(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/v1/broadcasts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  h.allowed = true;
  h.createError = null;
  h.createCalls = [];
});

describe("POST /api/v1/broadcasts — module gate and quota errors", () => {
  it("rejects accounts without the broadcasts module before creating a row", async () => {
    h.allowed = false;
    const res = (await POST(
      req({
        template_name: "order_ready",
        recipients: [{ to: "+15551234567" }],
      })
    )) as unknown as { status: number; body: { error?: { code?: string } } };
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("forbidden");
    expect(h.createCalls).toHaveLength(0);
  });

  it("maps quota trigger errors from broadcast-core to a structured 403", async () => {
    h.createError = new BroadcastError(
      "broadcast_limit_reached",
      "Monthly broadcast limit reached for this plan",
      403
    );
    const res = (await POST(
      req({
        template_name: "order_ready",
        recipients: [{ to: "+15551234567" }],
      })
    )) as unknown as { status: number; body: { error?: { code?: string } } };
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("broadcast_limit_reached");
  });

  it("creates and returns 202 when the module is allowed", async () => {
    const res = (await POST(
      req({
        template_name: "order_ready",
        recipients: [{ to: "+15551234567" }],
      })
    )) as unknown as { status: number; body: { data?: { broadcast_id?: string } } };
    expect(res.status).toBe(202);
    expect(res.body.data?.broadcast_id).toBe("b1");
    expect(h.createCalls).toHaveLength(1);
  });
});
