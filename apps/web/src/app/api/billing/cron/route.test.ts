/**
 * GET /api/billing/cron — corrida diaria de renovaciones y dunning.
 *
 * Mismo contrato de seguridad que los crons existentes del repo
 * (automations/cron, flows/cron): header `x-cron-secret` comparado con
 * `AUTOMATION_CRON_SECRET` vía timingSafeEqual (D6: se reutiliza el
 * secreto; el pinger se define al planear el deploy).
 *
 * La pasarela no configurada NO bloquea la corrida: trials vencidos y
 * cancelaciones programadas se procesan igual (gateway → null).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  gatewayThrows: null as Error | null,
  report: {
    gatewayConfigured: true,
    trialsExpired: 1,
    canceled: 0,
    renewalsApproved: 2,
    pendingCharges: 0,
    retries: 0,
    exhausted: 0,
    skippedNoSource: 0,
  } as Record<string, unknown>,
  runCalls: [] as { gateway: unknown }[],
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({ tag: "admin-db" }),
}));

vi.mock("@/lib/billing/gateway", () => ({
  getPaymentGateway: vi.fn(() => {
    if (h.gatewayThrows) throw h.gatewayThrows;
    return { provider: "wompi" };
  }),
}));

vi.mock("@/lib/billing/renewals", () => ({
  runDailyBilling: vi.fn(async (_db: unknown, gateway: unknown) => {
    h.runCalls.push({ gateway });
    return h.report;
  }),
}));

import { WompiNotConfiguredError } from "@/lib/wompi/client";
import { GET } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function get(secret: string | null) {
  const headers = new Headers();
  if (secret !== null) headers.set("x-cron-secret", secret);
  return GET(
    new Request("http://t/api/billing/cron", { headers }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  delete process.env.BILLING_CRON_SECRET;
  process.env.AUTOMATION_CRON_SECRET = "cron-secret-test";
  h.gatewayThrows = null;
  h.runCalls = [];
});

describe("GET /api/billing/cron", () => {
  it("sin AUTOMATION_CRON_SECRET → 503 y no corre", async () => {
    delete process.env.AUTOMATION_CRON_SECRET;
    const res = await get("cron-secret-test");
    expect(res.status).toBe(503);
    expect(h.runCalls).toHaveLength(0);
  });

  it("header ausente → 401", async () => {
    const res = await get(null);
    expect(res.status).toBe(401);
    expect(h.runCalls).toHaveLength(0);
  });

  it("secreto incorrecto (del mismo largo) → 401", async () => {
    const res = await get("cron-secret-TESQ");
    expect(res.status).toBe(401);
  });

  it("secreto correcto → corre runDailyBilling y devuelve el reporte", async () => {
    const res = await get("cron-secret-test");
    expect(res.status).toBe(200);
    expect(h.runCalls).toHaveLength(1);
    expect(h.runCalls[0].gateway).toMatchObject({ provider: "wompi" });
    expect(res.body).toMatchObject({ trialsExpired: 1, renewalsApproved: 2 });
  });

  it("pasarela no configurada → corre con gateway null (trials y cancelaciones igual)", async () => {
    h.gatewayThrows = new WompiNotConfiguredError(["WOMPI_PRIVATE_KEY"]);
    const res = await get("cron-secret-test");
    expect(res.status).toBe(200);
    expect(h.runCalls).toHaveLength(1);
    expect(h.runCalls[0].gateway).toBeNull();
  });

  it("prefiere BILLING_CRON_SECRET sobre el fallback compartido", async () => {
    process.env.BILLING_CRON_SECRET = "billing-only-secret";
    expect((await get("billing-only-secret")).status).toBe(200);
    expect((await get("cron-secret-test")).status).toBe(401);
  });
});

describe("GET /api/billing/cron — SIN rate limit (D2b, espejo del webhook)", () => {
  it("el handler no cablea checkRateLimit (scan estático anti-regresión)", async () => {
    // La exclusión es deliberada (ver RATE_LIMITS.billingRead): lo llama
    // un pinger externo con x-cron-secret (timingSafeEqual), la corrida
    // es idempotente y un 429 dejaría renovaciones/dunning sin correr.
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(
      join(process.cwd(), "src/app/api/billing/cron/route.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/checkRateLimit|rateLimitResponse|RATE_LIMITS/);
  });

  it("ráfagas del pinger nunca reciben 429: la guarda es el x-cron-secret", async () => {
    for (let i = 0; i < 200; i++) {
      const res = await get("cron-secret-test");
      expect(res.status).toBe(200);
    }
    expect(h.runCalls).toHaveLength(200);
  });
});
