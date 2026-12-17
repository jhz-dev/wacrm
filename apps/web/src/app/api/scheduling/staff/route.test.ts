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
  staff: [] as Record<string, unknown>[],
  listCalls: [] as unknown[],
  createCalls: [] as Record<string, unknown>[],
  createResult: {
    ok: true,
    staff: { id: "s-1", name: "Ana" },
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

vi.mock("@/lib/scheduling/staff", () => ({
  listSchedulingStaff: vi.fn(async (_db: unknown, accountId: string, opts: unknown) => {
    h.listCalls.push({ accountId, opts });
    return h.staff;
  }),
  createSchedulingStaff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.createCalls.push(args);
    return h.createResult;
  }),
}));

import { GET, POST } from "./route";

function get(url = "http://t/api/scheduling/staff") {
  return GET(new Request(url)) as unknown as Promise<RouteResponseLike>;
}
function post(body: unknown) {
  return POST(
    new Request("http://t/api/scheduling/staff", {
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
  h.staff = [];
  h.listCalls = [];
  h.createCalls = [];
  h.createResult = { ok: true, staff: { id: "s-1", name: "Ana" } };
});

describe("GET /api/scheduling/staff", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("lists staff under the session account", async () => {
    h.staff = [{ id: "s-1", account_id: "acc-1", name: "Ana" }];
    const res = await get("http://t/api/scheduling/staff?active=true");
    expect(res.status).toBe(200);
    expect(res.body.staff).toEqual(h.staff);
    expect(h.listCalls).toEqual([{ accountId: "acc-1", opts: { activeOnly: true } }]);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("POST /api/scheduling/staff", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => post({ name: "Ana" }), "admin");
  });

  it("creates staff under the session account", async () => {
    const res = await post({ name: "Ana", timezone: "America/Bogota", sortOrder: 2 });
    expect(res.status).toBe(201);
    expect(h.createCalls[0]).toMatchObject({
      accountId: "acc-1",
      input: { name: "Ana", timezone: "America/Bogota", sort_order: 2 },
    });
  });

  it("rejects malformed body and domain validation errors with 400", async () => {
    expect((await post("bad")).status).toBe(400);
    expect((await post({ name: 12 })).status).toBe(400);
    expect(h.createCalls).toEqual([]);
    h.createResult = { ok: false, code: "validation", errors: ["x"] };
    expect((await post({ name: "Ana" })).status).toBe(400);
  });

  it("maps same-account trigger errors to 400 and other db errors to 500", async () => {
    h.createResult = { ok: false, code: "db", errors: ["El usuario vinculado debe pertenecer a la misma cuenta."] };
    expect((await post({ name: "Ana" })).status).toBe(400);
    h.createResult = { ok: false, code: "db", errors: ["No se pudo guardar el profesional."] };
    expect((await post({ name: "Ana" })).status).toBe(500);
  });
});
