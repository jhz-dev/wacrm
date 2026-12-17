import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  expectSchedulingRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  calls: [] as Record<string, unknown>[],
  result: {
    ok: true,
    timezone: "America/Bogota",
    slots: [],
    truncated: false,
    total: 0,
  } as unknown,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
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
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async () => h.moduleAllowed),
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/scheduling/booking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/booking")>();
  return {
    ...actual,
    getAvailability: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.calls.push(args);
      return h.result;
    }),
  };
});

import { GET } from "./route";

const SERVICE_ID = "55555555-5555-4555-8555-555555555555";
const STAFF_ID = "11111111-1111-4111-8111-111111111111";

function get(query: string) {
  return GET(new Request(`http://t/api/scheduling/availability${query}`)) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("viewer");
  h.moduleAllowed = true;
  h.calls = [];
  h.result = {
    ok: true,
    timezone: "America/Bogota",
    slots: [],
    truncated: false,
    total: 0,
  };
});

describe("GET /api/scheduling/availability", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () => get(`?service_id=${SERVICE_ID}&date=2026-12-20`),
      "viewer",
    );
  });

  it("queries availability for the session account with 7-day/200-slot limits", async () => {
    h.result = {
      ok: true,
      timezone: "America/Bogota",
      slots: [{ starts_at: "2026-12-20T15:00:00.000Z", staff_id: STAFF_ID }],
      truncated: false,
      total: 1,
    };
    const res = await get(
      `?service_id=${SERVICE_ID}&date=2026-12-20&to_date=2026-12-22&staff_id=${STAFF_ID}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ timezone: "America/Bogota", total: 1 });
    expect(h.calls).toEqual([
      {
        accountId: "acc-1",
        serviceId: SERVICE_ID,
        date: "2026-12-20",
        toDate: "2026-12-22",
        staffId: STAFF_ID,
        maxSlots: 200,
      },
    ]);
  });

  it("maps availability errors to HTTP statuses + localized codes", async () => {
    h.result = { ok: false, error_code: "service_not_found", error: "x" };
    const notFound = await get(`?service_id=${SERVICE_ID}`);
    expect(notFound.status).toBe(404);
    expect(notFound.body.code).toBe("service_not_found");

    h.result = { ok: false, error_code: "calendar_unavailable", error: "x" };
    expect((await get(`?service_id=${SERVICE_ID}`)).status).toBe(503);

    h.result = { ok: false, error_code: "range_too_long", error: "x" };
    expect((await get(`?service_id=${SERVICE_ID}`)).status).toBe(400);
  });

  it("rejects malformed query params with 400", async () => {
    expect((await get("")).status).toBe(400);
    expect((await get(`?service_id=bad`)).status).toBe(400);
    expect((await get(`?service_id=${SERVICE_ID}&date=2026-13-40`)).status).toBe(400);
    expect((await get(`?service_id=${SERVICE_ID}&staff_id=bad`)).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get(`?service_id=${SERVICE_ID}`));
  });
});
