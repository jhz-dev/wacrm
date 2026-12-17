import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import enMessages from "../../../messages/en.json";
import { CheckoutError } from "./checkout";
import { addOneMonthUtc, runAddonCheckout } from "./addon-checkout";
import type { PaymentGateway } from "./gateway";
import { WompiApiError } from "@/lib/wompi/client";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

type Row = Record<string, unknown>;

interface FakeTables {
  subscriptions: Row[];
  plans: Row[];
  ai_addon_packs: Row[];
  ai_addon_purchases: Row[];
  billing_invoices: Row[];
}

const NOW = new Date("2026-12-11T12:00:00Z");
const BASE_ARGS = {
  accountId: "acc-1",
  packId: "ai_conv_10",
  customerEmail: "owner@example.com",
  cardToken: "tok_test_1",
  acceptanceToken: "tok-terms",
  acceptPersonalAuth: "tok-habeas",
  now: NOW,
};

function makeDb(overrides: Partial<FakeTables> = {}, paymentNow: Date = NOW) {
  const tables: FakeTables = {
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "starter",
        status: "active",
        trial_ends_at: null,
        current_period_start: "2026-12-01T00:00:00Z",
        current_period_end: "2027-01-01T00:00:00Z",
      },
    ],
    plans: [
      {
        id: "starter",
        name: "Starter",
        modules: ["crm_ai", "collections"],
        ai_conversations_mo: 30,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
        allow_ai_packs: true,
      },
    ],
    ai_addon_packs: [
      {
        id: "ai_conv_10",
        name: "Paquete de 10 conversaciones IA",
        description: null,
        metric: "ai_conversations",
        quantity: 10,
        price_cop: 30000,
        is_active: true,
        sort_order: 1,
      },
    ],
    ai_addon_purchases: [],
    billing_invoices: [],
    ...overrides,
  };
  const rpcCalls: { fn: string; params: Record<string, unknown> }[] = [];
  let seq = 0;

  type Op = "select" | "insert" | "update";
  function from(table: keyof FakeTables) {
    const filters: { col: string; val: unknown; op: "eq" | "in" | "gt" }[] = [];
    const orderSpecs: { col: string; asc: boolean }[] = [];
    let limit: number | null = null;
    let op: Op = "select";
    let insertRow: Row | null = null;
    let patch: Row = {};

    const match = (row: Row) =>
      filters.every((f) => {
        const v = row[f.col];
        if (f.op === "in") return (f.val as unknown[]).includes(v);
        if (f.op === "gt") {
          if (typeof v === "number" && typeof f.val === "number") return v > f.val;
          return String(v ?? "") > String(f.val ?? "");
        }
        return v === f.val;
      });

    const execute = (): { data: Row[] | null; error: { code?: string; message: string } | null } => {
      const rows = tables[table];
      if (op === "insert" && insertRow) {
        const row = { ...insertRow };
        if (!row.id) {
          seq += 1;
          row.id = `gen-${seq}`;
        }
        if (table === "billing_invoices") {
          if (rows.some((r) => r.number === row.number)) {
            return {
              data: null,
              error: { code: "23505", message: "duplicate number" },
            };
          }
        }
        if (table === "ai_addon_purchases") {
          if (
            row.status === "pending" &&
            rows.some(
              (r) =>
                r.account_id === row.account_id &&
                r.pack_id === row.pack_id &&
                r.status === "pending",
            )
          ) {
            return {
              data: null,
              error: { code: "23505", message: "duplicate pending" },
            };
          }
          if (rows.some((r) => r.gateway_reference === row.gateway_reference)) {
            return {
              data: null,
              error: { code: "23505", message: "duplicate reference" },
            };
          }
        }
        rows.push(row);
        return { data: [structuredClone(row)], error: null };
      }
      const matched = rows.filter(match);
      if (op === "update") {
        for (const r of matched) Object.assign(r, structuredClone(patch));
        return { data: matched.map((r) => structuredClone(r)), error: null };
      }
      if (orderSpecs.length > 0) {
        matched.sort((a, b) => {
          for (const spec of orderSpecs) {
            const av = a[spec.col];
            const bv = b[spec.col];
            if (av === bv) continue;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            const cmp = String(av) < String(bv) ? -1 : 1;
            return spec.asc ? cmp : -cmp;
          }
          return 0;
        });
      }
      const limited = limit === null ? matched : matched.slice(0, limit);
      return { data: limited.map((r) => structuredClone(r)), error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push({ col, val, op: "eq" });
        return builder;
      },
      in: (col: string, val: unknown[]) => {
        filters.push({ col, val, op: "in" });
        return builder;
      },
      gt: (col: string, val: unknown) => {
        filters.push({ col, val, op: "gt" });
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderSpecs.push({ col, asc: opts?.ascending ?? true });
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        return builder;
      },
      insert: (row: Row) => {
        op = "insert";
        insertRow = row;
        return builder;
      },
      update: (p: Row) => {
        op = "update";
        patch = p;
        return builder;
      },
      maybeSingle: async () => {
        const res = execute();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      single: async () => {
        const res = execute();
        return { data: res.data?.[0] ?? null, error: res.error };
      },
      then: (resolve: (r: unknown) => unknown) =>
        Promise.resolve().then(() => resolve(execute())),
    };
    return builder;
  }

  const db = {
    from,
    rpc: async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      if (fn === "grant_ai_addon_purchase") {
        const purchase = tables.ai_addon_purchases.find(
          (p) => p.id === params.p_purchase_id && p.account_id === params.p_account_id,
        );
        if (purchase && purchase.status === "pending") {
          purchase.status = "paid";
          purchase.remaining = purchase.quantity;
          purchase.paid_at = paymentNow.toISOString();
          purchase.expires_at = addOneMonthUtc(paymentNow).toISOString();
          purchase.gateway_transaction_id = params.p_gateway_transaction_id;
          return { data: true, error: null };
        }
        return { data: false, error: null };
      }
      return { data: null, error: null };
    },
  };

  return { db, tables, rpcCalls };
}

type GatewayOverrides = {
  createSource?: () => Promise<unknown> | unknown;
  getSource?: (id: unknown) => Promise<unknown> | unknown;
  charge?: (input: Record<string, unknown>) => Promise<unknown> | unknown;
};

function makeGateway(overrides: GatewayOverrides = {}) {
  const calls: { name: string; args: unknown }[] = [];
  const gateway: PaymentGateway = {
    provider: "wompi",
    async getAcceptance() {
      return {
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        termsUrl: "t.pdf",
        habeasDataUrl: "h.pdf",
      };
    },
    async createSource(input) {
      calls.push({ name: "createSource", args: input });
      if (overrides.createSource) return (await overrides.createSource()) as never;
      return {
        id: "src-1",
        type: "CARD",
        status: "available",
        customerEmail: input.customerEmail,
      };
    },
    async getSource(id) {
      calls.push({ name: "getSource", args: id });
      if (overrides.getSource) return (await overrides.getSource(id)) as never;
      return {
        id: String(id),
        type: "CARD",
        status: "available",
        customerEmail: "owner@example.com",
      };
    },
    async charge(input) {
      calls.push({ name: "charge", args: input });
      if (overrides.charge) return (await overrides.charge(input)) as never;
      return {
        id: "txn-add-1",
        reference: input.reference,
        status: "approved",
        statusMessage: null,
        amountInCents: input.amountInCents,
        currency: "COP",
      };
    },
    async getCharge() {
      throw new Error("not used");
    },
  };
  return { gateway, calls };
}

const copy = enMessages.Billing.checkoutErrors;

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("runAddonCheckout — compra aprobada", () => {
  it("crea fuente, purchase pending→paid, invoice ADD-<id> paid, cobra one-time y llama al grant", async () => {
    const { db, tables, rpcCalls } = makeDb();
    const { gateway, calls } = makeGateway();

    const res = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway,
    });

    expect(res.status).toBe("approved");
    if (res.status !== "approved") return;
    expect(res.purchase).toMatchObject({
      pack_id: "ai_conv_10",
      quantity: 10,
      amount_cop: 30000,
      period: "2026-12-01",
      expires_at: "2027-01-11T12:00:00.000Z",
      status: "paid",
      remaining: 10,
      gateway_transaction_id: "txn-add-1",
    });

    // Monto/cantidad desde DB; recurrente false; descripción del pack.
    const charge = calls.find((c) => c.name === "charge")!.args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(3_000_000);
    expect(charge.recurrent).toBe(false);
    expect(charge.description).toBe("Paquete de 10 conversaciones IA");
    expect(charge.sourceId).toBe("src-1");
    expect(String(charge.reference)).toMatch(/^ADD-/);

    const purchase = tables.ai_addon_purchases[0];
    expect(purchase).toMatchObject({
      account_id: "acc-1",
      status: "paid",
      remaining: 10,
      quantity: 10,
      amount_cop: 30000,
      period: "2026-12-01",
      expires_at: "2027-01-11T12:00:00.000Z",
      gateway_reference: `ADD-${purchase.id}`,
    });

    const invoice = tables.billing_invoices[0];
    expect(invoice).toMatchObject({
      account_id: "acc-1",
      subscription_id: "sub-1",
      number: `ADD-${purchase.id}`,
      amount_cop: 30000,
      status: "paid",
      period_start: "2026-12-01",
      period_end: "2027-01-01",
      gateway_transaction_id: "txn-add-1",
    });
    expect(purchase.invoice_id).toBe(invoice.id);
    expect(rpcCalls).toEqual([
      {
        fn: "grant_ai_addon_purchase",
        params: {
          p_purchase_id: purchase.id,
          p_account_id: "acc-1",
          p_gateway_transaction_id: "txn-add-1",
        },
      },
    ]);
    // No toca la suscripción.
    expect(tables.subscriptions[0]).toMatchObject({
      id: "sub-1",
      plan_id: "starter",
      status: "active",
    });
  });

  it("precio y cantidad salen de ai_addon_packs (no de un precio hardcodeado)", async () => {
    const { db, tables } = makeDb({
      ai_addon_packs: [
        {
          id: "ai_conv_10",
          name: "Pack cambiado",
          description: null,
          metric: "ai_conversations",
          quantity: 15,
          price_cop: 45000,
          is_active: true,
          sort_order: 1,
        },
      ],
    });
    const { gateway, calls } = makeGateway();
    const res = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway,
    });
    expect(res.status).toBe("approved");
    expect(tables.billing_invoices[0].amount_cop).toBe(45000);
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      quantity: 15,
      amount_cop: 45000,
    });
    const charge = calls.find((c) => c.name === "charge")!.args as Record<string, unknown>;
    expect(charge.amountInCents).toBe(4_500_000);
  });

  it("pack inactivo/inexistente → 404 packNotFound sin llamar al gateway", async () => {
    const { db } = makeDb({
      ai_addon_packs: [
        {
          id: "ai_conv_10",
          name: "Viejo",
          description: null,
          metric: "ai_conversations",
          quantity: 10,
          price_cop: 30000,
          is_active: false,
          sort_order: 1,
        },
      ],
    });
    const { gateway, calls } = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: db as never, gateway }),
    ).rejects.toMatchObject({
      name: "CheckoutError",
      status: 404,
      message: copy.packNotFound,
    });
    expect(calls).toHaveLength(0);
  });
});

describe("runAddonCheckout — elegibilidad", () => {
  it("Business/unlimited → 409 addonNotApplicable sin gateway", async () => {
    const { db, tables } = makeDb({
      plans: [
        {
          id: "business",
          name: "Business",
          modules: ["crm_ai"],
          ai_conversations_mo: null,
          ai_messages_mo: 10000,
          ai_max_per_conversation: 10,
          allow_ai_packs: false,
        },
      ],
    });
    tables.subscriptions[0] = {
      ...tables.subscriptions[0],
      plan_id: "business",
    };
    const { gateway, calls } = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: db as never, gateway }),
    ).rejects.toMatchObject({
      status: 409,
      message: copy.addonNotApplicable,
    });
    expect(calls).toHaveLength(0);
  });

  it("Free / allow_ai_packs false → 409 addonNotAllowedForPlan sin gateway", async () => {
    const { db, tables } = makeDb({
      plans: [
        {
          id: "free",
          name: "Free",
          modules: ["crm_ai"],
          ai_conversations_mo: 5,
          ai_messages_mo: null,
          ai_max_per_conversation: 10,
          allow_ai_packs: false,
        },
      ],
    });
    tables.subscriptions[0] = { ...tables.subscriptions[0], plan_id: "free" };
    const { gateway, calls } = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: db as never, gateway }),
    ).rejects.toMatchObject({
      status: 409,
      message: copy.addonNotAllowedForPlan,
    });
    expect(calls).toHaveLength(0);
  });

  it("past_due / trial vencido → 409 subscriptionNotActive sin gateway", async () => {
    const pastDue = makeDb();
    pastDue.tables.subscriptions[0] = {
      ...pastDue.tables.subscriptions[0],
      status: "past_due",
    };
    const g1 = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: pastDue.db as never, gateway: g1.gateway }),
    ).rejects.toMatchObject({ status: 409, message: copy.subscriptionNotActive });
    expect(g1.calls).toHaveLength(0);

    const expired = makeDb();
    expired.tables.subscriptions[0] = {
      ...expired.tables.subscriptions[0],
      status: "trialing",
      trial_ends_at: "2026-12-10T00:00:00Z",
    };
    const g2 = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: expired.db as never, gateway: g2.gateway }),
    ).rejects.toMatchObject({ status: 409, message: copy.subscriptionNotActive });
    expect(g2.calls).toHaveLength(0);
  });

  it("flag ai_addon_packs_enabled=false → 409 addonPacksDisabled sin gateway", async () => {
    __setFeatureFlagForTests("ai_addon_packs_enabled", false);
    const { db } = makeDb();
    const { gateway, calls } = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: db as never, gateway }),
    ).rejects.toMatchObject({ status: 409, message: copy.addonPacksDisabled });
    expect(calls).toHaveLength(0);
  });

  it("sin medio de pago o sin aceptación → 400", async () => {
    const { db } = makeDb();
    const { gateway } = makeGateway();
    const { cardToken: _drop, ...noCard } = BASE_ARGS;
    void _drop;
    await expect(
      runAddonCheckout({ ...noCard, db: db as never, gateway }),
    ).rejects.toMatchObject({ status: 400, message: copy.needPaymentMethod });
    await expect(
      runAddonCheckout({
        ...BASE_ARGS,
        acceptanceToken: "",
        db: db as never,
        gateway,
      }),
    ).rejects.toMatchObject({ status: 400, message: copy.needAcceptance });
  });
});

describe("addOneMonthUtc — Postgres interval '1 month' semantics", () => {
  it("clamps end-of-month dates instead of rolling into the next month", () => {
    expect(addOneMonthUtc(new Date("2026-01-31T12:30:45.123Z")).toISOString()).toBe(
      "2026-02-28T12:30:45.123Z",
    );
    expect(addOneMonthUtc(new Date("2028-01-31T00:00:00.000Z")).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    expect(addOneMonthUtc(new Date("2026-03-31T23:59:59.000Z")).toISOString()).toBe(
      "2026-04-30T23:59:59.000Z",
    );
    expect(addOneMonthUtc(new Date("2026-12-31T10:00:00.000Z")).toISOString()).toBe(
      "2027-01-31T10:00:00.000Z",
    );
  });

  it("purchase on Jan 31 gets a Feb 28 expiry placeholder and approved snapshot", async () => {
    const jan31 = new Date("2026-01-31T12:00:00Z");
    const { db, tables } = makeDb({}, jan31);
    const { gateway } = makeGateway();
    const res = await runAddonCheckout({
      ...BASE_ARGS,
      now: jan31,
      db: db as never,
      gateway,
    });
    expect(res.status).toBe("approved");
    if (res.status !== "approved") return;
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      period: "2026-01-01",
      expires_at: "2026-02-28T12:00:00.000Z",
    });
    expect(res.purchase.expires_at).toBe("2026-02-28T12:00:00.000Z");
  });

  it("delayed payment across the pending placeholder resets expiry from paid time", async () => {
    const { db, tables } = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-delayed",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-11-01",
          expires_at: "2026-12-01T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-delayed",
          gateway_reference: "ADD-pur-delayed",
          invoice_id: null,
          session_expires_at: "2026-12-11T13:00:00Z",
        },
      ],
    });
    const { gateway } = makeGateway();
    const res = await runAddonCheckout({
      accountId: "acc-1",
      purchaseId: "pur-delayed",
      customerEmail: "owner@example.com",
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      now: NOW,
      db: db as never,
      gateway,
    });
    expect(res.status).toBe("approved");
    if (res.status !== "approved") return;
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      status: "paid",
      paid_at: NOW.toISOString(),
      expires_at: "2027-01-11T12:00:00.000Z",
    });
    expect(res.purchase.expires_at).toBe("2027-01-11T12:00:00.000Z");
  });
});

describe("runAddonCheckout — pending único / 3DS / resume", () => {
  it("pending vigente para el mismo pack → 409 purchaseInProgress sin gateway", async () => {
    const { db } = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-existing",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-12-01",
          expires_at: "2027-01-01T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-old",
          gateway_reference: "ADD-pur-existing",
          invoice_id: null,
          session_expires_at: "2026-12-11T13:00:00Z",
        },
      ],
    });
    const { gateway, calls } = makeGateway();
    await expect(
      runAddonCheckout({ ...BASE_ARGS, db: db as never, gateway }),
    ).rejects.toMatchObject({ status: 409, message: copy.purchaseInProgress });
    expect(calls).toHaveLength(0);
  });

  it("3DS: fuente PENDING persiste purchase pending con payment_source_id y devuelve purchaseId", async () => {
    const { db, tables } = makeDb();
    const { gateway, calls } = makeGateway({
      createSource: () => ({
        id: "src-3ds",
        type: "CARD",
        status: "pending",
        threeDsUrl: "https://3ds.test/challenge",
        customerEmail: "owner@example.com",
      }),
    });
    const res = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway,
    });
    expect(res).toMatchObject({
      status: "three_ds_pending",
      threeDsUrl: "https://3ds.test/challenge",
    });
    if (res.status !== "three_ds_pending") return;
    expect(res.purchaseId).toBeTruthy();
    expect(tables.ai_addon_purchases).toHaveLength(1);
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      id: res.purchaseId,
      account_id: "acc-1",
      pack_id: "ai_conv_10",
      status: "pending",
      remaining: 0,
      payment_source_id: "src-3ds",
      gateway_reference: `ADD-${res.purchaseId}`,
      invoice_id: null,
    });
    expect(tables.billing_invoices).toHaveLength(0);
    expect(calls.some((c) => c.name === "charge")).toBe(false);
  });

  it("resume 3DS cobra la fuente persistida (getSource) y no createSource", async () => {
    const { db, tables, rpcCalls } = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-3ds",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-12-01",
          expires_at: "2026-12-31T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-3ds",
          gateway_reference: "ADD-pur-3ds",
          gateway_transaction_id: null,
          invoice_id: null,
          session_expires_at: "2026-12-11T13:00:00Z",
        },
      ],
    });
    const { gateway, calls } = makeGateway();
    const res = await runAddonCheckout({
      accountId: "acc-1",
      purchaseId: "pur-3ds",
      customerEmail: "owner@example.com",
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      now: NOW,
      db: db as never,
      gateway,
    });
    expect(res.status).toBe("approved");
    if (res.status !== "approved") return;
    expect(calls.some((c) => c.name === "createSource")).toBe(false);
    expect(calls.find((c) => c.name === "getSource")).toBeTruthy();
    const charge = calls.find((c) => c.name === "charge")!.args as Record<string, unknown>;
    expect(charge.sourceId).toBe("src-3ds");
    expect(charge.reference).toBe("ADD-pur-3ds");
    expect(calls.find((c) => c.name === "charge")!.args).toMatchObject({
      amountInCents: 3_000_000,
      recurrent: false,
    });
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      status: "paid",
      remaining: 10,
      expires_at: "2027-01-11T12:00:00.000Z",
      gateway_transaction_id: "txn-add-1",
    });
    expect(res.purchase?.expires_at).toBe("2027-01-11T12:00:00.000Z");
    expect(tables.billing_invoices[0]).toMatchObject({
      number: "ADD-pur-3ds",
      status: "paid",
    });
    expect(rpcCalls[0].fn).toBe("grant_ai_addon_purchase");
  });

  it("resume de purchase ajena o vencida → 404 purchaseNotFound sin tocar gateway", async () => {
    const foreign = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-other",
          account_id: "acc-B",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-12-01",
          expires_at: "2027-01-01T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-3ds",
          gateway_reference: "ADD-pur-other",
          invoice_id: null,
          session_expires_at: "2026-12-11T13:00:00Z",
        },
      ],
    });
    const g1 = makeGateway();
    await expect(
      runAddonCheckout({
        accountId: "acc-1",
        purchaseId: "pur-other",
        customerEmail: "owner@example.com",
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        now: NOW,
        db: foreign.db as never,
        gateway: g1.gateway,
      }),
    ).rejects.toMatchObject({ status: 404, message: copy.purchaseNotFound });
    expect(g1.calls).toHaveLength(0);

    const expired = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-old",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-12-01",
          expires_at: "2027-01-01T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-3ds",
          gateway_reference: "ADD-pur-old",
          invoice_id: null,
          session_expires_at: "2026-12-11T11:00:00Z",
        },
      ],
    });
    const g2 = makeGateway();
    await expect(
      runAddonCheckout({
        accountId: "acc-1",
        purchaseId: "pur-old",
        customerEmail: "owner@example.com",
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        now: NOW,
        db: expired.db as never,
        gateway: g2.gateway,
      }),
    ).rejects.toMatchObject({ status: 404, message: copy.purchaseNotFound });
    expect(g2.calls).toHaveLength(0);
  });

  it("resume con email de fuente distinto → 403 sourceEmailMismatch sin cobrar", async () => {
    const { db } = makeDb({
      ai_addon_purchases: [
        {
          id: "pur-3ds",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          amount_cop: 30000,
          period: "2026-12-01",
          expires_at: "2027-01-01T00:00:00Z",
          status: "pending",
          remaining: 0,
          payment_source_id: "src-3ds",
          gateway_reference: "ADD-pur-3ds",
          invoice_id: null,
          session_expires_at: "2026-12-11T13:00:00Z",
        },
      ],
    });
    const { gateway, calls } = makeGateway({
      getSource: () => ({
        id: "src-3ds",
        type: "CARD",
        status: "available",
        customerEmail: "other@example.com",
      }),
    });
    await expect(
      runAddonCheckout({
        accountId: "acc-1",
        purchaseId: "pur-3ds",
        customerEmail: "owner@example.com",
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        now: NOW,
        db: db as never,
        gateway,
      }),
    ).rejects.toMatchObject({ status: 403, message: copy.sourceEmailMismatch });
    expect(calls.some((c) => c.name === "charge")).toBe(false);
  });
});

describe("runAddonCheckout — declined / pending / errores de pasarela", () => {
  it("declined deja purchase failed + invoice failed y permite reintentar", async () => {
    const { db, tables } = makeDb();
    const declinedGateway = makeGateway({
      charge: (input) => ({
        id: "txn-dec",
        reference: input.reference,
        status: "declined",
        statusMessage: "Fondos insuficientes",
        amountInCents: input.amountInCents,
        currency: "COP",
      }),
    });
    const res = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway: declinedGateway.gateway,
    });
    expect(res.status).toBe("declined");
    if (res.status !== "declined") return;
    expect(res.message).toBe(copy.cardRejected);
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      status: "failed",
      failure_code: "DECLINED: Fondos insuficientes",
      gateway_transaction_id: "txn-dec",
    });
    expect(tables.billing_invoices[0]).toMatchObject({
      status: "failed",
      failure_code: "DECLINED: Fondos insuficientes",
      gateway_transaction_id: "txn-dec",
    });

    // Reintento: no queda pending, así que una nueva fila es posible.
    const approvedGateway = makeGateway();
    const retry = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway: approvedGateway.gateway,
    });
    expect(retry.status).toBe("approved");
    expect(tables.ai_addon_purchases).toHaveLength(2);
    expect(tables.ai_addon_purchases[1].status).toBe("paid");
  });

  it("pending (PSE) deja purchase pending e invoice open con transactionId", async () => {
    const { db, tables } = makeDb();
    const pendingGateway = makeGateway({
      charge: (input) => ({
        id: "txn-pse",
        reference: input.reference,
        status: "pending",
        statusMessage: null,
        amountInCents: input.amountInCents,
        currency: "COP",
      }),
    });
    const res = await runAddonCheckout({
      ...BASE_ARGS,
      db: db as never,
      gateway: pendingGateway.gateway,
    });
    expect(res).toMatchObject({
      status: "pending",
      transactionId: "txn-pse",
    });
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      status: "pending",
      gateway_transaction_id: "txn-pse",
      remaining: 0,
    });
    expect(tables.billing_invoices[0]).toMatchObject({
      status: "open",
      gateway_transaction_id: "txn-pse",
    });
  });

  it("error de pasarela al cobrar → CheckoutError 502 y purchase/invoice failed", async () => {
    const { db, tables } = makeDb();
    const failingGateway = makeGateway({
      charge: () => {
        throw new WompiApiError(500, { error: "upstream" });
      },
    });
    await expect(
      runAddonCheckout({
        ...BASE_ARGS,
        db: db as never,
        gateway: failingGateway.gateway,
      }),
    ).rejects.toBeInstanceOf(CheckoutError);
    expect(tables.ai_addon_purchases[0]).toMatchObject({
      status: "failed",
      failure_code: "GATEWAY_ERROR",
    });
    expect(tables.billing_invoices[0]).toMatchObject({
      status: "failed",
      failure_code: "GATEWAY_ERROR",
    });
  });
});
