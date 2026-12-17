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
    appointmentId: "a-1",
    startsAt: "2026-12-21T15:00:00.000Z",
    endsAt: "2026-12-21T15:30:00.000Z",
    staffId: "11111111-1111-4111-8111-111111111111",
    timezone: "America/Bogota",
    rescheduleCount: 1,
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
    rescheduleAppointment: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.calls.push(args);
      return h.result;
    }),
  };
});

import { POST } from "./route";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STAFF_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function post(body: unknown, id = ID) {
  return POST(
    new Request("http://t/api/scheduling/appointments/x/reschedule", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(id),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent");
  h.moduleAllowed = true;
  h.calls = [];
  h.result = {
    ok: true,
    appointmentId: ID,
    startsAt: "2026-12-21T15:00:00.000Z",
    endsAt: "2026-12-21T15:30:00.000Z",
    staffId: STAFF_ID,
    timezone: "America/Bogota",
    rescheduleCount: 1,
  };
});

describe("POST /api/scheduling/appointments/[id]/reschedule", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () => post({ starts_at: "2026-12-21T15:00:00Z" }),
      "agent",
    );
  });

  it("reschedules as human actor with session account and idempotency key", async () => {
    const res = await post({
      startsAt: "2026-12-21T15:00:00Z",
      staffId: STAFF_ID,
      requestId: REQUEST_ID,
    });
    expect(res.status).toBe(200);
    expect(h.calls[0]).toEqual({
      accountId: "acc-1",
      appointmentId: ID,
      newStaffId: STAFF_ID,
      startsAt: "2026-12-21T15:00:00Z",
      actorType: "human",
      actorId: "user-1",
      idempotencyKey: REQUEST_ID,
    });
    expect(res.body.appointment).toMatchObject({ id: ID, reschedule_count: 1 });
  });

  it("maps slot_taken/policy_window to 409 and not_found to 404", async () => {
    h.result = { ok: false, errorCode: "slot_taken", error: "x" };
    expect((await post({ starts_at: "2026-12-21T15:00:00Z" })).status).toBe(409);
    h.result = { ok: false, errorCode: "policy_window", error: "x" };
    expect((await post({ starts_at: "2026-12-21T15:00:00Z" })).status).toBe(409);
    h.result = { ok: false, errorCode: "not_found", error: "x" };
    expect((await post({ starts_at: "2026-12-21T15:00:00Z" })).status).toBe(404);
  });

  it("rejects invalid ids/bodies with 400 and never calls the RPC", async () => {
    expect((await post({ starts_at: "2026-12-21T15:00:00Z" }, "bad")).status).toBe(400);
    expect((await post({ starts_at: "2026-12-21" })).status).toBe(400);
    expect((await post({ starts_at: "2026-12-21T15:00:00Z", staff_id: "bad" })).status).toBe(400);
    expect((await post({ starts_at: "2026-12-21T15:00:00Z", request_id: "bad" })).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() =>
      post({ starts_at: "2026-12-21T15:00:00Z" }),
    );
  });
});
