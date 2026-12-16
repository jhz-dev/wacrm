import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  reap: vi.fn(async () => 2),
  drain: vi.fn(async () => ({
    processed: 3,
    parsed: 1,
    needs_review: 1,
    failed: 0,
    requeued: 1,
  })),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/parser/queue", () => ({
  reapExpiredLeases: h.reap,
}));

vi.mock("@/lib/parser/worker", () => ({
  drainParserQueue: h.drain,
}));

import { GET } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function get(secret?: string): Promise<Res> {
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers["x-cron-secret"] = secret;
  return GET(new Request("http://t/api/parser/cron", { headers })) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.stubEnv("PARSER_CRON_SECRET", "");
  vi.stubEnv("AUTOMATION_CRON_SECRET", "");
  vi.stubEnv("PARSER_BATCH_SIZE", "");
  vi.stubEnv("PARSER_MAX_ATTEMPTS", "");
  vi.stubEnv("PARSER_LEASE_SECONDS", "");
  h.reap.mockClear();
  h.reap.mockResolvedValue(2);
  h.drain.mockClear();
  h.drain.mockResolvedValue({
    processed: 3,
    parsed: 1,
    needs_review: 1,
    failed: 0,
    requeued: 1,
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/parser/cron", () => {
  it("returns 503 when no cron secret is configured", async () => {
    const res = await get("anything");
    expect(res.status).toBe(503);
    expect(h.reap).not.toHaveBeenCalled();
    expect(h.drain).not.toHaveBeenCalled();
  });

  it("returns 401 for missing, wrong or different-length secrets", async () => {
    process.env.PARSER_CRON_SECRET = "parser-secret-123";
    expect((await get()).status).toBe(401);
    expect((await get("wrong")).status).toBe(401);
    expect((await get("parser-secret-1234")).status).toBe(401);
    expect(h.reap).not.toHaveBeenCalled();
  });

  it("reaps leases, drains a bounded batch and returns safe counters", async () => {
    process.env.PARSER_CRON_SECRET = "parser-secret-123";
    const res = await get("parser-secret-123");
    expect(res.status).toBe(200);
    expect(h.reap).toHaveBeenCalledWith(h.db, 3);
    expect(h.drain).toHaveBeenCalledWith(
      expect.objectContaining({
        db: h.db,
        workerId: expect.stringMatching(/^cron-/),
        batchSize: 3,
        maxAttempts: 3,
        leaseSeconds: 180,
      }),
    );
    expect(res.body).toEqual({
      processed: 3,
      parsed: 1,
      needs_review: 1,
      failed: 0,
      requeued: 1,
      reaped: 2,
    });
  });

  it("respects PARSER_* env knobs", async () => {
    process.env.PARSER_CRON_SECRET = "parser-secret-123";
    process.env.PARSER_BATCH_SIZE = "5";
    process.env.PARSER_MAX_ATTEMPTS = "4";
    process.env.PARSER_LEASE_SECONDS = "240";
    await get("parser-secret-123");
    expect(h.reap).toHaveBeenCalledWith(h.db, 4);
    expect(h.drain).toHaveBeenCalledWith(
      expect.objectContaining({
        batchSize: 5,
        maxAttempts: 4,
        leaseSeconds: 240,
      }),
    );
  });

  it("falls back to AUTOMATION_CRON_SECRET and prefers the dedicated secret", async () => {
    process.env.AUTOMATION_CRON_SECRET = "fallback-secret";
    expect((await get("fallback-secret")).status).toBe(200);
    process.env.PARSER_CRON_SECRET = "dedicated-secret";
    expect((await get("fallback-secret")).status).toBe(401);
    expect((await get("dedicated-secret")).status).toBe(200);
  });

  it("returns 500 without leaking internals when the run throws", async () => {
    process.env.PARSER_CRON_SECRET = "parser-secret-123";
    h.reap.mockRejectedValueOnce(new Error("boom secret 3001234567"));
    const res = await get("parser-secret-123");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    const errorCalls = (
      console.error as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    expect(JSON.stringify(errorCalls)).not.toContain("3001234567");
    expect(h.drain).not.toHaveBeenCalled();
  });
});
