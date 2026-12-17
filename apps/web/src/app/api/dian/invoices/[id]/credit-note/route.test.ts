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
  error: null as Error | null,
  replayed: false,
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
    createCreditNoteDraft: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        actorId: string,
        originalId: string,
        input: Record<string, unknown>,
      ) => {
        h.calls.push({ accountId, actorId, originalId, input });
        if (h.error) throw h.error;
        return {
          invoice: { id: "credit-note-1", document_type: "credit_note" },
          items: [{ line_number: 1 }],
          replayed: h.replayed,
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

function post(body: unknown, id = TEST_INVOICE_ID) {
  return POST(
    new Request(`http://t/api/dian/invoices/${id}/credit-note`, {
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
  h.replayed = false;
});

describe("POST /api/dian/invoices/[id]/credit-note", () => {
  it("requires agent + module + flag", async () => {
    await expectDianGateDenials(
      h,
      () =>
        post({
          reason: "Devolución",
          idempotencyKey: "cn-1",
        }),
      "agent",
    );
  });

  it("creates a credit note draft with server inputs and returns 201/200 replay", async () => {
    const res = await post({
      reason: "Devolución",
      items: [
        {
          description: "Servicio",
          quantity: 1,
          unitPriceCents: 5000,
          taxType: "iva",
          taxRateBp: 1900,
        },
      ],
      withholdingRates: { ivaBp: 0 },
      idempotencyKey: "cn-1",
    });
    expect(res.status).toBe(201);
    expect(res.body.invoice).toMatchObject({ id: "credit-note-1" });
    expect(res.body.replayed).toBe(false);
    expect(h.calls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      actorId: "user-1",
      originalId: TEST_INVOICE_ID,
      input: {
        reason: "Devolución",
        items: [
          {
            description: "Servicio",
            quantity: 1,
            unitPriceCents: 5000,
            taxType: "iva",
            taxRateBp: 1900,
          },
        ],
        withholdingRates: { ivaBp: 0 },
        idempotencyKey: "cn-1",
        issueDate: undefined,
        notes: undefined,
      },
    });

    h.replayed = true;
    const replay = await post({
      reason: "Devolución",
      idempotencyKey: "cn-1",
    });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(h.calls[1].input).toMatchObject({
      reason: "Devolución",
      items: undefined,
      withholdingRates: undefined,
    });
  });

  it("validates reason, items, withholding, idempotency and maps domain errors", async () => {
    expect((await post({ idempotencyKey: "x" })).body.code).toBe(
      "credit_note_reason_required",
    );
    expect((await post({ reason: "x" })).status).toBe(400);
    expect(
      (await post({ reason: "x", items: "nope", idempotencyKey: "k" })).body.code,
    ).toBe("items_required");
    expect(
      (
        await post({
          reason: "x",
          withholdingRates: "nope",
          idempotencyKey: "k",
        })
      ).body.code,
    ).toBe("invalid_totals");
    expect(
      (
        await post({
          reason: "x",
          idempotencyKey: "k",
          issueDate: 123,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post({
          reason: "x",
          items: [],
          idempotencyKey: "k",
          notes: 123,
        })
      ).status,
    ).toBe(400);

    h.error = new DianError("credit_note_requires_accepted_invoice", "no", {
      httpStatus: 409,
    });
    const conflict = await post({
      reason: "x",
      idempotencyKey: "cn-2",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("credit_note_requires_accepted_invoice");

    h.error = new DianError("credit_note_exceeds_original", "excess", {
      httpStatus: 409,
    });
    expect(
      (await post({ reason: "x", idempotencyKey: "cn-3" })).body.code,
    ).toBe("credit_note_exceeds_original");

    h.error = new DianError("invoice_not_found", "missing");
    expect(
      (await post({ reason: "x", idempotencyKey: "cn-4" })).status,
    ).toBe(404);

    h.error = null;
    expect(
      (
        await post(
          { reason: "x", idempotencyKey: "cn-5" },
          "not-a-uuid",
        )
      ).status,
    ).toBe(404);
  });

  it("rate limits writes by user", async () => {
    await expectDianRateLimited(
      () => post({ reason: "x", idempotencyKey: "cn-rate" }),
      "write",
    );
  });
});
