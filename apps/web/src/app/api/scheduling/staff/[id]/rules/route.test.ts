import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  expectSchedulingGateDenials,
  expectSchedulingRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/scheduling/route-test-helpers";
import type { SchedulingAvailabilityRule } from "@/lib/scheduling/types";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  staff: { id: "11111111-1111-4111-8111-111111111111" } as Record<string, unknown> | null,
  listResponses: [[]] as SchedulingAvailabilityRule[][],
  deleted: [] as string[],
  created: [] as Record<string, unknown>[],
  deleteResult: { ok: true } as unknown,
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
    listAvailabilityRules: vi.fn(async () => {
      if (h.listResponses.length > 1) {
        return h.listResponses.shift() as SchedulingAvailabilityRule[];
      }
      return h.listResponses[0] ?? [];
    }),
    deleteAvailabilityRule: vi.fn(async (_db: unknown, args: { id: string }) => {
      h.deleted.push(args.id);
      return h.deleteResult;
    }),
    createAvailabilityRule: vi.fn(async (_db: unknown, args: { input: Record<string, unknown> }) => {
      h.created.push(args.input);
      return {
        ok: true,
        rule: { id: `new-${h.created.length}`, ...args.input },
      };
    }),
  };
});

import { GET, PUT } from "./route";

const STAFF_ID = "11111111-1111-4111-8111-111111111111";
const params = (id = STAFF_ID) => ({ params: Promise.resolve({ id }) });
const existingRule = {
  id: "rule-old",
  account_id: "acc-1",
  staff_id: STAFF_ID,
  weekday: 1,
  start_local: "09:00",
  end_local: "12:00",
  valid_from: null,
  valid_to: null,
};

function get(id = STAFF_ID) {
  return GET(new Request("http://t/api/scheduling/staff/x/rules"), params(id)) as unknown as Promise<RouteResponseLike>;
}
function put(body: unknown, id = STAFF_ID) {
  return PUT(
    new Request("http://t/api/scheduling/staff/x/rules", {
      method: "PUT",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(id),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.staff = { id: STAFF_ID, account_id: "acc-1", name: "Ana" };
  h.listResponses = [[]];
  h.deleted = [];
  h.created = [];
  h.deleteResult = { ok: true };
});

describe("GET /api/scheduling/staff/[id]/rules", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("lists rules for the staff member or 404 cross-tenant", async () => {
    h.listResponses = [[existingRule]];
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.rules).toEqual([existingRule]);
    h.staff = null;
    expect((await get()).status).toBe(404);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("PUT /api/scheduling/staff/[id]/rules", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => put({ rules: [] }), "admin");
  });

  it("replaces weekly rules for the session account", async () => {
    h.listResponses = [
      [existingRule],
      [
        { ...existingRule, id: "new-1", weekday: 2 },
        { ...existingRule, id: "new-2", weekday: 3 },
      ],
    ];
    const res = await put({
      rules: [
        { weekday: 2, start_local: "09:00", end_local: "12:00" },
        { weekday: 3, startLocal: "14:00", endLocal: "18:00" },
      ],
    });
    expect(res.status).toBe(200);
    expect(h.deleted).toEqual(["rule-old"]);
    expect(h.created).toEqual([
      {
        staff_id: STAFF_ID,
        weekday: 2,
        start_local: "09:00",
        end_local: "12:00",
        valid_from: null,
        valid_to: null,
      },
      {
        staff_id: STAFF_ID,
        weekday: 3,
        start_local: "14:00",
        end_local: "18:00",
        valid_from: null,
        valid_to: null,
      },
    ]);
    expect((res.body.rules as unknown[]).length).toBe(2);
  });

  it("validates all rules before deleting existing ones", async () => {
    expect((await put({ rules: "nope" })).status).toBe(400);
    expect(
      (await put({ rules: [{ weekday: 9, start_local: "09:00", end_local: "10:00" }] }))
        .status,
    ).toBe(400);
    expect(
      (await put({ rules: [{ weekday: 1, start_local: "12:00", end_local: "12:00" }] }))
        .status,
    ).toBe(400);
    expect(h.deleted).toEqual([]);
    expect(h.created).toEqual([]);
  });

  it("returns 404 when the staff member belongs to another account", async () => {
    h.staff = null;
    const res = await put({
      rules: [{ weekday: 1, start_local: "09:00", end_local: "10:00" }],
    });
    expect(res.status).toBe(404);
    expect(h.created).toEqual([]);
  });
});
