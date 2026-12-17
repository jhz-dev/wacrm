import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  makeCtx,
  TEST_ACCOUNT_ID,
  TEST_INVOICE_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";
import { DianError } from "@/lib/dian/types";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  calls: [] as Record<string, unknown>[],
  mode: "issue" as "issue" | "reconcile",
  error: null as Error | null,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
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
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/dian/invoices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/invoices")>();
  return {
    ...actual,
    retryFailedInvoice: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        actorId: string,
        id: string,
        options: Record<string, unknown>,
      ) => {
        h.calls.push({ accountId, actorId, id, options });
        if (h.error) throw h.error;
        return {
          invoice: { id, status: h.mode === "issue" ? "queued" : "failed" },
          mode: h.mode,
          job: { id: "job-1" },
        };
      },
    ),
  };
});

import { POST } from "./route";

type Res = RouteResponseLike;
type Params = { params: Promise<{ id: string }> };

function params(id = TEST_INVOICE_ID): Params {
  return { params: Promise.resolve({ id }) };
}

function post(id = TEST_INVOICE_ID) {
  return POST(
    new Request(`http://t/api/dian/invoices/${id}/retry`, { method: "POST" }),
    params(id),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.calls = [];
  h.mode = "issue";
  h.error = null;
});

describe("POST /api/dian/invoices/[id]/retry", () => {
  it("requires agent + module + flag", async () => {
    await expectDianGateDenials(h, () => post(), "agent");
  });

  it("requeues a retryable failed invoice (agent)", async () => {
    const res = await post();
    expect(res.status).toBe(202);
    expect(h.calls[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
      id: TEST_INVOICE_ID,
      options: { isAdmin: false },
    });
    expect(res.body.mode).toBe("issue");
  });

  it("passes isAdmin for admin/owner to gate submission_uncertain", async () => {
    h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
    h.mode = "reconcile";
    const res = await post();
    expect(res.status).toBe(202);
    expect(h.calls[0].options).toEqual({ isAdmin: true });
    expect(res.body.mode).toBe("reconcile");
  });

  it("maps domain errors (admin_required 403, invalid_status 409, 404)", async () => {
    h.error = new DianError("admin_required", "admin", { httpStatus: 403 });
    expect((await post()).status).toBe(403);
    h.error = new DianError("retry_not_allowed", "no", { httpStatus: 409 });
    expect((await post()).status).toBe(409);
    h.error = new DianError("invoice_not_found", "no");
    expect((await post()).status).toBe(404);
  });

  it("rejects invalid ids with 404", async () => {
    const res = await post("bad-id");
    expect(res.status).toBe(404);
    expect(h.calls).toEqual([]);
  });
});
