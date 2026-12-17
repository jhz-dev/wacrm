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
  staff: { id: "11111111-1111-4111-8111-111111111111" } as Record<string, unknown> | null,
  timeOff: [] as Record<string, unknown>[],
  listCalls: [] as Record<string, unknown>[],
  createCalls: [] as Record<string, unknown>[],
  createResult: {
    ok: true,
    timeOff: { id: "t-1", kind: "block" },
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

vi.mock("@/lib/scheduling/staff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/staff")>();
  return {
    ...actual,
    getSchedulingStaff: vi.fn(async () => h.staff),
    listTimeOff: vi.fn(async (_db: unknown, accountId: string, options: Record<string, unknown>) => {
      h.listCalls.push({ accountId, options });
      return h.timeOff;
    }),
    createTimeOff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.createCalls.push(args);
      return h.createResult;
    }),
  };
});

import { GET, POST } from "./route";

const STAFF_ID = "11111111-1111-4111-8111-111111111111";

function get(url = "http://t/api/scheduling/time-off") {
  return GET(new Request(url)) as unknown as Promise<RouteResponseLike>;
}
function post(body: unknown) {
  return POST(
    new Request("http://t/api/scheduling/time-off", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.staff = { id: STAFF_ID, account_id: "acc-1", name: "Ana" };
  h.timeOff = [];
  h.listCalls = [];
  h.createCalls = [];
  h.createResult = { ok: true, timeOff: { id: "t-1", kind: "block" } };
});

describe("GET /api/scheduling/time-off", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("lists time-off with filters under the session account", async () => {
    const res = await get(
      `http://t/api/scheduling/time-off?staff_id=${STAFF_ID}&from=2026-12-15T00:00:00Z&to=2026-12-20T00:00:00Z`,
    );
    expect(res.status).toBe(200);
    expect(res.body.timeOff).toEqual([]);
    expect(h.listCalls).toEqual([
      {
        accountId: "acc-1",
        options: {
          staffId: STAFF_ID,
          from: "2026-12-15T00:00:00Z",
          to: "2026-12-20T00:00:00Z",
        },
      },
    ]);
  });

  it("rejects malformed filters with 400", async () => {
    expect((await get("http://t/api/scheduling/time-off?staff_id=nope")).status).toBe(400);
    expect((await get("http://t/api/scheduling/time-off?from=bad")).status).toBe(400);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("POST /api/scheduling/time-off", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(
      h,
      () =>
        post({
          staff_id: STAFF_ID,
          starts_at: "2026-12-15T10:00:00Z",
          ends_at: "2026-12-15T11:00:00Z",
        }),
      "admin",
    );
  });

  it("creates a block for a staff member of the session account", async () => {
    const res = await post({
      staffId: STAFF_ID,
      kind: "extra",
      startsAt: "2026-12-15T10:00:00Z",
      endsAt: "2026-12-15T11:00:00Z",
      reason: "Horario especial",
    });
    expect(res.status).toBe(201);
    expect(h.createCalls[0]).toMatchObject({
      accountId: "acc-1",
      input: {
        staff_id: STAFF_ID,
        kind: "extra",
        starts_at: "2026-12-15T10:00:00Z",
        ends_at: "2026-12-15T11:00:00Z",
        reason: "Horario especial",
      },
    });
  });

  it("returns 404 for staff of another account and 400 for invalid body", async () => {
    h.staff = null;
    const res = await post({
      staff_id: STAFF_ID,
      starts_at: "2026-12-15T10:00:00Z",
      ends_at: "2026-12-15T11:00:00Z",
    });
    expect(res.status).toBe(404);
    expect(h.createCalls).toEqual([]);
    expect((await post({ staff_id: "bad" })).status).toBe(400);
    expect(
      (await post({
        staff_id: STAFF_ID,
        starts_at: "2026-12-15",
        ends_at: "2026-12-15T11:00:00Z",
      })).status,
    ).toBe(400);
  });

  it("maps domain validation errors to 400", async () => {
    h.createResult = { ok: false, code: "validation", errors: ["x"] };
    const res = await post({
      staff_id: STAFF_ID,
      starts_at: "2026-12-15T10:00:00Z",
      ends_at: "2026-12-15T11:00:00Z",
    });
    expect(res.status).toBe(400);
  });
});
