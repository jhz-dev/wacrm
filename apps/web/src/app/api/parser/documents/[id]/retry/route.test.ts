import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectParserGateDenials,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/parser/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  calls: [] as Record<string, unknown>[],
  result: {
    ok: true,
    document: { id: "11111111-1111-4111-8111-111111111111", status: "queued" },
  } as unknown,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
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

vi.mock("@/lib/parser/documents", () => ({
  retryDocument: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.calls.push(args);
    return h.result;
  }),
}));

import { POST } from "./route";

type Res = RouteResponseLike;

const DOC_ID = "11111111-1111-4111-8111-111111111111";

function post(id = DOC_ID) {
  return POST(
    new Request(`http://t/api/parser/documents/${id}/retry`, { method: "POST" }),
    { params: Promise.resolve({ id }) },
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent");
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.calls = [];
  h.result = {
    ok: true,
    document: { id: DOC_ID, status: "queued" },
  };
});

describe("POST /api/parser/documents/[id]/retry", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(h, () => post(), "agent");
  });

  it("retries failed docs scoped to the session account", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "queued" });
    expect(h.calls).toEqual([{ accountId: "acc-1", id: DOC_ID }]);
  });

  it("returns 404 for invalid ids and maps domain errors", async () => {
    expect((await post("bad-id")).status).toBe(404);
    expect(h.calls).toEqual([]);

    h.result = { ok: false, code: "invalid_status" };
    const conflict = await post();
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("invalid_status");

    __resetRateLimitForTests();
    h.result = { ok: false, code: "not_found" };
    expect((await post()).status).toBe(404);
  });
});
