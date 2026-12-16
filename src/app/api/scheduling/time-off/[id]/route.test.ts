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
  deleteCalls: [] as Record<string, unknown>[],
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
    deleteTimeOff: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.deleteCalls.push(args);
      return h.deleteResult;
    }),
  };
});

import { DELETE } from "./route";

const ID = "44444444-4444-4444-8444-444444444444";
const params = (id = ID) => ({ params: Promise.resolve({ id }) });

function del(id = ID) {
  return DELETE(
    new Request("http://t/api/scheduling/time-off/x", { method: "DELETE" }),
    params(id),
  ) as unknown as Promise<RouteResponseLike>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  h.deleteCalls = [];
  h.deleteResult = { ok: true };
});

describe("DELETE /api/scheduling/time-off/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectSchedulingGateDenials(h, () => del(), "admin");
  });

  it("deletes under the session account", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(h.deleteCalls).toEqual([{ accountId: "acc-1", id: ID }]);
  });

  it("maps not_found to 404 and malformed id to 400", async () => {
    h.deleteResult = { ok: false, code: "not_found", errors: ["no"] };
    expect((await del()).status).toBe(404);
    expect((await del("bad-id")).status).toBe(400);
  });

  it("rate limits per user", async () => {
    await expectSchedulingRateLimited(() => del());
  });
});
