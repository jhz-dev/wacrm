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
    status: "cancelled",
    alreadyCancelled: false,
    cancelledAt: "2026-12-15T20:00:00.000Z",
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
    cancelAppointment: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.calls.push(args);
      return h.result;
    }),
  };
});

import { POST } from "./route";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function post(body: unknown, id = ID) {
  return POST(
    new Request("http://t/api/scheduling/appointments/x/cancel", {
      method: "POST",
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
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
    status: "cancelled",
    alreadyCancelled: false,
    cancelledAt: "2026-12-15T20:00:00.000Z",
  };
});

describe("POST /api/scheduling/appointments/[id]/cancel", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => post({}), "agent");
  });

  it("cancels as human actor with reason and idempotency key", async () => {
    const res = await post({ reason: "  Cliente desistió  ", requestId: REQUEST_ID });
    expect(res.status).toBe(200);
    expect(h.calls[0]).toEqual({
      accountId: "acc-1",
      appointmentId: ID,
      actorType: "human",
      actorId: "user-1",
      reason: "Cliente desistió",
      idempotencyKey: REQUEST_ID,
    });
    expect(res.body.appointment).toMatchObject({
      id: ID,
      status: "cancelled",
      already_cancelled: false,
    });
  });

  it("accepts an empty body and reports idempotent replays", async () => {
    h.result = {
      ok: true,
      appointmentId: ID,
      status: "cancelled",
      alreadyCancelled: true,
      cancelledAt: "2026-12-15T20:00:00.000Z",
    };
    const res = await post(undefined);
    expect(res.status).toBe(200);
    expect(h.calls[0]).toMatchObject({ reason: null, idempotencyKey: null });
    expect(res.body.appointment).toMatchObject({ already_cancelled: true });
  });

  it("maps conflicts to 409 and not_found to 404", async () => {
    h.result = { ok: false, errorCode: "policy_window", error: "x" };
    expect((await post({})).status).toBe(409);
    h.result = { ok: false, errorCode: "invalid_status", error: "x" };
    expect((await post({})).status).toBe(409);
    h.result = { ok: false, errorCode: "not_found", error: "x" };
    expect((await post({})).status).toBe(404);
  });

  it("rejects invalid id/reason/key with 400", async () => {
    expect((await post({}, "bad")).status).toBe(400);
    expect((await post({ reason: "x".repeat(201) })).status).toBe(400);
    expect((await post({ request_id: "bad" })).status).toBe(400);
    expect((await post("bad-json")).status).toBe(400);
    expect(h.calls).toEqual([]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => post({}));
  });
});
