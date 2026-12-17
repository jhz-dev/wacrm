/**
 * Checkout con asientos (107): Business híbrido cobra base + asientos
 * extra, valida rango/ocupación, snapshotea seats en invoice/sesión y
 * conserva la cantidad en resume 3DS.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CheckoutError, runCheckout } from "./checkout";
import type { PaymentGateway } from "./gateway";
import {
  makeCheckoutDb,
  makeFakeGateway,
} from "./checkout-db.test-helper";

const BUSINESS_PLAN = {
  id: "business",
  name: "Business",
  price_cop_monthly: 249000,
  price_cop_yearly: 2739000,
  modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
  max_agents: null,
  max_conversations_mo: null,
  is_active: true,
  is_free: false,
  included_seats: 2,
  extra_seat_price_cop_monthly: 69000,
  extra_seat_price_cop_yearly: 759000,
};

const BASE = {
  accountId: "acc-1",
  planId: "business",
  customerEmail: "owner@example.com",
  cardToken: "tok_test_123",
  acceptanceToken: "tok-terms",
  acceptPersonalAuth: "tok-habeas",
  now: new Date("2026-12-11T12:00:00Z"),
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runCheckout — Business seats", () => {
  it("default 2 asientos: cobra el precio base e invoice/suscripción guardan seats=2", async () => {
    const gw = makeFakeGateway();
    const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });

    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(24_900_000); // 249.000 × 100
    expect(state.invoices[0]).toMatchObject({
      plan_id: "business",
      amount_cop: 249000,
      seats: 2,
    });
    expect(
      state.updates.find((u) => u.table === "subscriptions")?.patch,
    ).toMatchObject({ plan_id: "business", seats: 2, status: "active" });
  });

  it("3 asientos: base 249.000 + 69.000 extra = 318.000 COP", async () => {
    const gw = makeFakeGateway();
    const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });

    const res = await runCheckout({
      ...BASE,
      seats: 3,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    if (res.status === "approved") {
      expect(res.invoice.amountCop).toBe(318000);
      expect(res.invoice.seats).toBe(3);
    }
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(31_800_000);
    expect(state.invoices[0]).toMatchObject({ amount_cop: 318000, seats: 3 });
    expect(
      state.updates.find((u) => u.table === "subscriptions")?.patch,
    ).toMatchObject({ seats: 3 });
  });

  it("rechaza asientos inválidos (1, 101, decimal) sin tocar el gateway", async () => {
    for (const seats of [1, 101, 2.5]) {
      const gw = makeFakeGateway();
      const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });
      const err = await runCheckout({
        ...BASE,
        seats,
        db: db as never,
        gateway: gw as unknown as PaymentGateway,
      }).catch((e) => e);
      expect(err).toBeInstanceOf(CheckoutError);
      expect((err as CheckoutError).status).toBe(400);
      expect(gw.calls).toHaveLength(0);
      expect(state.invoices).toHaveLength(0);
    }
  });

  it("rechaza seats < ocupación actual (miembros + invitaciones pendientes vigentes)", async () => {
    const gw = makeFakeGateway();
    const { db, state } = makeCheckoutDb({
      plans: [BUSINESS_PLAN],
      profiles: [
        { id: "p-1", account_id: "acc-1", user_id: "u-1" },
        { id: "p-2", account_id: "acc-1", user_id: "u-2" },
      ],
      account_invitations: [
        {
          id: "inv-1",
          account_id: "acc-1",
          accepted_at: null,
          expires_at: "2026-12-20T00:00:00Z",
        },
        {
          // expirada: no cuenta
          id: "inv-old",
          account_id: "acc-1",
          accepted_at: null,
          expires_at: "2026-12-01T00:00:00Z",
        },
      ],
    });

    const err = await runCheckout({
      ...BASE,
      seats: 2,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(400);
    expect(gw.calls).toHaveLength(0);

    const ok = await runCheckout({
      ...BASE,
      seats: 3,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(ok.status).toBe("approved");
    expect(state.invoices[0]).toMatchObject({ seats: 3, amount_cop: 318000 });
  });

  it("3DS: persiste seats en checkout_sessions y el resume usa los de la sesión", async () => {
    const pendingGw = makeFakeGateway({
      createSource: () => ({
        id: "src-3ds",
        type: "CARD",
        status: "pending",
        threeDsUrl: "https://3ds.test/challenge",
      }),
    });
    const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });
    const res = await runCheckout({
      ...BASE,
      seats: 4,
      db: db as never,
      gateway: pendingGw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("three_ds_pending");
    expect(state.sessions[0]).toMatchObject({
      plan_id: "business",
      seats: 4,
      status: "pending",
    });
    expect(state.invoices).toHaveLength(0);

    // Resume con sesión de 3 asientos y body pidiendo 2: manda la sesión.
    const resumeGw = makeFakeGateway();
    const resumeState = makeCheckoutDb({
      plans: [BUSINESS_PLAN],
      sessions: [
        {
          id: "ses-1",
          account_id: "acc-1",
          plan_id: "business",
          payment_source_id: "src-3ds",
          status: "pending",
          expires_at: "2026-12-11T13:00:00Z",
          seats: 3,
        },
      ],
    });
    const { cardToken: _drop, ...resumeArgs } = BASE;
    void _drop;
    const resumed = await runCheckout({
      ...resumeArgs,
      planId: "business",
      seats: 2,
      checkoutSessionId: "ses-1",
      db: resumeState.db as never,
      gateway: resumeGw as unknown as PaymentGateway,
    });
    expect(resumed.status).toBe("approved");
    const charge = resumeGw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(31_800_000);
    expect(resumeState.state.invoices[0]).toMatchObject({
      seats: 3,
      amount_cop: 318000,
    });
  });

  it("anual Business: 3 asientos = 2.739.000 base + 759.000 extra = 3.498.000 COP", async () => {
    const gw = makeFakeGateway();
    const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });

    const res = await runCheckout({
      ...BASE,
      seats: 3,
      interval: "yearly",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    if (res.status === "approved") {
      expect(res.invoice).toMatchObject({
        amountCop: 3498000,
        seats: 3,
        billingInterval: "yearly",
        periodEnd: "2027-12-11",
      });
    }
    const charge = gw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(349_800_000);
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 3498000,
      seats: 3,
      billing_interval: "yearly",
    });
    expect(
      state.updates.find((u) => u.table === "subscriptions")?.patch,
    ).toMatchObject({ seats: 3, billing_interval: "yearly" });
  });

  it("3DS anual: persiste billing_interval en la sesión y el resume ignora el body mensual", async () => {
    const pendingGw = makeFakeGateway({
      createSource: () => ({
        id: "src-3ds-annual",
        type: "CARD",
        status: "pending",
        threeDsUrl: "https://3ds.test/challenge",
      }),
    });
    const { db, state } = makeCheckoutDb({ plans: [BUSINESS_PLAN] });
    const res = await runCheckout({
      ...BASE,
      seats: 3,
      interval: "yearly",
      db: db as never,
      gateway: pendingGw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("three_ds_pending");
    expect(state.sessions[0]).toMatchObject({
      seats: 3,
      billing_interval: "yearly",
    });

    const resumeGw = makeFakeGateway();
    const resumeState = makeCheckoutDb({
      plans: [BUSINESS_PLAN],
      sessions: [
        {
          id: "ses-annual",
          account_id: "acc-1",
          plan_id: "business",
          payment_source_id: "src-3ds-annual",
          status: "pending",
          expires_at: "2026-12-11T13:00:00Z",
          seats: 3,
          billing_interval: "yearly",
        },
      ],
    });
    const { cardToken: _drop, ...resumeArgs } = BASE;
    void _drop;
    const resumed = await runCheckout({
      ...resumeArgs,
      planId: "business",
      seats: 2,
      interval: "monthly",
      checkoutSessionId: "ses-annual",
      db: resumeState.db as never,
      gateway: resumeGw as unknown as PaymentGateway,
    });
    expect(resumed.status).toBe("approved");
    const charge = resumeGw.calls.find((c) => c.name === "charge")!
      .args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(349_800_000);
    expect(resumeState.state.invoices[0]).toMatchObject({
      seats: 3,
      amount_cop: 3498000,
      billing_interval: "yearly",
      period_end: "2027-12-11",
    });
  });

  it("plan fijo (Pro) rechaza seats > 1", async () => {
    const gw = makeFakeGateway();
    const { db } = makeCheckoutDb();
    const err = await runCheckout({
      ...BASE,
      planId: "pro",
      seats: 2,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CheckoutError);
    expect((err as CheckoutError).status).toBe(400);
    expect(gw.calls).toHaveLength(0);
  });
});
