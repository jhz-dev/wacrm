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

vi.mock("@/lib/dian/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/dian/delivery")>();
  return {
    ...actual,
    enqueueDelivery: vi.fn(
      async (
        _db: unknown,
        accountId: string,
        invoiceId: string,
        actorId: string,
        input: Record<string, unknown>,
      ) => {
        h.calls.push({ accountId, invoiceId, actorId, input });
        if (h.error) throw h.error;
        return {
          job: { id: "job-send-1", status: "pending" },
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
    new Request(`http://t/api/dian/invoices/${id}/send`, {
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

describe("POST /api/dian/invoices/[id]/send", () => {
  it("requires agent + module + flag", async () => {
    await expectDianGateDenials(
      h,
      () =>
        post({
          channel: "whatsapp",
          conversationId: "conv-1",
          requestId: "req-1",
        }),
      "agent",
    );
  });

  it("enqueues whatsapp and email delivery with requestId and returns 202", async () => {
    const res = await post({
      channel: "whatsapp",
      conversationId: "conv-1",
      requestId: "req-1",
    });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({
      job_id: "job-send-1",
      status: "pending",
      channel: "whatsapp",
      replayed: false,
    });
    expect(h.calls[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      invoiceId: TEST_INVOICE_ID,
      actorId: "user-1",
      input: {
        channel: "whatsapp",
        conversationId: "conv-1",
        email: null,
        requestId: "req-1",
      },
    });

    h.replayed = true;
    const email = await post({
      channel: "email",
      email: "cliente@example.test",
      request_id: "req-2",
    });
    expect(email.status).toBe(202);
    expect(email.body).toMatchObject({
      channel: "email",
      replayed: true,
    });
    expect(h.calls[1].input).toMatchObject({
      channel: "email",
      email: "cliente@example.test",
      requestId: "req-2",
    });
  });

  it("validates channel, body and maps domain errors", async () => {
    expect((await post({ channel: "sms", requestId: "r" })).body.code).toBe(
      "invalid_channel",
    );
    expect(
      (await post({ channel: "whatsapp", conversationId: 123, requestId: "r" }))
        .status,
    ).toBe(400);
    expect(
      (await post({ channel: "whatsapp", conversationId: "conv", email: "x" }))
        .body.code,
    ).toBe("invalid_body");
    expect((await post("{bad")).status).toBe(400);

    h.error = new DianError("email_not_configured", "off", { httpStatus: 409 });
    const notConfigured = await post({
      channel: "email",
      email: "cliente@example.test",
      requestId: "req-3",
    });
    expect(notConfigured.status).toBe(409);
    expect(notConfigured.body.code).toBe("email_not_configured");

    h.error = new DianError("not_ready", "docs", { httpStatus: 409 });
    expect(
      (await post({ channel: "whatsapp", conversationId: "conv", requestId: "r" }))
        .status,
    ).toBe(409);

    h.error = new DianError("invalid_status", "draft", { httpStatus: 409 });
    expect(
      (await post({ channel: "whatsapp", conversationId: "conv", requestId: "r" }))
        .body.code,
    ).toBe("invalid_status");

    const badId = await post(
      { channel: "whatsapp", conversationId: "conv", requestId: "r" },
      "not-a-uuid",
    );
    expect(badId.status).toBe(404);
  });

  it("rate limits by user", async () => {
    await expectDianRateLimited(
      () =>
        post({
          channel: "whatsapp",
          conversationId: "conv-1",
          requestId: "req-1",
        }),
      "write",
    );
  });
});
