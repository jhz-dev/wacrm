import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  expectDianRateLimited,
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
  result: {
    invoice: { id: "inv-1", status: "queued" },
    items: [],
    replayed: false,
  } as unknown,
  error: null as Error | null,
  providerCalls: 0,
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

vi.mock("@/lib/dian/provider", () => ({
  resolveDianProvider: () => {
    h.providerCalls += 1;
    throw new Error("provider must not be called during confirm");
  },
}));

vi.mock("@/lib/dian/invoices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/invoices")>();
  return {
    ...actual,
    confirmInvoiceAndQueue: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        actorId: string,
        id: string,
        options: Record<string, unknown>,
      ) => {
        h.calls.push({ accountId, actorId, id, options });
        if (h.error) throw h.error;
        return h.result;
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

function post(body: unknown, id = TEST_INVOICE_ID) {
  return POST(
    new Request(`http://t/api/dian/invoices/${id}/confirm`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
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
  h.providerCalls = 0;
  h.result = {
    invoice: { id: TEST_INVOICE_ID, status: "queued" },
    items: [],
    replayed: false,
  };
});

describe("POST /api/dian/invoices/[id]/confirm", () => {
  it("requires agent + module + flag", async () => {
    await expectDianGateDenials(h, () => post({ confirmed: true }), "agent");
  });

  it("requires explicit confirmed:true", async () => {
    for (const body of [{}, { confirmed: false }, { confirmed: "true" }, "{bad"]) {
      const res = await post(body);
      expect(res.status).toBe(400);
    }
    expect(h.calls).toEqual([]);
  });

  it("confirms atomically and returns 202 queued without calling the provider", async () => {
    const res = await post({
      confirmed: true,
      idempotencyKey: "confirm-key-1",
    });
    expect(res.status).toBe(202);
    expect(h.providerCalls).toBe(0);
    expect(h.calls).toEqual([
      {
        accountId: TEST_ACCOUNT_ID,
        actorId: "user-1",
        id: TEST_INVOICE_ID,
        options: { idempotencyKey: "confirm-key-1" },
      },
    ]);
    expect(res.body.invoice).toMatchObject({ status: "queued" });
  });

  it("returns 200 for idempotent replay over queued/submitted/accepted", async () => {
    h.result = {
      invoice: { id: TEST_INVOICE_ID, status: "accepted" },
      items: [],
      replayed: true,
    };
    const res = await post({ confirmed: true });
    expect(res.status).toBe(200);
    expect(res.body.replayed).toBe(true);
  });

  it("maps domain validation failures to 409 with stable code and no provider call", async () => {
    h.error = new DianError("config_not_ready", "config not ready", {
      httpStatus: 409,
      issues: [{ code: "config_not_ready", severity: "error", field: "status" }],
    });
    const res = await post({ confirmed: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("config_not_ready");
    expect(Array.isArray(res.body.issues)).toBe(true);
    expect(h.providerCalls).toBe(0);

    h.error = new DianError("invalid_status", "bad status", { httpStatus: 409 });
    expect((await post({ confirmed: true })).status).toBe(409);

    h.error = new DianError("invoice_not_found", "missing");
    expect((await post({ confirmed: true })).status).toBe(404);
  });

  it("rate limits issuing actions at the dianIssue budget", async () => {
    await expectDianRateLimited(() => post({ confirmed: true }), "issue");
  });
});
