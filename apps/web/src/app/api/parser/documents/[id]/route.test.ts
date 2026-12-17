import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectParserGateDenials,
  expectParserRateLimited,
  makeCtx,
  type RouteResponseLike,
} from "@/lib/parser/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  db: { tag: "admin-db" },
  getCalls: [] as Record<string, unknown>[],
  getResult: {
    ok: true,
    document: {
      id: "11111111-1111-4111-8111-111111111111",
      status: "needs_review",
      extracted: { document_type: "invoice" },
      validation: { ok: false, checks: [], issues: [], summary: {} },
    },
    lines: [{ id: "line-1", line_number: 1 }],
  } as unknown,
  updateCalls: [] as Record<string, unknown>[],
  updateResult: {
    ok: true,
    document: { id: "11111111-1111-4111-8111-111111111111", status: "needs_review" },
  } as unknown,
  deleteCalls: [] as Record<string, unknown>[],
  deleteResult: { ok: true } as unknown,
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

vi.mock("@/lib/parser/documents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/parser/documents")>();
  return {
    ...actual,
    getDocument: vi.fn(async (_db: unknown, accountId: string, id: string) => {
      h.getCalls.push({ accountId, id });
      return h.getResult;
    }),
    updateDocumentExtracted: vi.fn(
      async (_db: unknown, args: Record<string, unknown>) => {
        h.updateCalls.push(args);
        return h.updateResult;
      },
    ),
    deleteDocument: vi.fn(async (_db: unknown, args: Record<string, unknown>) => {
      h.deleteCalls.push(args);
      return h.deleteResult;
    }),
  };
});

import { DELETE, GET, PATCH } from "./route";

type Res = RouteResponseLike;

const DOC_ID = "11111111-1111-4111-8111-111111111111";

function params(id = DOC_ID) {
  return { params: Promise.resolve({ id }) };
}

function get(id?: string) {
  return GET(new Request(`http://t/api/parser/documents/${id ?? DOC_ID}`), params(id)) as unknown as Promise<Res>;
}

function patch(body: unknown, id?: string) {
  return PATCH(
    new Request(`http://t/api/parser/documents/${id ?? DOC_ID}`, {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    params(id),
  ) as unknown as Promise<Res>;
}

function del(id?: string) {
  return DELETE(
    new Request(`http://t/api/parser/documents/${id ?? DOC_ID}`, {
      method: "DELETE",
    }),
    params(id),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("admin");
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.getCalls = [];
  h.getResult = {
    ok: true,
    document: {
      id: DOC_ID,
      status: "needs_review",
      extracted: { document_type: "invoice" },
      validation: { ok: false, checks: [], issues: [], summary: {} },
    },
    lines: [{ id: "line-1", line_number: 1 }],
  };
  h.updateCalls = [];
  h.updateResult = {
    ok: true,
    document: { id: DOC_ID, status: "needs_review" },
  };
  h.deleteCalls = [];
  h.deleteResult = { ok: true };
});

describe("GET /api/parser/documents/[id]", () => {
  it("fails closed without session, module or kill switch", async () => {
    await expectParserGateDenials(h, () => get(), "viewer");
  });

  it("returns detail with lines/file_url and 404 generic for invalid or foreign ids", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      lines: [{ id: "line-1", line_number: 1 }],
      file_url: `/api/parser/documents/${DOC_ID}/file`,
    });
    expect(h.getCalls).toEqual([{ accountId: "acc-1", id: DOC_ID }]);

    expect((await get("not-a-uuid")).status).toBe(404);
    expect(h.getCalls).toHaveLength(1);

    h.getResult = { ok: false, code: "not_found" };
    const foreign = await get("99999999-9999-4999-8999-999999999999");
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe("not_found");
  });

  it("rate limits per user", async () => {
    await expectParserRateLimited(() => get(), "action");
  });
});

describe("PATCH /api/parser/documents/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(
      h,
      () => patch({ review_note: "ok" }),
      "agent",
    );
  });

  it("edits extracted/lines for the session account", async () => {
    h.ctx = makeCtx("agent");
    const res = await patch({
      extracted: { document_type: "invoice", number: "1001" },
      review_note: "Revisado",
    });
    expect(res.status).toBe(200);
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]).toMatchObject({
      accountId: "acc-1",
      id: DOC_ID,
      patch: {
        extracted: { document_type: "invoice", number: "1001" },
        review_note: "Revisado",
      },
    });
  });

  it("rejects malformed bodies and state/ownership fields with 400", async () => {
    for (const body of [
      "not-json",
      {},
      { status: "approved" },
      { account_id: "other" },
      { review_note: "x".repeat(1001) },
    ]) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(h.updateCalls).toEqual([]);
  });

  it("maps invalid status / duplicate CUFE / not found from the domain", async () => {
    const cases: Array<[string, number]> = [
      ["invalid_status", 409],
      ["duplicate_cufe", 409],
      ["not_found", 404],
      ["save_failed", 500],
    ];
    for (const [code, status] of cases) {
      __resetRateLimitForTests();
      h.updateResult = { ok: false, code };
      const res = await patch({ review_note: "x" });
      expect(res.status, code).toBe(status);
      expect(res.body.code, code).toBe(code);
    }
  });
});

describe("DELETE /api/parser/documents/[id]", () => {
  it("fails closed without session, role, module or kill switch", async () => {
    await expectParserGateDenials(h, () => del(), "admin");
  });

  it("forbids agent and deletes for admin scoped to the session account", async () => {
    h.ctx = makeCtx("agent");
    expect((await del()).status).toBe(403);
    expect(h.deleteCalls).toEqual([]);

    h.ctx = makeCtx("admin");
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.deleteCalls).toEqual([{ accountId: "acc-1", id: DOC_ID }]);
  });

  it("returns 404 for unknown/foreign/invalid ids", async () => {
    h.deleteResult = { ok: false, code: "not_found" };
    expect((await del()).status).toBe(404);
    expect((await del("bad-id")).status).toBe(404);
  });
});
