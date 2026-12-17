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
    document: { id: "11111111-1111-4111-8111-111111111111", status: "approved" },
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
  approveDocument: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
    h.calls.push(args);
    return h.result;
  }),
}));

import { POST } from "./route";

type Res = RouteResponseLike;

const DOC_ID = "11111111-1111-4111-8111-111111111111";

function post(body?: unknown, id = DOC_ID) {
  const init: RequestInit = { method: "POST" };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return POST(
    new Request(`http://t/api/parser/documents/${id}/approve`, init),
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
    document: { id: DOC_ID, status: "approved" },
  };
});

describe("POST /api/parser/documents/[id]/approve", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(h, () => post(), "agent");
  });

  it("approves with optional review_note for the session account", async () => {
    const res = await post({ review_note: "Aprobado" });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: "approved" });
    expect(h.calls).toEqual([
      {
        accountId: "acc-1",
        id: DOC_ID,
        userId: "user-1",
        note: "Aprobado",
      },
    ]);

    __resetRateLimitForTests();
    const empty = await post();
    expect(empty.status).toBe(200);
    expect(h.calls[1]).toMatchObject({ note: undefined });
  });

  it("rejects invalid bodies/notes and invalid ids", async () => {
    expect((await post("not-json")).status).toBe(400);
    expect((await post({ review_note: 123 })).status).toBe(400);
    expect((await post({ review_note: "x".repeat(1001) })).status).toBe(400);
    expect((await post(undefined, "not-a-uuid")).status).toBe(404);
    expect(h.calls).toEqual([]);
  });

  it("maps invalid status to 409 and cross-tenant/not found to 404", async () => {
    h.result = { ok: false, code: "invalid_status" };
    const conflict = await post();
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("invalid_status");

    __resetRateLimitForTests();
    h.result = { ok: false, code: "not_found" };
    const missing = await post(undefined, "99999999-9999-4999-8999-999999999999");
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("not_found");
  });
});
