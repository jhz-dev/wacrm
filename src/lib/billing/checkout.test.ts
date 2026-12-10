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
 *  - La invoice se crea ANTES del cobro (su `number` es la reference
 *    única — la idempotencia de Wompi ante duplicados es 422).
 *  - APPROVED → invoice paid + suscripción activa (o INSERT para
 *    cuentas legacy sin fila) + source token persistido.
 *  - DECLINED → invoice open con failure_code; nada se activa.
 *  - Suscripción ya `active` → CheckoutError 409.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CheckoutError, runCheckout } from "./checkout";
import type { PaymentGateway } from "./gateway";

function makeGateway(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { name: string; args: unknown }[] = [];
  const gw = {
    provider: "wompi",
    getAcceptance: vi.fn(async () => {
      calls.push({ name: "getAcceptance", args: undefined });
      return {
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        termsUrl: "t.pdf",
        habeasDataUrl: "h.pdf",
      };
    }),
    createSource: vi.fn(async (input: unknown) => {
      calls.push({ name: "createSource", args: input });
      if (overrides.createSource) {
        return (overrides.createSource as () => unknown)();
      }
      return {
        id: "src-1",
        type: "CARD",
        status: "available",
        lastFour: "4242",
      };
    }),
    getSource: vi.fn(async (id: unknown) => {
      calls.push({ name: "getSource", args: id });
      if (overrides.getSource) {
        return (overrides.getSource as () => unknown)();
      }
      return {
        id: String(id),
        type: "CARD",
        status: "available",
      };
    }),
    charge: vi.fn(async (input: unknown) => {
      calls.push({ name: "charge", args: input });
      if (overrides.charge) {
        return (overrides.charge as () => unknown)();
      }
      return {
        id: "txn-1",
        reference: (input as { reference: string }).reference,
        status: "approved",
        statusMessage: null,
        amountInCents: (input as { amountInCents: number }).amountInCents,
        currency: "COP",
      };
    }),
    getCharge: vi.fn(async () => {
      throw new Error("no usado en estos tests");
    }),
    calls,
  };
  return gw;
}

interface DbState {
  plans: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  invoices: Record<string, unknown>[];
  invoiceInsertFailsOnce: boolean;
  insertedSubs: Record<string, unknown>[];
  updates: { table: string; id: unknown; patch: Record<string, unknown> }[];
}

function makeDb(state: Partial<DbState> = {}) {
  const s: DbState = {
    plans: [
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1500000,
        modules: ["crm_ai", "collections", "scheduling"],
        max_agents: null,
        max_conversations_mo: null,
        is_active: true,
      },
    ],
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "starter",
        status: "trialing",
        trial_ends_at: "2026-12-30T00:00:00Z",
        current_period_start: "2026-12-10T00:00:00Z",
        current_period_end: "2026-12-30T00:00:00Z",
        cancel_at_period_end: false,
        payment_provider: "wompi",
        gateway_source_token: null,
        gateway_customer_id: null,
      },
    ],
    invoices: [],
    invoiceInsertFailsOnce: false,
    insertedSubs: [],
    updates: [],
    ...state,
  };
  let idCounter = 0;

  const db = {
    from(table: string) {
      const filters: [string, unknown][] = [];
      const matches = (rows: Record<string, unknown>[]) =>
        rows.filter((r) =>
          filters.every(([c, v]) =>
            Array.isArray(v) ? (v as unknown[]).includes(r[c]) : r[c] === v,
          ),
        );
      const builder: Record<string, unknown> = {
        select: (_cols?: unknown, _opts?: unknown) => builder,
        eq: (c: string, v: unknown) => {
          filters.push([c, v]);
          return builder;
        },
        in: (c: string, v: unknown) => {
          filters.push([c, v]);
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          if (table === "plans") {
            return { data: matches(s.plans)[0] ?? null, error: null };
          }
          if (table === "subscriptions") {
            return { data: matches(s.subscriptions)[0] ?? null, error: null };
          }
          return { data: null, error: null };
        },
        single: async () => {
          if (table === "billing_invoices") {
            // select().single() tras insert — devuelve la fila insertada.
            return { data: s.invoices.at(-1) ?? null, error: null };
          }
          return { data: null, error: null };
        },
        insert: (row: Record<string, unknown>) => {
          if (table === "billing_invoices") {
            if (s.invoiceInsertFailsOnce) {
              s.invoiceInsertFailsOnce = false;
              return {
                select: () => ({
                  single: async () => ({
                    data: null,
                    error: { code: "23505", message: "duplicate key value" },
                  }),
                }),
              };
            }
            idCounter += 1;
            const stored = { id: `inv-gen-${idCounter}`, ...row };
            s.invoices.push(stored);
            return {
              select: () => ({ single: async () => ({ data: stored, error: null }) }),
            };
          }
          if (table === "subscriptions") {
            idCounter += 1;
            const stored = { id: `sub-gen-${idCounter}`, ...row };
            s.subscriptions.push(stored);
            s.insertedSubs.push(stored);
            return {
              select: () => ({ single: async () => ({ data: stored, error: null }) }),
            };
          }
          throw new Error(`insert inesperado en ${table}`);
        },
        update: (patch: Record<string, unknown>) => ({
          eq: (c: string, id: unknown) => {
            s.updates.push({ table, id, patch });
            filters.push([c, id]);
            for (const row of matches(
              table === "billing_invoices" ? s.invoices : s.subscriptions,
            )) {
              Object.assign(row, patch);
            }
            return Promise.resolve({ error: null });
          },
        }),
      };
      return builder;
    },
  };
  return { db, state: s };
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
    expect(String(charge.reference)).toMatch(/^SUB-2026-\d{6}$/);

    // Invoice pagada con la transacción del gateway.
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0]).toMatchObject({
      account_id: "acc-1",
      amount_cop: 150_000,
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
});

describe("runCheckout — 3D Secure", () => {
  it("fuente PENDING → three_ds_pending sin factura ni cobro", async () => {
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

    expect(res).toMatchObject({
      status: "three_ds_pending",
      paymentSourceId: "src-3ds",
      threeDsUrl: "https://3ds.test/challenge",
    });
    expect(state.invoices).toHaveLength(0);
    expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("reanudar con paymentSourceId AVAILABLE → cobra y activa", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb();

    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const res = await runCheckout({
      ...resume,
      paymentSourceId: "src-3ds",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });

    expect(res.status).toBe("approved");
    expect(gw.calls.some((c) => c.name === "createSource")).toBe(false);
    expect(gw.calls.some((c) => c.name === "getSource")).toBe(true);
    expect(state.invoices).toHaveLength(1);
  });

  it("reanudar con fuente todavía PENDING → sigue three_ds_pending", async () => {
    const gw = makeGateway({
      getSource: () => ({ id: "src-3ds", type: "CARD", status: "pending" }),
    });
    const { db, state } = makeDb();
    const { cardToken: _drop, ...resume } = BASE;
    void _drop;
    const res = await runCheckout({
      ...resume,
      paymentSourceId: "src-3ds",
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("three_ds_pending");
    expect(state.invoices).toHaveLength(0);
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

  it("colisión de número de invoice → reintenta con otro número", async () => {
    const gw = makeGateway();
    const { db, state } = makeDb({ invoiceInsertFailsOnce: true });
    const res = await runCheckout({
      ...BASE,
      db: db as never,
      gateway: gw as unknown as PaymentGateway,
    });
    expect(res.status).toBe("approved");
    expect(state.invoices).toHaveLength(1);
    expect(String(state.invoices[0].number)).toMatch(/^SUB-2026-\d{6}$/);
  });

  it("sin cardToken ni paymentSourceId → CheckoutError 400", async () => {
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
