import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  reap: vi.fn(async () => 2),
  drain: vi.fn(async () => ({
    processed: 3,
    jobs_ok: 2,
    jobs_retried: 1,
    jobs_failed: 0,
    reconciled: 1,
    documents_stored: 1,
  })),
  reconcile: vi.fn(async () => ({
    reconciled: 2,
    events_processed: 4,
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

vi.mock("@/lib/dian/outbox", () => ({
  reapExpiredOutbox: h.reap,
}));

vi.mock("@/lib/dian/worker", () => ({
  drainDianOutbox: h.drain,
}));

vi.mock("@/lib/dian/reconcile", () => ({
  reconcileDianOutbox: h.reconcile,
}));

import { GET, maxDuration, POST } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function call(
  secret?: string,
  method: "GET" | "POST" = "GET",
): Promise<Res> {
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers["x-cron-secret"] = secret;
  const request = new Request("http://t/api/dian/cron", { method, headers });
  return (method === "GET" ? GET(request) : POST(request)) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.stubEnv("DIAN_CRON_SECRET", "");
  vi.stubEnv("AUTOMATION_CRON_SECRET", "");
  vi.stubEnv("DIAN_BATCH_SIZE", "");
  vi.stubEnv("DIAN_MAX_ATTEMPTS", "");
  vi.stubEnv("DIAN_LEASE_SECONDS", "");
  h.reap.mockClear();
  h.reap.mockResolvedValue(2);
  h.drain.mockClear();
  h.drain.mockResolvedValue({
    processed: 3,
    jobs_ok: 2,
    jobs_retried: 1,
    jobs_failed: 0,
    reconciled: 1,
    documents_stored: 1,
  });
  h.reconcile.mockClear();
  h.reconcile.mockResolvedValue({ reconciled: 2, events_processed: 4 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/api/dian/cron", () => {
  it("returns 503 when no cron secret is configured", async () => {
    const res = await call("anything");
    expect(res.status).toBe(503);
    expect(h.reap).not.toHaveBeenCalled();
    expect(h.drain).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  it("returns 401 for missing, wrong or different-length secrets", async () => {
    process.env.DIAN_CRON_SECRET = "dian-secret-123";
    expect((await call()).status).toBe(401);
    expect((await call("wrong")).status).toBe(401);
    expect((await call("dian-secret-1234")).status).toBe(401);
    expect(h.reap).not.toHaveBeenCalled();
  });

  it("runs reap → drain → reconcile and returns safe counters (GET and POST)", async () => {
    process.env.DIAN_CRON_SECRET = "dian-secret-123";
    for (const method of ["GET", "POST"] as const) {
      const res = await call("dian-secret-123", method);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        processed: 3,
        jobs_ok: 2,
        jobs_retried: 1,
        jobs_failed: 0,
        reaped: 2,
        reconciled: 3,
        events_processed: 4,
      });
    }
    expect(h.reap).toHaveBeenCalledWith(h.db, 5);
    expect(h.drain).toHaveBeenCalledWith(
      expect.objectContaining({
        db: h.db,
        workerId: expect.stringMatching(/^cron-/),
        batchSize: 5,
        maxAttempts: 5,
        leaseSeconds: 120,
      }),
    );
    expect(h.reconcile).toHaveBeenCalledWith(
      h.db,
      expect.objectContaining({ now: expect.any(Function) }),
    );
    expect(maxDuration).toBe(120);
  });

  it("respects DIAN_* env knobs", async () => {
    process.env.DIAN_CRON_SECRET = "dian-secret-123";
    process.env.DIAN_BATCH_SIZE = "7";
    process.env.DIAN_MAX_ATTEMPTS = "3";
    process.env.DIAN_LEASE_SECONDS = "240";
    await call("dian-secret-123");
    expect(h.reap).toHaveBeenCalledWith(h.db, 3);
    expect(h.drain).toHaveBeenCalledWith(
      expect.objectContaining({
        batchSize: 7,
        maxAttempts: 3,
        leaseSeconds: 240,
      }),
    );
  });

  it("falls back to AUTOMATION_CRON_SECRET and prefers the dedicated secret", async () => {
    process.env.AUTOMATION_CRON_SECRET = "fallback-secret";
    expect((await call("fallback-secret")).status).toBe(200);
    process.env.DIAN_CRON_SECRET = "dedicated-secret";
    expect((await call("fallback-secret")).status).toBe(401);
    expect((await call("dedicated-secret")).status).toBe(200);
  });

  it("returns 500 without leaking internals when the run throws", async () => {
    process.env.DIAN_CRON_SECRET = "dian-secret-123";
    h.drain.mockRejectedValueOnce(new Error("boom secret 3001234567"));
    const res = await call("dian-secret-123");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
    const errorCalls = (
      console.error as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    expect(JSON.stringify(errorCalls)).not.toContain("3001234567");
    expect(h.reconcile).not.toHaveBeenCalled();
  });
});
