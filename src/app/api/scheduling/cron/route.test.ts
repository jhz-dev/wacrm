import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  expire: vi.fn(async () => ({ expired_holds: 2, deposits_expired: 1 })),
  process: vi.fn(async () => ({
    sent: 3,
    skipped: 1,
    failed: 0,
    retried: 1,
    requeued: 0,
  })),
  calendar: vi.fn(async () => ({
    synced: 4,
    failed: 1,
    watch_renewed: 2,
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

vi.mock("@/lib/scheduling/reminders", () => ({
  expireStaleHoldsForCronDetailed: h.expire,
  processDueReminders: h.process,
}));

vi.mock("@/lib/scheduling/calendar/sync", () => ({
  processCalendarSyncCron: h.calendar,
}));

import { GET } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function get(secret?: string): Promise<Res> {
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers["x-cron-secret"] = secret;
  return GET(
    new Request("http://t/api/scheduling/cron", { headers }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.stubEnv("SCHEDULING_CRON_SECRET", "");
  vi.stubEnv("AUTOMATION_CRON_SECRET", "");
  h.expire.mockClear();
  h.expire.mockResolvedValue({ expired_holds: 2, deposits_expired: 1 });
  h.process.mockClear();
  h.process.mockResolvedValue({
    sent: 3,
    skipped: 1,
    failed: 0,
    retried: 1,
    requeued: 0,
  });
  h.calendar.mockClear();
  h.calendar.mockResolvedValue({
    synced: 4,
    failed: 1,
    watch_renewed: 2,
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/scheduling/cron", () => {
  it("returns 503 when no cron secret is configured (no auth required)", async () => {
    const res = await get("anything");
    expect(res.status).toBe(503);
    expect(h.expire).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
    expect(h.calendar).not.toHaveBeenCalled();
  });

  it("returns 401 for missing, wrong or different-length header", async () => {
    process.env.SCHEDULING_CRON_SECRET = "cron-secret-123";
    expect((await get()).status).toBe(401);
    expect((await get("wrong")).status).toBe(401);
    expect((await get("cron-secret-1234")).status).toBe(401);
    expect(h.expire).not.toHaveBeenCalled();
  });

  it("drains stale holds + reminders and returns safe counters", async () => {
    process.env.SCHEDULING_CRON_SECRET = "cron-secret-123";
    const res = await get("cron-secret-123");
    expect(res.status).toBe(200);
    expect(h.expire).toHaveBeenCalledWith(h.db, { now: expect.any(Date) });
    expect(h.process).toHaveBeenCalledWith(h.db, {
      now: expect.any(Date),
      batchSize: 50,
    });
    expect(h.calendar).toHaveBeenCalledWith(h.db, {
      now: expect.any(Date),
    });
    expect(res.body).toEqual({
      expired_holds: 2,
      reminders_sent: 3,
      reminders_skipped: 1,
      reminders_failed: 0,
      reminders_retried: 1,
      reminders_requeued: 0,
      calendar_synced: 4,
      calendar_failed: 1,
      watch_renewed: 2,
      deposits_expired: 1,
    });
  });

  it("falls back to AUTOMATION_CRON_SECRET and prefers the dedicated secret", async () => {
    process.env.AUTOMATION_CRON_SECRET = "fallback-secret";
    expect((await get("fallback-secret")).status).toBe(200);
    process.env.SCHEDULING_CRON_SECRET = "dedicated-secret";
    expect((await get("fallback-secret")).status).toBe(401);
    expect((await get("dedicated-secret")).status).toBe(200);
  });

  it("returns 500 without leaking internals when the run throws", async () => {
    process.env.SCHEDULING_CRON_SECRET = "cron-secret-123";
    h.expire.mockRejectedValueOnce(new Error("boom secret like 3001234567"));
    const res = await get("cron-secret-123");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "internal error" });
  });
});
