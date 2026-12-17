import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  handleCalls: [] as Request[],
  result: {
    status: 200,
    body: { received: true },
  } as {
    status: number;
    body: Record<string, unknown>;
    process?: () => Promise<void>;
  },
  afterCallbacks: [] as (() => Promise<void> | void)[],
  processCalls: 0,
  throwHandle: null as Error | null,
}));

vi.mock("next/server", () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb);
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/dian/webhook", () => ({
  handleDianWebhook: vi.fn(async (request: Request) => {
    h.handleCalls.push(request);
    if (h.throwHandle) throw h.throwHandle;
    return h.result;
  }),
}));

import { maxDuration, POST } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function post() {
  return POST(
    new Request("http://t/api/dian/webhook", {
      method: "POST",
      body: "{}",
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.handleCalls = [];
  h.afterCallbacks = [];
  h.processCalls = 0;
  h.throwHandle = null;
  h.result = { status: 200, body: { received: true } };
});

describe("POST /api/dian/webhook route", () => {
  it("returns fast 2xx and schedules processing in after()", async () => {
    h.result = {
      status: 200,
      body: { received: true },
      process: async () => {
        h.processCalls += 1;
      },
    };
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(h.handleCalls).toHaveLength(1);
    expect(h.afterCallbacks).toHaveLength(1);
    expect(h.processCalls).toBe(0);
    await h.afterCallbacks[0]();
    expect(h.processCalls).toBe(1);
    expect(maxDuration).toBe(60);
  });

  it("does not schedule after() when no processing is needed", async () => {
    h.result = { status: 401, body: { error: "Invalid signature" } };
    const res = await post();
    expect(res.status).toBe(401);
    expect(h.afterCallbacks).toEqual([]);
  });

  it("returns 400/413 statuses from the handler unchanged", async () => {
    h.result = { status: 413, body: { error: "Payload too large" } };
    expect((await post()).status).toBe(413);
    h.result = { status: 400, body: { error: "Invalid payload" } };
    expect((await post()).status).toBe(400);
  });

  it("returns a generic 500 without leaking internals on unexpected failures", async () => {
    h.throwHandle = new Error("boom secret-token-123");
    const res = await post();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    const calls = (
      console.error as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    expect(JSON.stringify(calls)).not.toContain("secret-token-123");
  });
});
