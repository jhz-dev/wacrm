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
    cancelInvoiceDraft: vi.fn(
      async (_db: unknown, accountId: string, actorId: string, id: string) => {
        h.calls.push({ accountId, actorId, id });
        if (h.error) throw h.error;
        return { id, status: "cancelled" };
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
    new Request(`http://t/api/dian/invoices/${id}/cancel`, { method: "POST" }),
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
  h.error = null;
});

describe("POST /api/dian/invoices/[id]/cancel", () => {
  it("requires agent + module + flag", async () => {
    await expectDianGateDenials(h, () => post(), "agent");
  });

  it("cancels a draft account-scoped", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.invoice).toMatchObject({ status: "cancelled" });
    expect(h.calls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
      id: TEST_INVOICE_ID,
    });
  });

  it("maps non-draft to 409 and missing to 404", async () => {
    h.error = new DianError("invoice_not_draft", "only drafts");
    expect((await post()).status).toBe(409);
    h.error = new DianError("invoice_not_found", "missing");
    expect((await post()).status).toBe(404);
  });
});
