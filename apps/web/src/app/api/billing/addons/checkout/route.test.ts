import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  role: "admin" as string,
  profileEmail: "owner@example.com" as string | null,
  gateway: { provider: "wompi" } as unknown,
  gatewayThrows: null as Error | null,
  checkoutResult: { status: "approved" } as Record<string, unknown>,
  checkoutThrows: null as Error | null,
  checkoutArgs: [] as Record<string, unknown>[],
  rateAllowed: true,
  rateCalls: [] as { key: string; opts: unknown }[],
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
    requireRole: vi.fn(async (min: string) => {
      if (min === "admin" && h.role !== "admin" && h.role !== "owner") {
        throw new actual.ForbiddenError();
      }
      return {
        supabase: {
          from: (table: string) => {
            if (table !== "profiles") throw new Error(`tabla inesperada ${table}`);
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: h.profileEmail ? { email: h.profileEmail } : null,
                    error: null,
                  }),
                }),
              }),
            };
          },
        },
        userId: "user-1",
        accountId: "acc-1",
        role: h.role,
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/billing/gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/gateway")>();
  return {
    ...actual,
    getPaymentGateway: vi.fn(() => {
      if (h.gatewayThrows) throw h.gatewayThrows;
      return h.gateway;
    }),
  };
});

vi.mock("@/lib/billing/addon-checkout", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/billing/addon-checkout")>();
  return {
    ...actual,
    runAddonCheckout: vi.fn(async (args: Record<string, unknown>) => {
      h.checkoutArgs.push(args);
      if (h.checkoutThrows) throw h.checkoutThrows;
      return h.checkoutResult;
    }),
  };
});

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: (key: string, opts: unknown) => {
    h.rateCalls.push({ key, opts });
    return { success: h.rateAllowed, remaining: 0, reset: Date.now() + 1000, limit: 1 };
  },
  rateLimitResponse: () => ({
    body: { error: "rate limit" },
    status: 429,
    headers: {},
  }),
  RATE_LIMITS: {
    billingRead: { limit: 120, windowMs: 60_000 },
    adminAction: { limit: 30, windowMs: 60_000 },
  },
}));

import enMessages from "../../../../../../messages/en.json";
import { CheckoutError } from "@/lib/billing/checkout";
import { WompiNotConfiguredError } from "@/lib/wompi/client";
import { POST } from "./route";

const copy = enMessages.Billing.checkoutErrors;

type Res = { status: number; body: Record<string, unknown> };

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://t/api/billing/addons/checkout", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

const VALID_BODY = {
  packId: "ai_conv_10",
  cardToken: "tok_test_1",
  acceptanceToken: "tok-terms",
  acceptPersonalAuth: "tok-habeas",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.role = "admin";
  h.profileEmail = "owner@example.com";
  h.gatewayThrows = null;
  h.checkoutThrows = null;
  h.checkoutArgs = [];
  h.rateAllowed = true;
  h.rateCalls = [];
  h.checkoutResult = {
    status: "approved",
    purchase: { id: "p-1", status: "paid", expires_at: "2027-01-01T00:00:00Z" },
  };
});

describe("POST /api/billing/addons/checkout", () => {
  it("approved → 200; email del perfil admin (server), packId/token viajan y monto/email del body se ignoran", async () => {
    const res = await post({
      ...VALID_BODY,
      customerEmail: "attacker@example.com",
      amountCop: 1,
      priceCop: 1,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "approved" });
    expect(h.checkoutArgs[0]).toEqual({
      db: { tag: "admin-db" },
      gateway: h.gateway,
      userId: "user-1",
      accountId: "acc-1",
      packId: "ai_conv_10",
      customerEmail: "owner@example.com",
      cardToken: "tok_test_1",
      purchaseId: undefined,
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
    });
    expect(h.rateCalls[0]).toMatchObject({
      key: "billing-addons-checkout:user-1",
      opts: { limit: 30, windowMs: 60_000 },
    });
  });

  it("purchaseId viaja para el resume 3DS sin exigir packId", async () => {
    h.checkoutResult = {
      status: "three_ds_pending",
      purchaseId: "p-1",
      threeDsUrl: "https://3ds.test",
    };
    const res = await post({
      purchaseId: "p-1",
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
    });
    expect(res.status).toBe(202);
    expect(h.checkoutArgs[0]).toMatchObject({ purchaseId: "p-1" });
  });

  it("pending → 202 y declined → 402", async () => {
    h.checkoutResult = {
      status: "pending",
      purchase: { id: "p-1", status: "pending" },
      transactionId: "txn-1",
    };
    expect((await post(VALID_BODY)).status).toBe(202);
    h.checkoutResult = {
      status: "declined",
      message: "Tarjeta rechazada",
      purchase: { id: "p-1", status: "failed" },
    };
    expect((await post(VALID_BODY)).status).toBe(402);
  });

  it("sin packId ni purchaseId → 400 packNotFound sin llamar a la pasarela", async () => {
    const res = await post({
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(copy.packNotFound);
    expect(h.checkoutArgs).toHaveLength(0);
  });

  it("perfil sin email → 400 emailMissing", async () => {
    h.profileEmail = null;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(copy.emailMissing);
    expect(h.checkoutArgs).toHaveLength(0);
  });

  it("rol inferior a admin → 403", async () => {
    h.role = "agent";
    const res = await post(VALID_BODY);
    expect(res.status).toBe(403);
    expect(h.checkoutArgs).toHaveLength(0);
  });

  it("rate limit excedido → 429", async () => {
    h.rateAllowed = false;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(429);
    expect(h.checkoutArgs).toHaveLength(0);
  });

  it("CheckoutError 409 se mapea con su status y copy", async () => {
    h.checkoutThrows = new CheckoutError(409, copy.addonNotApplicable);
    const res = await post(VALID_BODY);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: "error", error: copy.addonNotApplicable });
  });

  it("pasarela no configurada → 503", async () => {
    h.gatewayThrows = new WompiNotConfiguredError([
      "WOMPI_PRIVATE_KEY",
      "WOMPI_PUBLIC_KEY",
      "WOMPI_INTEGRITY_KEY",
    ]);
    const res = await post(VALID_BODY);
    expect(res.status).toBe(503);
    expect(h.checkoutArgs).toHaveLength(0);
  });
});
