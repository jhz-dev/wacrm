/**
 * runCheckout — orquestación del primer cobro de la suscripción.
 *
 * Aislamiento total: gateway fake (la abstracción PaymentGateway, sin
 * fetch) y DB fake del repo. Los contratos que fijan estos tests:
 *
 *  - El monto NUNCA viene del cliente: se lee de `plans` (DB) y se
 *    multiplica ×100 a centavos enteros.
 *  - Tarjeta → fuente tokenizada; si nace PENDING (3DS) se devuelve
 *    three_ds_pending SIN crear invoice ni cobrar.
 *  - La invoice se crea ANTES del cobro con número determinístico por
 *    cuenta+período: UNIQUE(number) es el claim atómico (A2) — un
 *    checkout concurrente choca 23505 y aborta antes de cobrar; un
 *    reintento tras rechazo reusa la invoice con referencia -R<n>.
 *  - APPROVED → invoice paid + suscripción activa (o INSERT para
 *    cuentas legacy sin fila) + source token persistido.
 *  - DECLINED → invoice open con failure_code; nada se activa.
 *  - Suscripción ya `active` → CheckoutError 409.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  CheckoutError,
  checkoutInvoiceNumber,
  nextInvoiceNumber,
  runCheckout,
  toCheckoutError,
} from "./checkout";
import type { PaymentGateway } from "./gateway";
import { WompiApiError } from "@/lib/wompi/client";
import { MAX_CHARGE_ATTEMPTS } from "./types";

// Fakes compartidos (D2b FIX 4): los usa también cross-tenant.test.ts.
import {
  makeCheckoutDb as makeDb,
  makeFakeGateway as makeGateway,
  likeToRegex,
} from "./checkout-db.test-helper";

/** Sesión de checkout persistida server-side (migración 064). */
function checkoutSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "ses-1",
    account_id: "acc-1",
    plan_id: "pro",
    payment_source_id: "src-3ds",
    status: "pending",
    created_at: "2026-12-11T11:59:00Z",
    expires_at: "2026-12-11T13:00:00Z", // viva en BASE.now (12:00Z)
    ...overrides,
  };
}

/** Invoice open del período de BASE (acc-1 + 2026-12-11). */
function openInvoiceThisPeriod(overrides: Record<string, unknown> = {}) {
  return {
    id: "inv-prev",
    account_id: "acc-1",
    subscription_id: "sub-1",
    number: checkoutInvoiceNumber("acc-1", "2026-12-11"),
    amount_cop: 150_000,
    status: "open",
    period_start: "2026-12-11",
    period_end: "2027-01-11",
    due_date: "2026-12-16",
    attempts: 1,
    last_attempt_at: "2026-12-11T11:00:00Z",
    gateway_transaction_id: null,
    failure_code: null,
    ...overrides,
  };
}

const BASE = {
  accountId: "acc-1",
  planId: "pro",
  customerEmail: "owner@example.com",
  cardToken: "tok_test_123",
  acceptanceToken: "tok-terms",
  acceptPersonalAuth: "tok-habeas",
  now: new Date("2026-12-11T12:00:00Z"),
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("toCheckoutError", () => {
  it("logs only the gateway status/code, never the raw payload (PII)", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = toCheckoutError(
      new WompiApiError(422, {
        error: {
          code: "INVALID_CUSTOMER",
          customer_email: "victim@example.com",
          messages: ["bad email"],
        },
      }),
    );

    expect(err).toBeInstanceOf(CheckoutError);
    expect(err.status).toBe(502);
    const logged = JSON.stringify(errSpy.mock.calls);
    expect(logged).toContain("INVALID_CUSTOMER");
    expect(logged).not.toContain("victim@example.com");
    expect(logged).not.toContain("bad email");
  });
});

describe("runCheckout — camino feliz", () => {
  it("crea fuente, factura y cobro; activa la suscripción con el período nuevo", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");

    // Cobro con referencia = number de la invoice, recurrente, COP entero.
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(15_000_000); // 150.000 COP × 100
    expect(charge.currency ?? "COP").toBe("COP");
    expect(charge.recurrent).toBe(true);
    expect(charge.sourceId).toBe("src-1");
    // Número determinístico por cuenta+período (fix A2): el claim del
    // período es el UNIQUE(number), no una secuencia con retry random.
    expect(String(charge.reference)).toBe(checkoutInvoiceNumber("acc-1", "2026-12-11"));

    // Invoice pagada con la transacción del gateway.
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0]).toMatchObject({
      account_id: "acc-1",
      plan_id: "pro",
      amount_cop: 150_000,
      billing_interval: "monthly",
      status: "paid",
      gateway_transaction_id: "txn-1",
    });

    // Suscripción existente (trialing) → activa con el nuevo período.
    const subUpdate = state.updates.find((u) => u.table === "subscriptions");
    expect(subUpdate?.patch).toMatchObject({
      status: "active",
      plan_id: "pro",
      gateway_source_token: "src-1",
      gateway_customer_id: "owner@example.com",
      payment_provider: "wompi",
      cancel_at_period_end: false,
    });
    expect(subUpdate?.patch.current_period_end).toBeTruthy();
  });

  it("el monto sale de la tabla plans, NUNCA del cliente", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      plans: [
        {
          id: "pro",
          name: "Pro",
          price_cop_monthly: 150000,
          is_active: true,
        },
      ],
    });
    await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(state.invoices[0].amount_cop).toBe(150000);
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(15_000_000);
  });

  it("plan inactivo o desconocido → CheckoutError 404", async () => {
    const gw = makeGateway();
    const { db } = makeDb({ plans: [] });
    await expect(
      runCheckout({ ...BASE, db: db as never, gateway: gw as unknown as PaymentGateway }),
    ).rejects.toMatchObject({ name: "CheckoutError", status: 404 });
  });

  it("suscripción ya activa → CheckoutError 409 (no se doble-cobra)", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();
    state.subscriptions[0].status = "active";
    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(409);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("plan Free → CheckoutError 400 sin tocar el gateway", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      plans: [
        {
          id: "free",
          name: "Free",
          price_cop_monthly: 0,
          price_cop_yearly: 0,
          is_active: true,
          is_free: true,
        },
      ],
    });
    const err = await runCheckout({
      ...BASE,
      planId: "free",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(400);
    expect(gw.calls).toHaveLength(0);
    expect(state.invoices).toHaveLength(0);
  });

  it("suscripción Free active → permite upgrade a plan pago, persiste plan_id y activa el plan", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      plans: [
        {
          id: "free",
          name: "Free",
          price_cop_monthly: 0,
          price_cop_yearly: 0,
          is_active: true,
          is_free: true,
        },
        { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true, is_free: false },
      ],
    });
    state.subscriptions[0] = {
      ...state.subscriptions[0],
      plan_id: "free",
      status: "active",
      trial_ends_at: null,
    };
    const res = await runCheckout({
      ...BASE,
      planId: "pro",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0]).toMatchObject({
      plan_id: "pro",
      amount_cop: 150000,
      status: "paid",
    });
    const subUpdate = state.updates.find((u) => u.table === "subscriptions");
    expect(subUpdate?.patch).toMatchObject({
      status: "active",
      plan_id: "pro",
    });
    const charge = gw.calls.find((c) => c.name === "charge")!;
    expect((charge.args as Record<string, unknown>).amountInCents).toBe(15_000_000);
  });
});

describe("runCheckout — facturación anual (111)", () => {
  it("interval=yearly: cobra precio anual (11×), período +1 año, persiste billing_interval en invoice/suscripción", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();

    const res = await runCheckout({
      ...BASE,
      interval: "yearly",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    if (res.status === "approved") {
      expect(res.invoice).toMatchObject({
        amountCop: 1_650_000,
        periodStart: "2026-12-11",
        periodEnd: "2027-12-11",
        billingInterval: "yearly",
      });
    }
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(165_000_000); // 1.650.000 × 100
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 1_650_000,
      billing_interval: "yearly",
      period_start: "2026-12-11",
      period_end: "2027-12-11",
    });
    const subUpdate = state.updates.find((u) => u.table === "subscriptions");
    expect(subUpdate?.patch).toMatchObject({
      status: "active",
      plan_id: "pro",
      billing_interval: "yearly",
      current_period_start: "2026-12-11T12:00:00.000Z",
      current_period_end: "2027-12-11T12:00:00.000Z",
    });
  });

  it("sin interval (compatibilidad) usa monthly y período +1 mes", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();
    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 150_000,
      billing_interval: "monthly",
      period_end: "2027-01-11",
    });
    expect(
      state.updates.find((u) => u.table === "subscriptions")?.patch,
    ).toMatchObject({ billing_interval: "monthly" });
  });

  it("interval inválido → CheckoutError 400 sin tocar gateway ni DB", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();
    const err = await runCheckout({
      ...BASE,
      interval: "weekly" as never,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(400);
    expect(gw.calls).toHaveLength(0);
    expect(state.invoices).toHaveLength(0);
  });

  it("upgrade Free active con interval=yearly elige anual", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      plans: [
        {
          id: "free",
          name: "Free",
          price_cop_monthly: 0,
          price_cop_yearly: 0,
          is_active: true,
          is_free: true,
        },
        {
          id: "pro",
          name: "Pro",
          price_cop_monthly: 150000,
          price_cop_yearly: 1650000,
          is_active: true,
          is_free: false,
        },
      ],
    });
    state.subscriptions[0] = {
      ...state.subscriptions[0],
      plan_id: "free",
      status: "active",
      trial_ends_at: null,
    };
    const res = await runCheckout({
      ...BASE,
      planId: "pro",
      interval: "yearly",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(state.invoices[0]).toMatchObject({
      plan_id: "pro",
      amount_cop: 1_650_000,
      billing_interval: "yearly",
    });
    expect(
      state.updates.find((u) => u.table === "subscriptions")?.patch,
    ).toMatchObject({
      status: "active",
      plan_id: "pro",
      billing_interval: "yearly",
    });
  });

  it("reintento same-day actualiza billing_interval y período de la invoice existente", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          attempts: 1,
          failure_code: "DECLINED: saldo insuficiente",
          billing_interval: "monthly",
        }),
      ],
    });
    const res = await runCheckout({
      ...BASE,
      interval: "yearly",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 1_650_000,
      billing_interval: "yearly",
      period_end: "2027-12-11",
    });
  });

  it("3DS: persiste intervalo anual en la sesión y el resume ignora el body mensual", async () => {
    const pendingGw = makeGateway({
      createSource: () => ({
        id: "src-3ds-annual",
        type: "CARD",
        status: "pending",
        threeDsUrl: "https://3ds.test/challenge",
      }),
    });
    const { db, state } = makeDb();
    const res = await runCheckout({
      ...BASE,
      interval: "yearly",
      db: db as never,
      gateway: pendingGw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("three_ds_pending");
    expect(state.sessions[0]).toMatchObject({
      plan_id: "pro",
      billing_interval: "yearly",
    });

    const resumeGw = makeGateway();
    const resumeState = makeDb({
      sessions: [
        checkoutSession({
          id: "ses-annual",
          payment_source_id: "src-3ds-annual",
          billing_interval: "yearly",
        }),
      ],
    });
    const { cardToken: _drop, ...resumeArgs } = BASE;
    void _drop;
    const resumed = await runCheckout({
      ...resumeArgs,
      planId: "pro",
      interval: "monthly",
      checkoutSessionId: "ses-annual",
      db: resumeState.db as never,
      gateway: resumeGw as unknown as PaymentGateway,
    });
    expect(resumed.status).toBe("approved");
    if (resumed.status === "approved") {
      expect(resumed.invoice).toMatchObject({
        amountCop: 1_650_000,
        periodEnd: "2027-12-11",
        billingInterval: "yearly",
      });
    }
    const charge = resumeGw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(165_000_000);
    expect(resumeState.state.invoices[0]).toMatchObject({
      billing_interval: "yearly",
      period_end: "2027-12-11",
    });
  });
});

describe("runCheckout — 3D Secure con sesión server-side (C1)", () => {
  it("fuente PENDING → persiste la sesión ligada a la cuenta y devuelve checkoutSessionId", async () => {
    const gw = makeGateway({
      createSource: () => ({
        id: "src-3ds",
        type: "CARD",
        status: "pending",
        threeDsUrl: "https://3ds.test/challenge",
      }),
    });
    const { db, state } = makeDb();

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("three_ds_pending");
    if (res.status !== "three_ds_pending") return;
    expect(res.threeDsUrl).toBe("https://3ds.test/challenge");
    expect(res.checkoutSessionId).toBeTruthy();

    // La fuente pendiente queda persistida SERVER-SIDE, ligada a la cuenta.
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]).toMatchObject({
      account_id: "acc-1",
      plan_id: "pro",
      payment_source_id: "src-3ds",
      status: "pending",
    });
    expect(state.invoices).toHaveLength(0);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("RESUME con sesión de OTRA cuenta → 404 y CERO llamadas al gateway", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      sessions: [checkoutSession({ id: "ses-B", account_id: "acc-B" })],
    });

    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const err = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-B",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(404);
    // Ni polling de la fuente ajena, ni cobro: cero tráfico al gateway.
    expect(gw.calls.some((c) => c.name === "getSource")).toBe(false);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    expect(state.invoices).toHaveLength(0);
  });

  it("resume con sesión propia → cobra la fuente PERSISTIDA y cierra la sesión", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({ sessions: [checkoutSession()] });

    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const res = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(gw.calls.some((c) => c.name === "createSource")).toBe(false);
    // La fuente cobrada es la que el server persistió, no un id del cliente.
    expect(gw.calls.find((c) => c.name === "getSource")?.args).toBe("src-3ds");
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.sourceId).toBe("src-3ds");
    expect(state.invoices).toHaveLength(1);
    // Sesión cerrada: no se puede reanudar dos veces.
    expect(state.sessions[0].status).toBe("completed");
  });

  it("sesión expirada → 404, cero cobros", async () => {
    const gw = makeGateway();
    const { db } = makeDb({
      sessions: [checkoutSession({ expires_at: "2026-12-11T11:59:59Z" })],
    });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const err = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect((err as CheckoutError).status).toBe(404);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("sesión ya completada → 404 (no se reanuda dos veces)", async () => {
    const gw = makeGateway();
    const { db } = makeDb({ sessions: [checkoutSession({ status: "completed" })] });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const err = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect((err as CheckoutError).status).toBe(404);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("fuente reanudada con customer_email de OTRO perfil → 403, cero cobros", async () => {
    const gw = makeGateway({
      getSource: () => ({
        id: "src-3ds",
        type: "CARD",
        status: "available",
        customerEmail: "victim@otra-cuenta.com",
      }),
    });
    const { db, state } = makeDb({ sessions: [checkoutSession()] });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;

    const err = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect((err as CheckoutError).status).toBe(403);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    expect(state.invoices).toHaveLength(0);
  });

  it("createSource cuyo customer_email no es el del perfil que paga → 403", async () => {
    const gw = makeGateway({
      createSource: () => ({
        id: "src-x",
        type: "CARD",
        status: "available",
        customerEmail: "otro@example.com",
      }),
    });
    const { db, state } = makeDb();
    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect((err as CheckoutError).status).toBe(403);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    expect(state.invoices).toHaveLength(0);
  });

  it("resume usa el plan de la SESIÓN, no el planId que mande el body", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      sessions: [checkoutSession({ plan_id: "starter" })],
      plans: [
        { id: "starter", name: "Starter", price_cop_monthly: 90000, is_active: true },
        { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true },
      ],
    });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;

    const res = await runCheckout({
      ...resume,
      planId: "pro", // el cliente intenta cobrar/activar otro plan
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(9_000_000); // precio de starter
    expect(state.invoices[0].amount_cop).toBe(90000);
    // La suscripción activada lleva el plan de la SESIÓN (starter) —
    // NUNCA el del body (pro): cobrar Starter y activar Pro sería
    // regalar el plan caro (fix R1b-1).
    const subUpdate = state.updates.find((u) => u.table === "subscriptions");
    expect(subUpdate?.patch).toMatchObject({
      status: "active",
      plan_id: "starter",
    });
  });

  it("resume en cuenta legacy → INSERT de subscription con el plan de la sesión, no el del body", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      subscriptions: [], // cuenta legacy: la fila se crea al activar
      sessions: [checkoutSession({ plan_id: "starter" })],
      plans: [
        { id: "starter", name: "Starter", price_cop_monthly: 90000, is_active: true },
        { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true },
      ],
    });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;

    const res = await runCheckout({
      ...resume,
      planId: "pro", // el cliente intenta activar otro plan
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(state.insertedSubs).toHaveLength(1);
    expect(state.insertedSubs[0].plan_id).toBe("starter");
  });

  it("reanudar con fuente todavía PENDING → sigue three_ds_pending con la misma sesión", async () => {
    const gw = makeGateway({
      getSource: () => ({ id: "src-3ds", type: "CARD", status: "pending" }),
    });
    const { db, state } = makeDb({ sessions: [checkoutSession()] });
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const res = await runCheckout({
      ...resume,
      checkoutSessionId: "ses-1",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("three_ds_pending");
    if (res.status !== "three_ds_pending") return;
    expect(res.checkoutSessionId).toBe("ses-1");
    expect(state.invoices).toHaveLength(0);
    expect(state.sessions[0].status).toBe("pending");
  });
});

describe("runCheckout — cobro no aprobado", () => {
  it("DECLINED → invoice open con failure_code, suscripción intacta", async () => {
    const gw = makeGateway({
      charge: () => ({
        id: "txn-d",
        reference: "x",
        status: "declined",
        statusMessage: "Fondos insuficientes",
        amountInCents: 15_000_000,
        currency: "COP",
      }),
    });
    const { db, state } = makeDb();

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("declined");
    expect(state.invoices[0]).toMatchObject({ status: "open" });
    expect(state.invoices[0].failure_code).toContain("Fondos insuficientes");
    expect(state.subscriptions[0].status).toBe("trialing");
    expect(
      state.updates.some(
        (u) => u.table === "subscriptions" && u.patch.status === "active",
      ),
    ).toBe(false);
  });

  it("PENDING (p.ej. transferencia) → invoice open, el webhook cerrará el ciclo", async () => {
    const gw = makeGateway({
      charge: () => ({
        id: "txn-p",
        reference: "x",
        status: "pending",
        amountInCents: 15_000_000,
        currency: "COP",
      }),
    });
    const { db, state } = makeDb();
    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("pending");
    expect(state.invoices[0]).toMatchObject({
      status: "open",
      gateway_transaction_id: "txn-p",
    });
  });
});

describe("runCheckout — cuentas y numeración", () => {
  it("cuenta legacy sin suscripción → INSERT de suscripción activa al aprobar", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({ subscriptions: [] });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(state.insertedSubs).toHaveLength(1);
    expect(state.insertedSubs[0]).toMatchObject({
      account_id: "acc-1",
      plan_id: "pro",
      status: "active",
      payment_provider: "wompi",
      gateway_source_token: "src-1",
    });
    // La invoice queda ligada a la suscripción creada.
    expect(state.invoices[0].subscription_id).toBe(state.insertedSubs[0].id);
  });

  it("colisión de número (checkout concurrente) → el perdedor aborta ANTES de cobrar", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          // En curso: sin failure_code ni transacción todavía.
        }),
      ],
    });
    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(409);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    expect(state.invoices).toHaveLength(1);
  });

  it("sin cardToken ni checkoutSessionId → CheckoutError 400", async () => {
    const gw = makeGateway();
    const { db } = makeDb();
    const { cardToken: _drop, ...sinFuente } = BASE;
    void _drop;
    await expect(
      runCheckout({
        ...sinFuente,
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      }),
    ).rejects.toMatchObject({ name: "CheckoutError", status: 400 });
  });
});

describe("runCheckout — claim atómico del período (A2)", () => {
  it("dos runCheckout concurrentes (misma cuenta) → exactamente 1 cobro; el perdedor 409", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();
    const run = () =>
      runCheckout({
        ...BASE,
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      });

    const results = await Promise.allSettled([run(), run()]);

    // El dinero se mueve UNA sola vez: el claim es el INSERT de la
    // invoice con número determinístico (UNIQUE number), no el
    // read-then-act del guard de status.
    expect(gw.calls.filter((c) => c.name === "charge")).toHaveLength(1);
    expect(state.invoices).toHaveLength(1);

    const outcomes = results.map((r) =>
      r.status === "fulfilled"
        ? r.value.status
        : (r.reason as CheckoutError).status,
    );
    expect(outcomes).toContain("approved");
    expect(outcomes).toContain(409);
  });

  it("reintento tras rechazo → reusa la misma invoice con referencia -R2 (nunca una segunda factura)", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          gateway_transaction_id: "txn-old",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(state.invoices).toHaveLength(1);
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    // Misma referencia base que el cron de renovaciones: -R<n> por intento.
    expect(charge.reference).toBe(
      `${checkoutInvoiceNumber("acc-1", "2026-12-11")}-R2`,
    );
    expect(state.invoices[0].attempts).toBe(2);
    expect(res.status === "approved" && res.invoice.id).toBe("inv-prev");
  });

  it("dos reintentos concurrentes tras rechazo → exactamente 1 cobro (claim atómico del reintento)", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          attempts: 1,
          gateway_transaction_id: "txn-old",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });
    const run = () =>
      runCheckout({
        ...BASE,
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      });

    const results = await Promise.allSettled([run(), run()]);

    // Ambos leen la MISMA invoice rechazada (attempts=1). El UNIQUE del
    // INSERT ya no decide ganador acá (los dos la reusan): el claim es un
    // UPDATE condicional con attempts como token CAS + RETURNING. Solo el
    // ganador cobra; el perdedor aborta ANTES de createTransaction, así
    // no se emiten dos cobros con la misma referencia -R2.
    expect(gw.calls.filter((c) => c.name === "charge")).toHaveLength(1);
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0].attempts).toBe(2); // un solo incremento

    const outcomes = results.map((r) =>
      r.status === "fulfilled"
        ? r.value.status
        : (r.reason as CheckoutError).status,
    );
    expect(outcomes).toContain("approved");
    expect(outcomes).toContain(409);
  });

  it("cobro PENDING en curso (PSE/transferencia) → 409, no se doble-cobra", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [openInvoiceThisPeriod({ gateway_transaction_id: "txn-pse" })],
    });

    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect((err as CheckoutError).status).toBe(409);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    expect(state.invoices).toHaveLength(1);
  });

  it("INSERT de subscription fallido por índice único → invoice VOID + 409, nunca paid-sin-sub", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      subscriptions: [], // cuenta legacy: la fila se crea al activar
      subInsertError: {
        code: "23505",
        message:
          'duplicate key value violates unique constraint "subscriptions_one_active_per_account"',
      },
    });

    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(409);
    // La invoice NO queda paid huérfana (subscriptionId: ""): se anula.
    expect(state.invoices[0].status).toBe("void");
    expect(state.invoices[0].failure_code).toBeTruthy();
  });

  it("INSERT de subscription fallido por otro error → invoice VOID + 500", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      subscriptions: [],
      subInsertError: { code: "XX000", message: "boom" },
    });

    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect((err as CheckoutError).status).toBe(500);
    expect(state.invoices[0].status).toBe("void");
  });
});

describe("runCheckout — invoices open huérfanas (M4)", () => {
  it("3 intentos fallidos con tarjetas distintas + 1 aprobado → 1 paid y 3 void, cero open huérfanas", async () => {
    // Cada reintento en un día distinto genera un período (y número)
    // nuevos: sin el fix, cada día dejaba una invoice `open` que el
    // dunning jamás toma (su condición period_start ===
    // dateOnly(current_period_end) no matchea invoices nacidas en
    // checkout) → huérfanas visibles para siempre en /settings/billing.
    let cardN = 0;
    let chargeN = 0;
    const gw = makeGateway({
      createSource: () => {
        cardN += 1;
        return { id: `src-${cardN}`, type: "CARD", status: "available" };
      },
      charge: () => {
        chargeN += 1;
        return chargeN < 4
          ? {
              id: `txn-${chargeN}`,
              reference: "x",
              status: "declined",
              statusMessage: "Fondos insuficientes",
              amountInCents: 15_000_000,
              currency: "COP",
            }
          : {
              id: "txn-4",
              reference: "x",
              status: "approved",
              statusMessage: null,
              amountInCents: 15_000_000,
              currency: "COP",
            };
      },
    });
    const { db, state } = makeDb();

    for (const day of ["11", "12", "13", "14"]) {
      await runCheckout({
        ...BASE,
        cardToken: `tok_card_${day}`,
        now: new Date(`2026-12-${day}T12:00:00Z`),
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      });
    }

    expect(state.invoices).toHaveLength(4);
    const byStatus = (s: string) =>
      state.invoices.filter((i) => i.status === s);
    expect(byStatus("paid")).toHaveLength(1);
    expect(byStatus("void")).toHaveLength(3);
    // Cero huérfanas: ninguna open sobrevive al checkout successivo.
    expect(byStatus("open")).toHaveLength(0);
    // La única no-void es la del último intento (el aprobado).
    expect(byStatus("paid")[0].period_start).toBe("2026-12-14");
  });

  it("el void NO toca invoices de dunning SUB-<año>-<seq> — solo las nacidas en checkout (HIGH-2)", async () => {
    // Escenario del hallazgo: sub past_due con dunning en curso
    // (intento 1/4, invoice SUB-2026-000007 open). El usuario hace un
    // checkout con otra tarjeta → el void sin filtro mataba la invoice
    // de dunning; si la tarjeta nueva declinaba, A1 veía void y la sub
    // quedaba en stall PARA SIEMPRE (el cron ya no la tocaba).
    const dunning = openInvoiceThisPeriod({
      id: "inv-dunning",
      number: "SUB-2026-000007",
      period_start: "2026-12-01",
      period_end: "2027-01-01",
      attempts: 1,
      last_attempt_at: "2026-12-02T12:00:00Z",
      failure_code: "DECLINED: Fondos insuficientes",
      subscription_id: "sub-1",
    });
    const staleCheckout = openInvoiceThisPeriod({
      id: "inv-checkout-vieja",
      number: checkoutInvoiceNumber("acc-1", "2026-12-10"),
      period_start: "2026-12-10",
      period_end: "2027-01-10",
    });
    const gw = makeGateway({
      charge: () => ({
        id: "txn-d",
        reference: "x",
        status: "declined",
        statusMessage: "Fondos insuficientes",
        amountInCents: 15_000_000,
        currency: "COP",
      }),
    });
    const { db, state } = makeDb({ invoices: [dunning, staleCheckout] });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("declined");
    // La invoice de dunning SOBREVIVE abierta e intacta: el cron sigue
    // su curso (día 3 reintenta con -R3 sobre ella).
    const d = state.invoices.find((i) => i.id === "inv-dunning")!;
    expect(d.status).toBe("open");
    expect(d.failure_code).toBe("DECLINED: Fondos insuficientes");
    expect(d.attempts).toBe(1);
    // La checkout vieja sí se voidea (M4 sigue valiendo para SUB-ACC-*).
    const old = state.invoices.find((i) => i.id === "inv-checkout-vieja")!;
    expect(old.status).toBe("void");
  });

  it("webhook marca paid entre el SELECT y el UPDATE del void → la invoice queda PAID, no void (HIGH-1b)", async () => {
    // Escenario B: la invoice PSE del día anterior está open cuando el
    // checkout la lista para voidar; entre el SELECT y el UPDATE el
    // webhook de Wompi la marca paid (el PSE se acreditó). El UPDATE
    // del void DEBE ser condicional (status='open'): si es por solo id,
    // pisa el paid y el cliente paga dos veces.
    const stale = openInvoiceThisPeriod({
      id: "inv-pse",
      number: checkoutInvoiceNumber("acc-1", "2026-12-10"),
      period_start: "2026-12-10",
      period_end: "2027-01-10",
      gateway_transaction_id: "txn-pse",
      failure_code: null,
    });
    const gw = makeGateway();
    const { db, state } = makeDb({ invoices: [stale] });
    state.onInvoicesListSelect = () => {
      // El webhook concurrente acredita el PSE justo después del SELECT.
      const row = state.invoices.find((i) => i.id === "inv-pse")!;
      row.status = "paid";
      row.paid_at = "2026-12-11T11:59:59Z";
    };

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    const pse = state.invoices.find((i) => i.id === "inv-pse")!;
    // La carrera la gana el paid: el void no la pisa.
    expect(pse.status).toBe("paid");
    expect(pse.failure_code ?? null).toBeNull();
    // Y ningún update la volvió void.
    expect(
      state.updates.some(
        (u) => u.table === "billing_invoices" && u.patch.status === "void",
      ),
    ).toBe(false);
  });

  it("la invoice reutilizada por un reintento same-day NO se voidea a sí misma", async () => {
    // Camino retryable (23505 + failure_code): reusa la MISMA invoice
    // con referencia -R2; no hay insert fresco, así que nada se voidea.
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          gateway_transaction_id: "txn-old",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0].status).toBe("paid");
    // GAP-1: NINGÚN update sobre la invoice reutilizada lleva void —
    // el reintento no pasa por voidStaleOpenInvoices (no inserta).
    expect(
      state.updates.some(
        (u) => u.table === "billing_invoices" && u.patch.status === "void",
      ),
    ).toBe(false);
  });

  it("reintento same-day DECLINED → la invoice reutilizada permanece open, ningún void (GAP-1)", async () => {
    const gw = makeGateway({
      charge: () => ({
        id: "txn-d2",
        reference: "x",
        status: "declined",
        statusMessage: "Fondos insuficientes",
        amountInCents: 15_000_000,
        currency: "COP",
      }),
    });
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          gateway_transaction_id: "txn-old",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("declined");
    expect(state.invoices).toHaveLength(1);
    // Sigue open y reintentable por el dunning del cron: el ciclo no se
    // cierra en falso con un void.
    expect(state.invoices[0].status).toBe("open");
    expect(state.invoices[0].attempts).toBe(2);
    expect(
      state.updates.some(
        (u) => u.table === "billing_invoices" && u.patch.status === "void",
      ),
    ).toBe(false);
  });
});

describe("runCheckout — gateway.charge que LANZA (M1)", () => {
  it("charge que throwea → marca la invoice GATEWAY_ERROR y un reintento mismo día NO da 409 eterno", async () => {
    let attempt = 0;
    const gw = makeGateway({
      charge: () => {
        attempt += 1;
        if (attempt === 1) throw new Error("network down");
        return {
          id: "txn-2",
          reference: "x",
          status: "approved",
          statusMessage: null,
          amountInCents: 15_000_000,
          currency: "COP",
        };
      },
    });
    const { db, state } = makeDb();

    // Primer intento: charge lanza → la invoice (ya insertada open) debe
    // quedar con failure_code para que la rama retryable la tome.
    await expect(
      runCheckout({
        ...BASE,
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      }),
    ).rejects.toThrow();
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0].status).toBe("open");
    expect(state.invoices[0].failure_code).toBe("GATEWAY_ERROR");

    // Segundo intento el MISMO día: sin el failure_code chocaría 23505 →
    // existing open con failure_code null → !retryable → 409 eterno hasta
    // el próximo día UTC (self-DoS). Con el fix, reintenta y aprueba.
    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(gw.calls.filter((c) => c.name === "charge")).toHaveLength(2);
    expect(state.invoices).toHaveLength(1); // misma invoice reusada
  });
});

describe("runCheckout — UPDATEs que ignoraban error (M3)", () => {
  it("cobro aprobado + UPDATE de sub viva fallido → invoice VOID + 500", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      subUpdateError: { code: "XX000", message: "boom" },
    });

    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    // El cobro salió (aprobado) pero la activación falló: no se deja la
    // invoice paid con la sub sin activar — se anula y se surfacea 500.
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(500);
    expect(state.invoices[0].status).toBe("void");
    expect(gw.calls.filter((c) => c.name === "charge")).toHaveLength(1);
  });

  it("cobro aprobado + UPDATE invoice→paid fallido → igual approved y loguea severo", async () => {
    const errSpy = vi.spyOn(console, "error");
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoicePaidUpdateError: { code: "XX000", message: "boom" },
    });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    // El webhook cura por number; el cobro NO se revierte, así que sigue
    // approved — pero DEBE quedar un log de alta severidad.
    expect(res.status).toBe("approved");
    const loggedSevere = errSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("CRÍTICO")),
    );
    expect(loggedSevere).toBe(true);
    // La sub sí se activa (ese UPDATE no falla en este escenario).
    expect(state.subscriptions[0].status).toBe("active");
  });
});

describe("runCheckout — tope de reintentos same-day (L4)", () => {
  it("attempts >= MAX_CHARGE_ATTEMPTS → 409 con mensaje claro, sin cobrar de nuevo", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({
      invoices: [
        openInvoiceThisPeriod({
          attempts: MAX_CHARGE_ATTEMPTS, // ciclo agotado: 1 inicial + 3 reintentos
          gateway_transaction_id: "txn-old",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });

    const err = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(409);
    // getT resuelve al catálogo en en tests; el copy ES ("Alcanzaste el
    // límite de reintentos…") vive en es.json para los usuarios.
    expect((err as CheckoutError).message).toContain("retry limit");
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
    // El tope cierra del todo: no se incrementa attempts ni se reclama nada.
    expect(state.invoices[0].attempts).toBe(MAX_CHARGE_ATTEMPTS);
  });
});

/** Fake fiel para nextInvoiceNumber: aplica like/order/limit de verdad,
 *  soporta tanto la query vieja (order+limit, await directo) como la nueva
 *  (like+order+limit+maybeSingle). */
function seqDb(rows: Record<string, unknown>[]) {
  return {
    from: () => {
      let like: { col: string; re: RegExp } | null = null;
      let orderCol: string | null = null;
      let desc = false;
      let limitN: number | null = null;
      const run = () => {
        let out = rows.slice();
        if (like) {
          const { col, re } = like;
          out = out.filter((r) => re.test(String(r[col] ?? "")));
        }
        if (orderCol) {
          const c = orderCol;
          out.sort((a, b) => {
            const av = String(a[c] ?? "");
            const bv = String(b[c] ?? "");
            if (av === bv) return 0;
            return (av < bv ? -1 : 1) * (desc ? -1 : 1);
          });
        }
        if (limitN != null) out = out.slice(0, limitN);
        return out;
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        like: (c: string, p: string) => {
          like = { col: c, re: likeToRegex(p) };
          return builder;
        },
        order: (c: string, opts?: { ascending?: boolean }) => {
          orderCol = c;
          desc = opts?.ascending === false;
          return builder;
        },
        limit: (n: number) => {
          limitN = n;
          return builder;
        },
        maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
        then: (
          resolve: (r: {
            data: Record<string, unknown>[];
            error: null;
          }) => unknown,
        ) => Promise.resolve().then(() => resolve({ data: run(), error: null })),
      };
      return builder;
    },
  };
}

describe("nextInvoiceNumber — escaneo determinístico sin ventana truncada (M2)", () => {
  it("1000+ SUB-ACC-* recientes y una SUB-2026-000042 vieja → 000043, NO 000001", async () => {
    const rows: Record<string, unknown>[] = [];
    // 1001 invoices de checkout (SUB-ACC-*), todas más recientes que la
    // secuencial. La versión anterior (order created_at desc + limit 1000)
    // llenaba la ventana con estas y perdía la 000042 → reiniciaba en 000001.
    for (let i = 0; i < 1001; i++) {
      rows.push({
        number: `SUB-ACC-acc-${i}-20261231`,
        created_at: `2026-12-31T${String(i % 24).padStart(2, "0")}:00:00Z`,
      });
    }
    rows.push({ number: "SUB-2026-000042", created_at: "2026-01-01T00:00:00Z" });

    const db = seqDb(rows);
    await expect(
      nextInvoiceNumber(db as never, new Date("2026-06-01T12:00:00Z")),
    ).resolves.toBe("SUB-2026-000043");
  });

  it("toma el máx secuencial del año ignorando invoices de checkout (SUB-ACC-…)", async () => {
    const rows = [
      { number: "SUB-ACC-acc-9-20270110", created_at: "2027-01-10T00:00:00Z" },
      { number: "SUB-2027-000005", created_at: "2027-01-01T00:00:00Z" },
      { number: "SUB-2026-000999", created_at: "2026-12-31T00:00:00Z" },
      { number: "SUB-2027-000004", created_at: "2026-12-30T00:00:00Z" },
    ];
    const db = seqDb(rows);
    await expect(
      nextInvoiceNumber(db as never, new Date("2027-01-10T12:00:00Z")),
    ).resolves.toBe("SUB-2027-000006");
  });

  it("sin facturas secuenciales del año → arranca en 000001", async () => {
    const rows = [
      { number: "SUB-ACC-acc-1-20270110", created_at: "2027-01-10T00:00:00Z" },
    ];
    const db = seqDb(rows);
    await expect(
      nextInvoiceNumber(db as never, new Date("2027-01-10T12:00:00Z")),
    ).resolves.toBe("SUB-2027-000001");
  });
});
