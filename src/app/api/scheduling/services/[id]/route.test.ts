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
  service: null as Record<string, unknown> | null,
  staffIds: [] as string[],
  staff: [{ id: "11111111-1111-4111-8111-111111111111" }] as { id: string }[],
  getCalls: [] as unknown[],
  updateCalls: [] as Record<string, unknown>[],
  deleteCalls: [] as Record<string, unknown>[],
  assignCalls: [] as Record<string, unknown>[],
  updateResult: { ok: true, service: { id: "s-1" } } as unknown,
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

vi.mock("@/lib/scheduling/services", () => ({
  getSchedulingService: vi.fn(async (_db: unknown, accountId: string, id: string) => {
    h.getCalls.push({ accountId, id });
    return h.service;
  }),
  listServiceStaffIds: vi.fn(async () => h.staffIds),
  updateSchedulingService: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.updateCalls.push(args);
    return h.updateResult;
  }),
  deleteSchedulingService: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.deleteCalls.push(args);
    return h.deleteResult;
  }),
  setServiceStaff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.assignCalls.push(args);
    return { ok: true };
  }),
}));

vi.mock("@/lib/scheduling/staff", () => ({
  listSchedulingStaff: vi.fn(async () => h.staff),
}));

import { DELETE, GET, PATCH } from "./route";

const ID = "22222222-2222-4222-8222-222222222222";
const STAFF_ID = "11111111-1111-4111-8111-111111111111";
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function get(id = ID) {
  return GET(new Request("http://t/api/scheduling/services/x"), params(id)) as unknown as Promise<RouteResponseLike>;
}
function patch(body: unknown, id = ID) {
  return PATCH(
    new Request("http://t/api/scheduling/services/x", {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(id),
  ) as unknown as Promise<RouteResponseLike>;
}
function del(id = ID) {
  return DELETE(new Request("http://t/api/scheduling/services/x", { method: "DELETE" }), params(id)) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.service = { id: ID, account_id: "acc-1", name: "Corte" };
  h.staffIds = [STAFF_ID];
  h.getCalls = [];
  h.updateCalls = [];
  h.deleteCalls = [];
  h.assignCalls = [];
  h.updateResult = { ok: true, service: { id: ID, name: "Corte" } };
  h.deleteResult = { ok: true };
});

describe("GET /api/scheduling/services/[id]", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => get(), "viewer");
  });

  it("returns the service and assigned staff ids", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ service: { id: ID }, staff_ids: [STAFF_ID] });
    expect(h.getCalls).toEqual([{ accountId: "acc-1", id: ID }]);
  });

  it("returns 404 cross-tenant and 400 for malformed id", async () => {
    h.service = null;
    expect((await get()).status).toBe(404);
    expect((await get("not-a-uuid")).status).toBe(400);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => get());
  });
});

describe("PATCH /api/scheduling/services/[id] — deposit fields", () => {
  it("parses deposit patch fields", async () => {
    const res = await patch({
      deposit_required: true,
      deposit_type: "fixed",
      deposit_value: 2000000,
    });
    expect(res.status).toBe(200);
    expect(h.updateCalls[0]).toMatchObject({
      patch: {
        deposit_required: true,
        deposit_type: "fixed",
        deposit_value: 2000000,
      },
    });
    expect(
      (await patch({ deposit_value: "mucho" })).status,
    ).toBe(400);
  });
});

describe("PATCH /api/scheduling/services/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => patch({ name: "X" }), "admin");
  });

  it("updates via session account and replaces staff assignments", async () => {
    const res = await patch({ name: "Nuevo", staffIds: [STAFF_ID] });
    expect(res.status).toBe(200);
    expect(h.updateCalls).toEqual([
      { accountId: "acc-1", id: ID, patch: { name: "Nuevo" } },
    ]);
    expect(h.assignCalls).toEqual([
      { accountId: "acc-1", serviceId: ID, staffIds: [STAFF_ID] },
    ]);
    expect(res.body.staff_ids).toEqual([STAFF_ID]);
  });

  it("rejects empty or invalid payloads with 400", async () => {
    expect((await patch({})).status).toBe(400);
    expect((await patch({ duration_min: "30" })).status).toBe(400);
    expect((await patch({ name: "X" }, "bad-id")).status).toBe(400);
    expect(h.updateCalls).toEqual([]);
  });

  it("maps not_found to 404 and validation to 400", async () => {
    h.updateResult = { ok: false, code: "not_found", errors: ["no"] };
    expect((await patch({ name: "X" })).status).toBe(404);
    h.updateResult = { ok: false, code: "validation", errors: ["no"] };
    expect((await patch({ name: "X" })).status).toBe(400);
  });

  it("returns 404 for foreign staff ids without updating", async () => {
    const res = await patch({
      name: "X",
      staff_ids: ["33333333-3333-4333-8333-333333333333"],
    });
    expect(res.status).toBe(404);
    expect(h.updateCalls).toEqual([]);
  });
});

describe("DELETE /api/scheduling/services/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => del(), "admin");
  });

  it("deletes under the session account", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(h.deleteCalls).toEqual([{ accountId: "acc-1", id: ID }]);
  });

  it("maps not_found to 404 and FK conflicts to 409", async () => {
    h.deleteResult = { ok: false, code: "not_found", errors: ["no"] };
    expect((await del()).status).toBe(404);
    h.deleteResult = {
      ok: false,
      code: "db",
      errors: ["No se puede eliminar un servicio con citas asociadas."],
    };
    expect((await del()).status).toBe(409);
    expect((await del("bad-id")).status).toBe(400);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => del());
  });
});
