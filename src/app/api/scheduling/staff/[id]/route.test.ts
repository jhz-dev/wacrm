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
  staff: null as Record<string, unknown> | null,
  getCalls: [] as unknown[],
  updateCalls: [] as Record<string, unknown>[],
  deleteCalls: [] as Record<string, unknown>[],
  updateResult: { ok: true, staff: { id: "s-1" } } as unknown,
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

vi.mock("@/lib/scheduling/staff", () => ({
  getSchedulingStaff: vi.fn(async (_db: unknown, accountId: string, id: string) => {
    h.getCalls.push({ accountId, id });
    return h.staff;
  }),
  updateSchedulingStaff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.updateCalls.push(args);
    return h.updateResult;
  }),
  deleteSchedulingStaff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.deleteCalls.push(args);
    return h.deleteResult;
  }),
}));

import { DELETE, GET, PATCH } from "./route";

const ID = "11111111-1111-4111-8111-111111111111";
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function get(id = ID) {
  return GET(new Request("http://t/api/scheduling/staff/x"), params(id)) as unknown as Promise<RouteResponseLike>;
}
function patch(body: unknown, id = ID) {
  return PATCH(
    new Request("http://t/api/scheduling/staff/x", {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(id),
  ) as unknown as Promise<RouteResponseLike>;
}
function del(id = ID) {
  return DELETE(new Request("http://t/api/scheduling/staff/x", { method: "DELETE" }), params(id)) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.staff = { id: ID, account_id: "acc-1", name: "Ana" };
  h.getCalls = [];
  h.updateCalls = [];
  h.deleteCalls = [];
  h.updateResult = { ok: true, staff: { id: ID, name: "Ana" } };
  h.deleteResult = { ok: true };
});

describe("GET /api/scheduling/staff/[id]", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("returns staff under session account and 404 cross-tenant", async () => {
    expect((await get()).status).toBe(200);
    expect(h.getCalls).toEqual([{ accountId: "acc-1", id: ID }]);
    h.staff = null;
    expect((await get()).status).toBe(404);
    expect((await get("bad-id")).status).toBe(400);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("PATCH /api/scheduling/staff/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => patch({ name: "Ana" }), "admin");
  });

  it("updates with mapped aliases and maps errors", async () => {
    const res = await patch({ title: "Dra.", active: false, userId: null });
    expect(res.status).toBe(200);
    expect(h.updateCalls).toEqual([
      { accountId: "acc-1", id: ID, patch: { title: "Dra.", active: false, user_id: null } },
    ]);
    h.updateResult = { ok: false, code: "not_found", errors: ["no"] };
    expect((await patch({ name: "X" })).status).toBe(404);
    h.updateResult = { ok: false, code: "validation", errors: ["no"] };
    expect((await patch({ name: "X" })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
  });
});

describe("DELETE /api/scheduling/staff/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => del(), "admin");
  });

  it("deletes and maps not_found/FK conflict", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(h.deleteCalls).toEqual([{ accountId: "acc-1", id: ID }]);
    h.deleteResult = { ok: false, code: "not_found", errors: ["no"] };
    expect((await del()).status).toBe(404);
    h.deleteResult = {
      ok: false,
      code: "db",
      errors: ["No se puede eliminar un profesional con citas asociadas."],
    };
    expect((await del()).status).toBe(409);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => del());
  });
});
