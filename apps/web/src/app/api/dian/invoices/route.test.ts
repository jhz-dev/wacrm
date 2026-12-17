import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  setTestFeatureFlag,
  expectDianGateDenials,
  expectDianRateLimited,
  makeCtx,
  TEST_ACCOUNT_ID,
  TEST_CONTACT_ID,
  TEST_INVOICE_ID,
  type RouteResponseLike,
} from "@/lib/dian/route-test-helpers";

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeCtx> | null,
  moduleAllowed: true,
  listCalls: [] as Record<string, unknown>[],
  listResult: {
    invoices: [{ id: "inv-1" }],
    limit: 50,
    offset: 0,
    next_offset: null,
  } as unknown,
  createCalls: [] as Record<string, unknown>[],
  createResult: {
    invoice: { id: "inv-1", status: "draft" },
    items: [{ line_number: 1 }],
    replayed: false,
  } as unknown,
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
    listInvoices: vi.fn(
      async (_db: unknown, accountId: string, filters: Record<string, unknown>) => {
        h.listCalls.push({ accountId, filters });
        return h.listResult;
      },
    ),
    createInvoiceDraft: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        actorId: string,
        input: Record<string, unknown>,
      ) => {
        h.createCalls.push({ accountId, actorId, input });
        return h.createResult;
      },
    ),
  };
});

import { GET, POST } from "./route";

type Res = RouteResponseLike;

function get(query = "") {
  return GET(
    new Request(`http://t/api/dian/invoices${query}`),
  ) as unknown as Promise<Res>;
}

function post(body: unknown) {
  return POST(
    new Request("http://t/api/dian/invoices", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.ctx = makeCtx("agent", TEST_ACCOUNT_ID);
  h.moduleAllowed = true;
  setTestFeatureFlag(true);
  h.listCalls = [];
  h.createCalls = [];
  h.createResult = {
    invoice: { id: TEST_INVOICE_ID, status: "draft" },
    items: [{ line_number: 1 }],
    replayed: false,
  };
});

describe("GET/POST /api/dian/invoices", () => {
  it("fails closed for viewer list and agent create", async () => {
    await expectDianGateDenials(h, () => get(), "viewer");
    await expectDianGateDenials(h, () => post({ items: [] }), "agent");
  });

  it("lists invoices with parsed filters and pagination account-scoped", async () => {
    h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
    const res = await get(
      `?status=draft,queued&document_type=invoice&contact_id=${TEST_CONTACT_ID}&from=2026-01-01&to=2026-12-31&q=FE&limit=10&offset=5`,
    );
    expect(res.status).toBe(200);
    expect(h.listCalls).toEqual([
      {
        accountId: TEST_ACCOUNT_ID,
        filters: {
          status: ["draft", "queued"],
          documentType: "invoice",
          contactId: TEST_CONTACT_ID,
          from: "2026-01-01",
          to: "2026-12-31",
          q: "FE",
          limit: 10,
          offset: 5,
        },
      },
    ]);
    expect(res.body).toEqual(h.listResult);
  });

  it("rejects invalid filters with 400", async () => {
    for (const q of [
      "?status=nope",
      "?document_type=receipt",
      "?from=not-a-date",
      "?limit=0",
      "?offset=-1",
    ]) {
      const res = await get(q);
      expect(res.status, q).toBe(400);
      expect(res.body.code).toBe("invalid_filters");
    }
    expect(h.listCalls).toEqual([]);
  });

  it("creates a draft ignoring client-side totals and returns 201", async () => {
    const res = await post({
      contactId: TEST_CONTACT_ID,
      items: [
        {
          description: "Servicio",
          quantity: "1",
          unitPriceCents: 10000,
          taxType: "iva",
          taxRateBp: 1900,
        },
      ],
      idempotencyKey: "idem-1",
      totalCents: 1,
      subtotalCents: 1,
      source: "manual",
      accountId: "attacker",
    });
    expect(res.status).toBe(201);
    expect(h.createCalls).toHaveLength(1);
    expect(h.createCalls[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
    });
    const input = h.createCalls[0].input as Record<string, unknown>;
    expect(input.idempotencyKey).toBe("idem-1");
    expect(input.items).toHaveLength(1);
    expect(input).not.toHaveProperty("totalCents");
    expect(input).not.toHaveProperty("accountId");
  });

  it("returns 200 on idempotent replay", async () => {
    h.createResult = {
      invoice: { id: TEST_INVOICE_ID, status: "draft" },
      items: [],
      replayed: true,
    };
    const res = await post({
      items: [{ description: "X", quantity: 1, unitPriceCents: 100 }],
      idempotencyKey: "idem-1",
    });
    expect(res.status).toBe(200);
  });

  it("rejects malformed bodies", async () => {
    const res = await POST(
      new Request("http://t/api/dian/invoices", {
        method: "POST",
        body: "{bad",
      }),
    ) as unknown as Res;
    expect(res.status).toBe(400);
    expect((await post({ items: "nope", idempotencyKey: "k" })).status).toBe(400);
    expect(h.createCalls).toHaveLength(0);
  });

  it("rate limits reads", async () => {
    h.ctx = makeCtx("viewer", TEST_ACCOUNT_ID);
    await expectDianRateLimited(() => get(), "read");
  });
});
