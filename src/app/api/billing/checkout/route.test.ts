/**
 * /api/billing/checkout — GET config para la página + POST primer cobro.
 *
 * Admin+ (requireRole). La orquestación vive en runCheckout (lib) —
 * acá solo se mapean auth, email del perfil y códigos HTTP:
 *   approved → 200 · pending/three_ds_pending → 202 · declined → 402
 *   CheckoutError → su status · pasarela no configurada → 503
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  role: "admin" as string,
  profileEmail: "owner@example.com" as string | null,
  gateway: {
    provider: "wompi",
    getAcceptance: async () => ({
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      termsUrl: "https://wompi.co/terminos.pdf",
      habeasDataUrl: "https://wompi.co/habeas.pdf",
    }),
  } as unknown,
  gatewayThrows: null as Error | null,
  checkoutResult: { status: "approved" } as Record<string, unknown>,
  checkoutThrows: null as Error | null,
  checkoutArgs: [] as Record<string, unknown>[],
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

vi.mock("@/lib/billing/checkout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/checkout")>();
  return {
    ...actual,
    runCheckout: vi.fn(async (args: Record<string, unknown>) => {
      h.checkoutArgs.push(args);
      if (h.checkoutThrows) throw h.checkoutThrows;
      return h.checkoutResult;
    }),
  };
});

import { CheckoutError } from "@/lib/billing/checkout";
import { WompiNotConfiguredError } from "@/lib/wompi/client";
import { GET, POST } from "./route";

type Res = { status: number; headers?: Record<string, string>; body: Record<string, unknown> };

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://t/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

const VALID_BODY = {
  planId: "pro",
  cardToken: "tok_test_1",
  acceptanceToken: "tok-terms",
  acceptPersonalAuth: "tok-habeas",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.role = "admin";
  h.profileEmail = "owner@example.com";
  h.gatewayThrows = null;
  h.checkoutThrows = null;
  h.checkoutArgs = [];
  h.checkoutResult = {
    status: "approved",
    invoice: { id: "inv-1", number: "SUB-2026-000001", amountCop: 150000 },
    subscriptionId: "sub-1",
  };
  process.env.WOMPI_PRIVATE_KEY = "prv_test_x";
  process.env.WOMPI_PUBLIC_KEY = "pub_test_xyz";
  process.env.WOMPI_INTEGRITY_KEY = "test_integrity_x";
});

describe("GET /api/billing/checkout", () => {
  it("sin claves Wompi → configured:false (la página muestra el estado honesto)", async () => {
    delete process.env.WOMPI_PRIVATE_KEY;
    delete process.env.WOMPI_PUBLIC_KEY;
    delete process.env.WOMPI_INTEGRITY_KEY;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false });
  });

  it("configurado → publicKey, baseUrl sandbox y contratos de aceptación", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: true,
      publicKey: "pub_test_xyz",
      baseUrl: "https://sandbox.wompi.co/v1",
      acceptance: {
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        termsUrl: "https://wompi.co/terminos.pdf",
        habeasDataUrl: "https://wompi.co/habeas.pdf",
      },
    });
    // La llave privada JAMÁS sale al cliente.
    expect(JSON.stringify(res.body)).not.toContain("prv_test_x");
  });

  it("rol inferior a admin → 403", async () => {
    h.role = "agent";
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(403);
  });
});

describe("POST /api/billing/checkout", () => {
  it("approved → 200 y runCheckout recibe email del perfil y la db admin", async () => {
    const res = await post(VALID_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "approved" });
    expect(h.checkoutArgs[0]).toMatchObject({
      accountId: "acc-1",
      planId: "pro",
      customerEmail: "owner@example.com",
      cardToken: "tok_test_1",
      db: { tag: "admin-db" },
    });
  });

  it("three_ds_pending → 202 con la URL del desafío y el id de sesión", async () => {
    h.checkoutResult = {
      status: "three_ds_pending",
      checkoutSessionId: "ses-1",
      threeDsUrl: "https://3ds.test/challenge",
    };
    const res = await post(VALID_BODY);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "three_ds_pending" });
  });

  it("paymentSourceId crudo en el body se IGNORA — el resume es solo por sesión propia (C1)", async () => {
    await post({ ...VALID_BODY, paymentSourceId: "src-de-otra-cuenta" });
    expect(h.checkoutArgs[0].paymentSourceId).toBeUndefined();
    expect(h.checkoutArgs[0].checkoutSessionId).toBeUndefined();
  });

  it("checkoutSessionId viaja a runCheckout para el resume 3DS", async () => {
    const { cardToken: _drop, ...body } = VALID_BODY;
    void _drop;
    await post({ ...body, checkoutSessionId: "ses-1" });
    expect(h.checkoutArgs[0]).toMatchObject({ checkoutSessionId: "ses-1" });
  });

  it("declined → 402", async () => {
    h.checkoutResult = { status: "declined", message: "nope", invoice: null };
    const res = await post(VALID_BODY);
    expect(res.status).toBe(402);
  });

  it("CheckoutError (suscripción ya activa) → 409", async () => {
    h.checkoutThrows = new CheckoutError(409, "Ya tienes una suscripción activa.");
    const res = await post(VALID_BODY);
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toContain("suscripción");
  });

  it("pasarela no configurada → 503", async () => {
    h.gatewayThrows = new WompiNotConfiguredError(["WOMPI_PRIVATE_KEY"]);
    const res = await post(VALID_BODY);
    expect(res.status).toBe(503);
  });

  it("perfil sin email → 400", async () => {
    h.profileEmail = null;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(400);
  });

  it("rol inferior a admin → 403", async () => {
    h.role = "viewer";
    const res = await post(VALID_BODY);
    expect(res.status).toBe(403);
  });

  it("seats válido viaja a runCheckout", async () => {
    const res = await post({ ...VALID_BODY, planId: "business", seats: 3 });
    expect(res.status).toBe(200);
    expect(h.checkoutArgs[0]).toMatchObject({
      planId: "business",
      seats: 3,
    });
  });

  it("seats inválido (no entero / fuera de 1..100) → 400 sin llamar runCheckout", async () => {
    for (const seats of [0, 101, 2.5, "3", true]) {
      const res = await post({ ...VALID_BODY, seats });
      expect(res.status).toBe(400);
    }
    expect(h.checkoutArgs).toHaveLength(0);
  });

  it("interval válido (yearly/monthly) viaja a runCheckout; ausente queda undefined (default monthly)", async () => {
    await post({ ...VALID_BODY, interval: "yearly" });
    expect(h.checkoutArgs[0]).toMatchObject({ interval: "yearly" });
    await post({ ...VALID_BODY, interval: "monthly" });
    expect(h.checkoutArgs[1]).toMatchObject({ interval: "monthly" });
    await post(VALID_BODY);
    expect(h.checkoutArgs[2].interval).toBeUndefined();
  });

  it("interval inválido → 400 sin llamar runCheckout", async () => {
    for (const interval of ["weekly", "annual", "", 1, true]) {
      const res = await post({ ...VALID_BODY, interval });
      expect(res.status).toBe(400);
      expect(res.body.error).toBeTruthy();
    }
    expect(h.checkoutArgs).toHaveLength(0);
  });
});

describe("/api/billing/checkout — rate limit de ruta de dinero (T6.2)", () => {
  it("GET: presupuesto de lecturas agotado → 429 con Retry-After", async () => {
    for (let i = 0; i < RATE_LIMITS.billingRead.limit; i++) {
      const res = (await GET()) as unknown as Res;
      expect(res.status).toBe(200);
    }
    const limited = (await GET()) as unknown as Res;
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
  });

  it("POST: presupuesto de mutación admin agotado → 429 sin tocar runCheckout", async () => {
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) {
      const res = await post(VALID_BODY);
      expect(res.status).toBe(200);
    }
    expect(h.checkoutArgs).toHaveLength(RATE_LIMITS.adminAction.limit);

    const limited = await post(VALID_BODY);
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
    // El cobro N-ésimo+1 nunca llega a la orquestación.
    expect(h.checkoutArgs).toHaveLength(RATE_LIMITS.adminAction.limit);
  });
});
