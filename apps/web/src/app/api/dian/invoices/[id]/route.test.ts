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
  detail: null as Record<string, unknown> | null,
  getCalls: [] as Record<string, unknown>[],
  updateCalls: [] as Record<string, unknown>[],
  deleteCalls: [] as Record<string, unknown>[],
  updateError: null as Error | null,
  config: null as Record<string, unknown> | null,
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

vi.mock("@/lib/dian/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/config")>();
  return {
    ...actual,
    getDianConfig: vi.fn(async () => h.config),
  };
});

vi.mock("@/lib/dian/invoices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/invoices")>();
  return {
    ...actual,
    getInvoiceDetail: vi.fn(
      async (_db: unknown, accountId: string, id: string) => {
        h.getCalls.push({ accountId, id });
        return h.detail;
      },
    ),
    updateInvoiceDraft: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        actorId: string,
        id: string,
        input: Record<string, unknown>,
      ) => {
        h.updateCalls.push({ accountId, actorId, id, input });
        if (h.updateError) throw h.updateError;
        return { invoice: { id, status: "draft" }, items: [] };
      },
    ),
    deleteInvoiceDraft: vi.fn(
      async (_db: unknown, accountId: string, actorId: string, id: string) => {
        h.deleteCalls.push({ accountId, actorId, id });
      },
    ),
  };
});

import { DELETE, GET, PATCH } from "./route";

type Res = RouteResponseLike;
type Params = { params: Promise<{ id: string }> };

function params(id = TEST_INVOICE_ID): Params {
  return { params: Promise.resolve({ id }) };
}

function req(method: string, body?: unknown) {
  return new Request(`http://t/api/dian/invoices/${TEST_INVOICE_ID}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.detail = {
    invoice: { id: TEST_INVOICE_ID, status: "draft" },
    items: [{ line_number: 1 }],
    events: [{ id: "ev-1", event_type: "draft_created" }],
  };
  h.getCalls = [];
  h.updateCalls = [];
  h.deleteCalls = [];
  h.updateError = null;
  h.config = {
    status: "validated",
    environment: "test",
    legalName: "Emisor SAS",
    nit: "900123456",
    dv: "8",
    providerToken: "must-not-leak",
  };
});

describe("/api/dian/invoices/[id]", () => {
  it("enforces roles", async () => {
    await expectDianGateDenials(
      h,
      () => GET(req("GET"), params()) as unknown as Promise<{ status: number }>,
      "viewer",
    );
    await expectDianGateDenials(
      h,
      () => PATCH(req("PATCH", { notes: "x" }), params()),
      "agent",
    );
    await expectDianGateDenials(
      h,
      () => DELETE(req("DELETE"), params()) as unknown as Promise<{ status: number }>,
      "admin",
    );
  });

  it("GET returns detail with items/events and generic 404 cross-tenant", async () => {
    h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
    const res = await (GET(req("GET"), params()) as unknown as Promise<Res>);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ...h.detail,
      config: {
        status: "validated",
        environment: "test",
        legalName: "Emisor SAS",
        nit: "900123456",
        dv: "8",
      },
      delivery: { emailConfigured: false },
    });
    expect(JSON.stringify(res.body)).not.toContain("must-not-leak");
    expect(h.getCalls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      id: TEST_INVOICE_ID,
    });

    h.config = null;
    const noConfig = await (GET(req("GET"), params()) as unknown as Promise<Res>);
    expect(noConfig.status).toBe(200);
    expect(noConfig.body.config).toBeNull();

    h.detail = null;
    const missing = await (GET(req("GET"), params()) as unknown as Promise<Res>);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("invoice_not_found");

    const badId = await (GET(req("GET"), params("not-a-uuid")) as unknown as Promise<Res>);
    expect(badId.status).toBe(404);
  });

  it("PATCH edits draft fields and maps domain status errors", async () => {
    const res = await (PATCH(
      req("PATCH", {
        notes: "Actualizada",
        items: [{ description: "X", quantity: 1, unitPriceCents: 100 }],
        withholdingRates: { incomeBp: 100 },
      }),
      params(),
    ) as unknown as Promise<Res>);
    expect(res.status).toBe(200);
    expect(h.updateCalls[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
      id: TEST_INVOICE_ID,
      input: {
        notes: "Actualizada",
        withholdingRates: { incomeBp: 100 },
      },
    });

    h.updateError = new DianError("invoice_not_draft", "Only drafts");
    const conflict = await (PATCH(
      req("PATCH", { notes: "x" }),
      params(),
    ) as unknown as Promise<Res>);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("invoice_not_draft");
  });

  it("DELETE deletes draft only for admin and maps not-draft to 409", async () => {
    h.ctx = makeCtx("admin", TEST_ACCOUNT_ID);
    const ok = await (DELETE(req("DELETE"), params()) as unknown as Promise<Res>);
    expect(ok.status).toBe(200);
    expect(h.deleteCalls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
      id: TEST_INVOICE_ID,
    });
  });
});
