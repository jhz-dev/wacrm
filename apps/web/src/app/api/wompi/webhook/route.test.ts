/**
 * POST /api/wompi/webhook — eventos de la pasarela (T3A.2).
 *
 * Contrato (plan + doc oficial de eventos):
 *  - firma SHA256 verificada ANTES de cualquier proceso → 401 si inválida
 *  - 2xx rápido; el procesamiento corre en after() (patrón del webhook
 *    de WhatsApp)
 *  - idempotencia doble: ledger `wompi_events` (event_id PK, insert
 *    ignoreDuplicates) + guardas de estado (invoice ya pagada = no-op)
 *  - APPROVED → invoice paid + subscription active con el período de la
 *    invoice; DECLINED/VOIDED/ERROR → failure_code, la invoice sigue
 *    `open` mientras la ventana de dunning esté abierta (T3A.4 decide)
 *
 * Los payloads del test se firman con la MISMA implementación de
 * signature.ts — el vector oficial que la valida vive en
 * signature.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const TEST_SECRET = "test_events_secret_local";
/** Secretos de eventos BYOA distintos por cuenta (T3B.4): cada
 *  cliente firma con el webhook_secret_enc de SU cuenta Wompi. */
const SECRET_BYOA_A = "byoa_events_secret_A";
const SECRET_BYOA_B = "byoa_events_secret_B";

const h = vi.hoisted(() => ({
  events: [] as Record<string, unknown>[],
  eventIds: new Set<string>(),
  invoices: [] as Record<string, unknown>[],
  invoiceUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  subscriptions: [] as Record<string, unknown>[],
  subscriptionUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  afterCallbacks: [] as (() => Promise<void> | void)[],
  /** F4: gate de promesa para el test de after() no bloqueante — el
   *  upsert del ledger lo espera (si está seteado) antes de escribir. */
  gate: null as Promise<void> | null,
  // ---- rama BYOA (T3B.4) ----
  paymentLinks: [] as Record<string, unknown>[],
  linkUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  deals: [] as Record<string, unknown>[],
  dealUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  conversations: [] as Record<string, unknown>[],
  accounts: [] as Record<string, unknown>[],
  notifications: [] as Record<string, unknown>[],
  // ---- rama depósitos de agendamiento (S6) ----
  appointments: [] as Record<string, unknown>[],
  appointmentEvents: [] as Record<string, unknown>[],
  appointmentReminders: [] as Record<string, unknown>[],
  schedulingSettings: [] as Record<string, unknown>[],
  schedulingServices: [] as Record<string, unknown>[],
  schedulingStaff: [] as Record<string, unknown>[],
  calendarIntegrations: [] as Record<string, unknown>[],
  // ---- rama add-on packs (migración 094) ----
  addonPurchases: [] as Record<string, unknown>[],
  addonUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  rpcCalls: [] as { fn: string; params: Record<string, unknown> }[],
  /** getWompiSecrets fakeado por cuenta (sin encrypt/decrypt real). */
  secretsByAccount: {} as Record<string, Record<string, unknown> | null>,
  secretsCalls: [] as string[],
  sendCalls: [] as { accountId: string; params: Record<string, unknown> }[],
  throwSend: null as Error | null,
  usageCalls: [] as [string, string][],
  usageSettled: false,
  /** Microtasks que el fake de incrementUsage tarda en asentar:
   *  detecta fire-and-forget (L1) dentro de after(). */
  usageTicks: 0,
  // ---- fix-round I1b: hooks de fallo/carrera del driver ----
  /** Patrón checkout.test.ts onInvoicesListSelect: escritura
   *  concurrente entre el SELECT del lookup y el UPDATE condicional. */
  onPaymentLinkLookup: null as (() => void) | null,
  failLedgerInsert: false,
  throwLedgerInsert: null as Error | null,
  failLinkUpdate: false,
  throwLinkSelect: null as Error | null,
}));

vi.mock("next/server", () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb);
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiSecrets: vi.fn(async (accountId: string) => {
    h.secretsCalls.push(accountId);
    return h.secretsByAccount[accountId] ?? null;
  }),
}));

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: vi.fn(
    async (
      _db: unknown,
      accountId: string,
      params: Record<string, unknown>,
    ) => {
      h.sendCalls.push({ accountId, params });
      if (h.throwSend) throw h.throwSend;
      return { messageId: "m-1", whatsappMessageId: "wamid-1" };
    },
  ),
}));

vi.mock("@/lib/billing/usage", () => ({
  incrementUsage: vi.fn(async (_db: unknown, accountId: string, metric: string) => {
    h.usageCalls.push([accountId, metric]);
    // L1: el RPC tarda `usageTicks` microtasks en asentar — si el
    // caller no lo espera, el settle queda colgando del callback.
    for (let i = 0; i < h.usageTicks; i++) await Promise.resolve();
    h.usageSettled = true;
  }),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      // Tablas de la rama BYOA (T3B.4): builder genérico select /
      // update(condicional por los .eq encadenados) / insert, con
      // registro de patches para afirmar transiciones y efectos.
      const tracked = (
        table: string,
        rows: Record<string, unknown>[],
        updates: { id: unknown; patch: Record<string, unknown> }[],
      ) => {
        const filters: [string, unknown][] = [];
        let op: "select" | "update" | "insert" = "select";
        let patch: Record<string, unknown> = {};
        let insertRows: Record<string, unknown>[] = [];
        const matches = () =>
          rows.filter((r) => filters.every(([c, v]) => r[c] === v));
        const execute = () => {
          if (op === "insert") {
            let first: Record<string, unknown> | null = null;
            for (const insertRow of insertRows) {
              const row = {
                id: `gen-${rows.length + 1}`,
                ...insertRow,
              } as Record<string, unknown>;
              rows.push(row);
              if (!first) first = { ...row };
            }
            return { data: first ? [first] : [], error: null };
          }
          if (op === "update") {
            if (table === "payment_links" && h.failLinkUpdate) {
              return { data: null, error: { message: "link update db down" } };
            }
            const matched = matches();
            for (const r of matched) {
              Object.assign(r, patch);
              updates.push({ id: r.id, patch: { ...patch } });
            }
            return { data: matched.map((r) => ({ ...r })), error: null };
          }
          return { data: matches().map((r) => ({ ...r })), error: null };
        };
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (c: string, v: unknown) => {
            filters.push([c, v]);
            return builder;
          },
          update: (p: Record<string, unknown>) => {
            op = "update";
            patch = p;
            return builder;
          },
          insert: (r: Record<string, unknown> | Record<string, unknown>[]) => {
            op = "insert";
            insertRows = Array.isArray(r) ? r : [r];
            return builder;
          },
          upsert: (r: Record<string, unknown> | Record<string, unknown>[]) => {
            op = "insert";
            insertRows = Array.isArray(r) ? r : [r];
            return builder;
          },
          maybeSingle: async () => {
            if (table === "payment_links" && h.throwLinkSelect) {
              throw h.throwLinkSelect;
            }
            const res = execute();
            // Carrera (patrón checkout.test.ts onInvoicesListSelect):
            // las filas YA se copiaron; el hook simula una escritura
            // concurrente que aterriza entre este SELECT y el UPDATE.
            if (
              table === "payment_links" &&
              op === "select" &&
              h.onPaymentLinkLookup
            ) {
              const cb = h.onPaymentLinkLookup;
              h.onPaymentLinkLookup = null;
              cb();
            }
            return { data: res.data?.[0] ?? null, error: null };
          },
          then: (resolve: (r: ReturnType<typeof execute>) => unknown) =>
            Promise.resolve().then(() => resolve(execute())),
        };
        return builder;
      };
      if (table === "payment_links") return tracked(table, h.paymentLinks, h.linkUpdates);
      if (table === "deals") return tracked(table, h.deals, h.dealUpdates);
      if (table === "conversations") return tracked(table, h.conversations, []);
      if (table === "accounts") return tracked(table, h.accounts, []);
      if (table === "notifications") return tracked(table, h.notifications, []);
      if (table === "appointments") {
        return tracked(table, h.appointments, []);
      }
      if (table === "appointment_events") {
        return tracked(table, h.appointmentEvents, []);
      }
      if (table === "appointment_reminders") {
        return tracked(table, h.appointmentReminders, []);
      }
      if (table === "scheduling_settings") {
        return tracked(table, h.schedulingSettings, []);
      }
      if (table === "scheduling_services") {
        return tracked(table, h.schedulingServices, []);
      }
      if (table === "scheduling_staff") {
        return tracked(table, h.schedulingStaff, []);
      }
      if (table === "calendar_integrations") {
        return tracked(table, h.calendarIntegrations, []);
      }
      if (table === "ai_addon_purchases") {
        return tracked(table, h.addonPurchases, h.addonUpdates);
      }

      if (table === "wompi_events") {
        return {
          // F5: fake FIEL — la deduplicación del ledger solo existe si
          // el caller pasa `ignoreDuplicates: true` en el upsert (como
          // Postgres real con ON CONFLICT DO NOTHING). Si el código de
          // producción dejara de pasarla, el duplicado se inserta y el
          // test de idempotencia falla.
          upsert: (
            row: Record<string, unknown>,
            opts?: { onConflict?: string; ignoreDuplicates?: boolean },
          ) => ({
            select: async () => {
              if (h.gate) await h.gate; // F4: bloquea el procesamiento, no la respuesta
              if (h.throwLedgerInsert) throw h.throwLedgerInsert;
              if (h.failLedgerInsert) {
                return { data: null, error: { message: "ledger db down" } };
              }
              const duplicate = h.eventIds.has(String(row.event_id));
              if (duplicate && opts?.ignoreDuplicates) {
                return { data: [], error: null };
              }
              h.eventIds.add(String(row.event_id));
              h.events.push(row);
              return { data: [row], error: null };
            },
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, id: unknown) => {
              const ev = h.events.find((e) => e.event_id === id);
              if (ev) Object.assign(ev, patch);
              return Promise.resolve({ error: null });
            },
          }),
        };
      }
      if (table === "billing_invoices") {
        return {
          select: () => ({
            eq: (_col: string, num: unknown) => ({
              maybeSingle: async () => ({
                data:
                  h.invoices.find((i) => i.number === num) ?? null,
                error: null,
              }),
            }),
          }),
          update: (patch: Record<string, unknown>) => {
            const filters: [string, unknown][] = [];
            const builder: Record<string, unknown> = {
              eq: (col: string, val: unknown) => {
                filters.push([col, val]);
                return builder;
              },
              then: (resolve: (r: { error: null }) => unknown) =>
                Promise.resolve().then(() => {
                  const matched = h.invoices.filter((inv) =>
                    filters.every(([c, v]) => inv[c] === v),
                  );
                  for (const inv of matched) {
                    h.invoiceUpdates.push({ id: inv.id, patch });
                    Object.assign(inv, patch);
                  }
                  return resolve({ error: null });
                }),
            };
            return builder;
          },
        };
      }
      if (table === "subscriptions") {
        const filters: [string, unknown][] = [];
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (c: string, v: unknown) => {
            filters.push([c, v]);
            return builder;
          },
          in: (c: string, vals: unknown) => {
            filters.push([c, vals]);
            return builder;
          },
          update: (patch: Record<string, unknown>) => ({
            eq: (_c: string, id: unknown) => {
              h.subscriptionUpdates.push({ id, patch });
              const sub = h.subscriptions.find((s) => s.id === id);
              if (sub) Object.assign(sub, patch);
              return Promise.resolve({ error: null });
            },
          }),
          maybeSingle: async () => {
            const match = h.subscriptions.find((s) =>
              filters.every(([c, v]) =>
                Array.isArray(v) ? (v as unknown[]).includes(s[c]) : s[c] === v,
              ),
            );
            return { data: match ?? null, error: null };
          },
        };
        return builder;
      }
      throw new Error(`tabla inesperada: ${table}`);
    },
    rpc: async (fn: string, params: Record<string, unknown>) => {
      h.rpcCalls.push({ fn, params });
      if (fn === "grant_ai_addon_purchase") {
        const purchase = h.addonPurchases.find(
          (p) => p.id === params.p_purchase_id && p.account_id === params.p_account_id,
        );
        if (purchase && purchase.status === "pending") {
          purchase.status = "paid";
          purchase.remaining = purchase.quantity;
          purchase.paid_at = "2026-12-11T10:05:00Z";
          purchase.expires_at = "2027-01-11T10:05:00Z";
          purchase.gateway_transaction_id = params.p_gateway_transaction_id;
          return { data: true, error: null };
        }
        return { data: false, error: null };
      }
      return { data: null, error: null };
    },
  }),
}));

import { eventChecksum, type WompiEventEnvelope } from "@/lib/wompi/signature";
import { POST } from "./route";

function signedEvent(
  transaction: Record<string, unknown>,
  eventName = "transaction.updated",
  secret = TEST_SECRET,
): WompiEventEnvelope {
  const ev = {
    event: eventName,
    data: { transaction },
    environment: "test",
    timestamp: 1747673128600,
    signature: {
      properties: ["transaction.id", "transaction.status"],
      checksum: "",
    },
  };
  ev.signature.checksum = eventChecksum(ev, secret)!;
  return ev;
}

/** Transacción de un link de pago BYOA: lleva payment_link_id
 *  (gateway_link_id del ledger) además de los campos comunes. */
function byoaTxn(overrides: Record<string, unknown> = {}) {
  return {
    id: "txn-pl-100",
    reference: "PL-CAM-1",
    status: "APPROVED",
    status_message: null,
    amount_in_cents: 150_000,
    currency: "COP",
    payment_link_id: "gwlink-A",
    finalized_at: "2026-12-11T12:00:00Z",
    ...overrides,
  };
}

function approvedTxn(overrides: Record<string, unknown> = {}) {
  return {
    id: "txn-100",
    reference: "SUB-2026-000001",
    status: "APPROVED",
    status_message: null,
    amount_in_cents: 15_000_000,
    currency: "COP",
    finalized_at: "2026-12-11T10:00:00Z",
    ...overrides,
  };
}

function eventRequest(event: unknown, withHeader = true) {
  const body = JSON.stringify(event);
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (withHeader) {
    headers["x-event-checksum"] = (
      event as { signature?: { checksum?: string } }
    ).signature?.checksum ?? "";
  }
  return new Request("http://localhost/api/wompi/webhook", {
    method: "POST",
    headers,
    body,
  });
}

async function postEvent(event: unknown, withHeader = true) {
  const res = await POST(eventRequest(event, withHeader));
  // Drenar after() como haría el runtime.
  for (const cb of h.afterCallbacks.splice(0)) await cb();
  return res as unknown as { status: number; body: Record<string, unknown> };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  process.env.WOMPI_WEBHOOK_SECRET = TEST_SECRET;
  h.gate = null;
  h.events = [];
  h.eventIds = new Set();
  h.invoiceUpdates = [];
  h.subscriptionUpdates = [];
  // ---- rama BYOA (T3B.4): dos cuentas con secretos DISTINTOS ----
  h.linkUpdates = [];
  h.dealUpdates = [];
  h.secretsCalls = [];
  h.sendCalls = [];
  h.throwSend = null;
  h.usageCalls = [];
  h.usageSettled = false;
  h.usageTicks = 0;
  h.onPaymentLinkLookup = null;
  h.failLedgerInsert = false;
  h.throwLedgerInsert = null;
  h.failLinkUpdate = false;
  h.throwLinkSelect = null;
  h.notifications = [];
  h.appointments = [];
  h.appointmentEvents = [];
  h.appointmentReminders = [];
  h.schedulingSettings = [];
  h.schedulingServices = [];
  h.schedulingStaff = [];
  h.calendarIntegrations = [];
  h.addonPurchases = [];
  h.addonUpdates = [];
  h.rpcCalls = [];
  h.paymentLinks = [
    {
      id: "pl-1",
      account_id: "acc-byoa-a",
      contact_id: "c-1",
      deal_id: "d-1",
      gateway_link_id: "gwlink-A",
      name: "Camiseta Chatteo",
      amount_cents: 150_000,
      currency: "COP",
      status: "open",
      paid_at: null,
      expires_at: null,
      cancelled_at: null,
    },
    {
      id: "pl-2",
      account_id: "acc-byoa-b",
      contact_id: null,
      deal_id: null,
      gateway_link_id: "gwlink-B",
      name: "Servicio B",
      amount_cents: 80_000,
      currency: "COP",
      status: "open",
      paid_at: null,
    },
  ];
  h.deals = [{ id: "d-1", account_id: "acc-byoa-a", contact_id: "c-1", status: "open" }];
  h.conversations = [{ id: "conv-1", account_id: "acc-byoa-a", contact_id: "c-1" }];
  h.accounts = [
    { id: "acc-byoa-a", owner_user_id: "owner-a" },
    { id: "acc-byoa-b", owner_user_id: "owner-b" },
    { id: "acc-1", owner_user_id: "owner-1" },
  ];
  h.secretsByAccount = {
    "acc-byoa-a": {
      status: "connected",
      publicKey: "pub_test_A",
      privateKey: "prv_test_A",
      webhookSecret: SECRET_BYOA_A,
    },
    "acc-byoa-b": {
      status: "connected",
      publicKey: "pub_test_B",
      privateKey: "prv_test_B",
      webhookSecret: SECRET_BYOA_B,
    },
  };
  h.invoices = [
    {
      id: "inv-1",
      number: "SUB-2026-000001",
      account_id: "acc-1",
      subscription_id: "sub-1",
      amount_cop: 150_000,
      status: "open",
      period_start: "2026-12-10",
      period_end: "2027-01-10",
      due_date: "2026-12-15",
      attempts: 0,
      failure_code: null,
    },
  ];
  h.subscriptions = [
    {
      id: "sub-1",
      account_id: "acc-1",
      plan_id: "pro",
      status: "trialing",
      trial_ends_at: "2026-12-30T00:00:00Z",
      current_period_start: "2026-12-10T00:00:00Z",
      current_period_end: "2026-12-30T00:00:00Z",
      cancel_at_period_end: false,
    },
  ];
});

describe("POST /api/wompi/webhook", () => {
  it("sin WOMPI_WEBHOOK_SECRET → 503 (fail-closed, nadie procesa)", async () => {
    delete process.env.WOMPI_WEBHOOK_SECRET;
    const res = await postEvent(signedEvent(approvedTxn()));
    expect(res.status).toBe(503);
    expect(h.events).toHaveLength(0);
  });

  it("firma inválida → 401 y cero procesamiento", async () => {
    const ev = signedEvent(approvedTxn());
    ev.signature.checksum = "0".repeat(64);
    const res = await postEvent(ev);
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
  });

  it("JSON malformado → 400", async () => {
    const res = (await POST(
      new Request("http://localhost/api/wompi/webhook", {
        method: "POST",
        body: "{no-es-json",
      }),
    )) as unknown as { status: number };
    for (const cb of h.afterCallbacks.splice(0)) await cb();
    expect(res.status).toBe(400);
  });

  it("APPROVED → 200 rápido, invoice paid y suscripción activa con el período de la factura", async () => {
    const res = await postEvent(signedEvent(approvedTxn()));
    expect(res.status).toBe(200);

    // Ledger con processed_at.
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
    expect(h.events[0].event).toBe("transaction.updated");

    // Invoice pagada con la transacción del gateway.
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({
      status: "paid",
      gateway_transaction_id: "txn-100",
    });

    // Suscripción activada con el período de la invoice.
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates[0].patch).toMatchObject({
      status: "active",
      current_period_start: "2026-12-10",
      current_period_end: "2027-01-10",
      billing_interval: "monthly",
    });
  });

  it("APPROVED de invoice anual activa con billing_interval=yearly y el período anual de la factura (111)", async () => {
    h.invoices[0].billing_interval = "yearly";
    h.invoices[0].amount_cop = 1_650_000;
    h.invoices[0].period_start = "2026-12-10";
    h.invoices[0].period_end = "2027-12-10";
    const res = await postEvent(signedEvent(approvedTxn({ id: "txn-annual" })));
    expect(res.status).toBe(200);
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({ status: "paid" });
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates[0].patch).toMatchObject({
      status: "active",
      current_period_start: "2026-12-10",
      current_period_end: "2027-12-10",
      billing_interval: "yearly",
    });
  });

  it("APPROVED activa con los asientos snapshoteados en la invoice (107)", async () => {
    h.invoices[0].seats = 4;
    const res = await postEvent(signedEvent(approvedTxn({ id: "txn-seats-4" })));
    expect(res.status).toBe(200);
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates[0].patch).toMatchObject({
      status: "active",
      seats: 4,
    });
  });

  it("evento duplicado → no doble-activa (ledger + guarda de estado)", async () => {
    const ev = signedEvent(approvedTxn());
    await postEvent(ev);
    const res2 = await postEvent(ev);
    expect(res2.status).toBe(200);
    // Un solo ciclo de writes a pesar de dos entregas.
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.events).toHaveLength(1);
  });

  it("APPROVED con invoice ya pagada (evento re-enviado, ledger distinto) → no-op", async () => {
    h.invoices[0].status = "paid";
    const ev = signedEvent(approvedTxn({ id: "txn-101" }));
    ev.timestamp = 1747673999999; // otro event_id
    ev.signature.checksum = eventChecksum(ev, TEST_SECRET)!;
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.invoiceUpdates).toHaveLength(0);
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("DECLINED → failure_code registrado, invoice sigue open, suscripción intacta", async () => {
    const ev = signedEvent(
      approvedTxn({
        id: "txn-102",
        status: "DECLINED",
        status_message: "Fondos insuficientes",
      }),
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({
      failure_code: "DECLINED: Fondos insuficientes",
    });
    expect(h.invoiceUpdates[0].patch.status).toBeUndefined();
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("APPROVED de upgrade (invoice.plan_id) actualiza plan_id de la suscripción — incluso PSE pendiente", async () => {
    h.invoices[0].plan_id = "pro";
    h.subscriptions[0] = {
      ...h.subscriptions[0],
      plan_id: "free",
      status: "active",
      current_period_start: "2026-12-01T00:00:00Z",
      current_period_end: "2027-01-01T00:00:00Z",
    };
    h.invoices[0].status = "open";
    h.invoices[0].gateway_transaction_id = "txn-pse-up";
    const ev = signedEvent(approvedTxn({ id: "txn-pse-up" }));
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({ status: "paid" });
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates[0].patch).toMatchObject({
      status: "active",
      plan_id: "pro",
      current_period_start: "2026-12-10",
      current_period_end: "2027-01-10",
    });
  });

  it("APPROVED de un upgrade que recae en suscripción Free active aunque el período coincida no queda no-op", async () => {
    h.invoices[0].plan_id = "pro";
    h.invoices[0].period_end = "2027-01-01";
    h.subscriptions[0] = {
      ...h.subscriptions[0],
      plan_id: "free",
      status: "active",
      current_period_end: "2027-01-01",
    };
    const ev = signedEvent(approvedTxn({ id: "txn-up-same-period" }));
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.subscriptionUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates[0].patch).toMatchObject({ plan_id: "pro" });
  });

  it("referencia que no es de suscripción → ledger sí, billing no", async () => {
    const ev = signedEvent(
      approvedTxn({ id: "txn-103", reference: "PAYLINK-otro-negocio" }),
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.events).toHaveLength(1);
    expect(h.invoiceUpdates).toHaveLength(0);
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("un APPROVED de reintento (-R2) paga la MISMA invoice", async () => {
    const ev = signedEvent(
      approvedTxn({ id: "txn-104", reference: "SUB-2026-000001-R2" }),
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({ status: "paid" });
  });

  it("APPROVED sobre invoice VOID → no paid, no activa, alerta severa (HIGH-1a)", async () => {
    // Escenario A: invoice PSE open con gateway_transaction_id; un
    // checkout con tarjeta la voidea (M4); después llega el APPROVED
    // del PSE. La invoice voidada es TERMINAL: el dinero entró sobre
    // una invoice anulada → NO se resucita a paid ni se activa la sub;
    // alerta de alta severidad para reembolso manual.
    h.invoices[0].status = "void";
    h.invoices[0].gateway_transaction_id = "txn-pse";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const ev = signedEvent(approvedTxn({ id: "txn-pse" }));
    const res = await postEvent(ev);

    expect(res.status).toBe(200); // el acuse al gateway no cambia
    expect(h.invoiceUpdates).toHaveLength(0); // nunca paid
    expect(h.subscriptionUpdates).toHaveLength(0); // nunca activate
    expect(h.invoices[0].status).toBe("void"); // sigue void
    const alerted = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("VOIDADA") ||
          String(arg).includes("reembolso"),
      ),
    );
    expect(alerted).toBe(true);
    // El ledger igual se procesa (el evento ocurrió).
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("la respuesta 2xx sale ANTES de drenar after() — procesamiento no bloqueante (F4)", async () => {
    // Gate de promesa: el upsert del ledger (primer write del
    // procesamiento) queda bloqueado hasta que el test lo libere. Si la
    // ruta esperara el procesamiento antes de responder, POST nunca
    // resolvería con el gate cerrado.
    let release!: () => void;
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const res = (await POST(
      eventRequest(signedEvent(approvedTxn())),
    )) as unknown as { status: number };

    // La respuesta YA salió (2xx) y el callback está registrado pero no
    // ejecutado: cero writes.
    expect(res.status).toBe(200);
    expect(h.afterCallbacks).toHaveLength(1);
    expect(h.events).toHaveLength(0);

    // Drenamos como haría el runtime, pero el gate sigue cerrado: el
    // procesamiento arranca y queda colgado del ledger — la respuesta
    // no lo espera.
    const drain = (async () => {
      for (const cb of h.afterCallbacks.splice(0)) await cb();
    })();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.events).toHaveLength(0);
    expect(h.invoiceUpdates).toHaveLength(0);

    // Al abrir el gate, procesa.
    release();
    await drain;
    expect(h.events).toHaveLength(1);
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.subscriptionUpdates).toHaveLength(1);
  });
});

// ==============================================================
// Rama BYOA (T3B.4): payment_link_id → cuenta dueña → firma con
// el webhook_secret_enc de ESA cuenta → reconciliación del ledger
// payment_links + deal won + metering + WhatsApp al pagador +
// alerta in-app al negocio.
// ==============================================================
describe("POST /api/wompi/webhook — BYOA payment links (T3B.4)", () => {
  it("APPROVED firmado con el secret de la cuenta dueña → paid + deal won + usage + WhatsApp al pagador + alerta in-app", async () => {
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(200);

    // La cuenta se identificó por la fila del link (lookup global).
    expect(h.secretsCalls).toEqual(["acc-byoa-a"]);

    // Link pagado con paid_at del gateway (transición condicional).
    expect(h.linkUpdates).toHaveLength(1);
    expect(h.linkUpdates[0].patch).toMatchObject({
      status: "paid",
      paid_at: "2026-12-11T12:00:00Z",
    });
    expect(h.paymentLinks[0].status).toBe("paid");

    // Deal asociado → won (estado terminal existente del pipeline).
    expect(h.dealUpdates).toEqual([{ id: "d-1", patch: { status: "won" } }]);

    // Metering best-effort con la cuenta dueña del link.
    expect(h.usageCalls).toEqual([["acc-byoa-a", "payment_links"]]);

    // Confirmación ES al pagador por la conversación del contacto,
    // con el monto COP formateado (150000 centavos → $1.500).
    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendCalls[0].accountId).toBe("acc-byoa-a");
    expect(h.sendCalls[0].params).toMatchObject({
      conversationId: "conv-1",
      messageType: "text",
      bypassConversationQuota: true,
    });
    const text = String(h.sendCalls[0].params.contentText);
    expect(text).toContain("$1.500");
    expect(text).toContain("Camiseta Chatteo");
    expect(text).toMatch(/Confirmamos tu pago/);

    // Alerta in-app al owner (tipo de 068) con deep-link al chat.
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      account_id: "acc-byoa-a",
      user_id: "owner-a",
      type: "payment_link_paid",
      contact_id: "c-1",
      conversation_id: "conv-1",
    });
    expect(String(h.notifications[0].body)).toContain("$1.500");
    expect(String(h.notifications[0].body)).toContain("Camiseta Chatteo");

    // Ledger con processed_at (misma tabla/semántica que suscripciones).
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();

    // La suscripción Chatteo NO se toca en la rama BYOA.
    expect(h.invoiceUpdates).toHaveLength(0);
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("evento firmado con el secret de OTRA cuenta sobre un link de A → 401 y cero efectos", async () => {
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_B);
    const res = await postEvent(ev);
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
    expect(h.paymentLinks[0].status).toBe("open");
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
  });

  it("cuenta sin webhook secret guardado → 401 fail-closed + log operatorio", async () => {
    h.secretsByAccount["acc-byoa-a"] = {
      status: "connected",
      publicKey: "pub_test_A",
      privateKey: "prv_test_A",
      webhookSecret: null,
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
    expect(h.paymentLinks[0].status).toBe("open");
    // Log operatorio: ids para soporte + referencia al onboarding.
    const logged = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("acc-byoa-a") &&
          String(arg).includes("webhook secret"),
      ),
    );
    expect(logged).toBe(true);
  });

  it("cuenta sin fila de wompi_configs (getWompiSecrets null) → 401 fail-closed", async () => {
    h.secretsByAccount = {};
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
    expect(h.paymentLinks[0].status).toBe("open");
  });

  it("evento BYOA duplicado → un solo procesamiento", async () => {
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    await postEvent(ev);
    const res2 = await postEvent(ev);
    expect(res2.status).toBe(200);
    expect(h.events).toHaveLength(1);
    expect(h.linkUpdates).toHaveLength(1);
    expect(h.dealUpdates).toHaveLength(1);
    expect(h.usageCalls).toHaveLength(1);
    expect(h.sendCalls).toHaveLength(1);
    expect(h.notifications).toHaveLength(1);
  });

  it("APPROVED sobre link ya paid (re-entrega, otro event_id) → no doble notificación", async () => {
    h.paymentLinks[0].status = "paid";
    h.paymentLinks[0].paid_at = "2026-12-10T09:00:00Z";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(
      byoaTxn({ id: "txn-pl-101" }),
      "transaction.updated",
      SECRET_BYOA_A,
    );
    ev.timestamp = 1747673999999; // otro event_id que la entrega original
    ev.signature.checksum = eventChecksum(ev, SECRET_BYOA_A)!;

    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    expect(h.paymentLinks[0].paid_at).toBe("2026-12-10T09:00:00Z");
    // L2: paid vs APPROVED es carrera/re-entrega NORMAL → info, nunca
    // CRÍTICO (el crítico es para plata sobre estados terminales no-paid).
    const critical = errSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("CRÍTICO")),
    );
    expect(critical).toBe(false);
    // El evento igual queda en el ledger, procesado.
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("DECLINED → link sigue open, log estructurado, sin paid ni notificaciones", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ev = signedEvent(
      byoaTxn({
        id: "txn-pl-102",
        status: "DECLINED",
        status_message: "Fondos insuficientes",
      }),
      "transaction.updated",
      SECRET_BYOA_A,
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("open");
    expect(h.paymentLinks[0].paid_at).toBeNull();
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    // Failure reason estructurado: linkId, accountId, status.
    const structured = warnSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes('"linkId":"pl-1"') &&
          String(arg).includes('"accountId":"acc-byoa-a"') &&
          String(arg).includes('"status":"DECLINED"') &&
          String(arg).includes("Fondos insuficientes"),
      ),
    );
    expect(structured).toBe(true);
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("VOIDED después de paid → paid intacto + log CRÍTICO terminal", async () => {
    h.paymentLinks[0].status = "paid";
    h.paymentLinks[0].paid_at = "2026-12-10T09:00:00Z";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(
      byoaTxn({ id: "txn-pl-103", status: "VOIDED" }),
      "transaction.updated",
      SECRET_BYOA_A,
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    // Nunca se pisa paid (espejo de la regla de suscripciones).
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.paymentLinks[0].paid_at).toBe("2026-12-10T09:00:00Z");
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    const critical = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("CRÍTICO") && String(arg).includes("pl-1"),
      ),
    );
    expect(critical).toBe(true);
  });

  it("payment_link_id desconocido → cae al flujo de suscripción sin romperse", async () => {
    // Firmado con el secret de ENV y referencia de suscripción: al no
    // matchear ninguna fila del ledger, se verifica y procesa como
    // evento de la suscripción Chatteo (invoice paid).
    const ev = signedEvent(
      approvedTxn({ id: "txn-200", payment_link_id: "gwlink-DESCONOCIDO" }),
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.secretsCalls).toHaveLength(0); // nunca entró a BYOA
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({ status: "paid" });
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.events).toHaveLength(1);
  });

  it("pagador sin conversación → confirmación omitida con log; el resto completa", async () => {
    h.conversations = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.sendCalls).toHaveLength(0);
    const skipped = logSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("sin conversación")),
    );
    expect(skipped).toBe(true);
    // La alerta in-app igual sale, sin deep-link.
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0].conversation_id).toBeNull();
    expect(h.dealUpdates).toHaveLength(1);
  });

  it("fallo del envío de WhatsApp NO revierte el paid y la alerta in-app igual sale", async () => {
    h.throwSend = new Error("meta down");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.notifications).toHaveLength(1);
    const logged = errSpy.mock.calls.some(
      (c) =>
        c.some((arg) =>
          String(arg).includes("confirmación al pagador falló"),
        ) && c.some((arg) => String(arg).includes("meta down")),
    );
    expect(logged).toBe(true);
    // processed_at se marca: el evento SE procesó (el envío es
    // best-effort, no parte del contrato de reconciliación).
    expect(h.events[0].processed_at).toBeTruthy();
  });
});

// ==============================================================
// Fix-round I1b (hallazgos de code/test review sobre b57a544):
// M1a log crítico de ledger caído, M1b processed_at NULL ante
// error de DB, L1 await del metering, L2 semántica de estados
// terminales, L3 401s indistinguibles, y tests de carrera /
// aislamiento / multi-tenancy reverso.
// ==============================================================
describe("POST /api/wompi/webhook — fix-round I1b", () => {
  // helpers de fixture para la cuenta B (multi-tenant)
  function setupAccountB(withAlienRows: boolean) {
    h.paymentLinks[1].contact_id = "c-2";
    h.paymentLinks[1].deal_id = "d-2";
    if (withAlienRows) {
      // Filas cruzadas: el deal y la conversación que coinciden por id/
      // contacto pertenecen a OTRA cuenta — sin el filtro account_id,
      // la reconciliación los tocaría (mutación detectable).
      h.deals = [{ id: "d-2", account_id: "acc-byoa-a", status: "open" }];
      h.conversations = [
        { id: "conv-x", account_id: "acc-byoa-a", contact_id: "c-2" },
      ];
    } else {
      h.deals.push({ id: "d-2", account_id: "acc-byoa-b", status: "open" });
      h.conversations.push({
        id: "conv-2",
        account_id: "acc-byoa-b",
        contact_id: "c-2",
      });
    }
  }

  function byoaEventB(overrides: Record<string, unknown> = {}, secret = SECRET_BYOA_B) {
    return signedEvent(
      byoaTxn({
        id: "txn-pl-300",
        payment_link_id: "gwlink-B",
        amount_in_cents: 80_000,
        ...overrides,
      }),
      "transaction.updated",
      secret,
    );
  }

  it("(M1a) insert al ledger fallido → log CRÍTICO LEDGER_INSERT_FAILED greppable con payload de re-proceso", async () => {
    h.failLedgerInsert = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);

    expect(res.status).toBe(200); // el acuse al gateway no cambia
    expect(h.events).toHaveLength(0); // no quedó registrado
    expect(h.linkUpdates).toHaveLength(0); // y por tanto no se procesó
    expect(h.sendCalls).toHaveLength(0);

    const critical = errSpy.mock.calls.find((c) =>
      c.some((arg) => String(arg).includes("LEDGER_INSERT_FAILED")),
    );
    expect(critical, "flag greppable para el runbook T6.4").toBeTruthy();
    // Payload mínimo para re-proceso manual: event_id, payment_link_id,
    // status y cuenta.
    const payload = critical!.map(String).find((s) => s.startsWith("{"))!;
    expect(payload).toContain(
      '"eventId":"transaction.updated:txn-pl-100:1747673128600"',
    );
    expect(payload).toContain('"paymentLinkId":"gwlink-A"');
    expect(payload).toContain('"accountId":"acc-byoa-a"');
    expect(payload).toContain('"txnStatus":"APPROVED"');
    expect(payload).toContain('"linkId":"pl-1"');
  });

  it("(M1b) error de DB en el UPDATE open→paid → processed_at NULL (runbook) + CRÍTICO, sin efectos", async () => {
    h.failLinkUpdate = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);

    expect(res.status).toBe(200);
    // El evento SÍ está en el ledger pero SIN processed_at: esa es la
    // marca que el runbook (T6.4) detecta para re-procesar a mano.
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeUndefined();
    // Ningún efecto parcial: el pago NO se acreditó.
    expect(h.paymentLinks[0].status).toBe("open");
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    const critical = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("CRÍTICO") && String(arg).includes("pl-1"),
      ),
    );
    expect(critical).toBe(true);
  });

  it("(L1) el metering de usage settlea ANTES de que termine processByoaEvent", async () => {
    h.usageTicks = 200; // RPC lento en microtasks: si nadie lo espera, no llega a asentar
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.usageCalls).toEqual([["acc-byoa-a", "payment_links"]]);
    expect(h.usageSettled).toBe(true);
  });

  it("(L2) APPROVED sobre link cancelled → CRÍTICO + alerta late_paid, nunca paid", async () => {
    h.paymentLinks[0].status = "cancelled";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);

    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("cancelled"); // no se marca paid
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    // No se pierde la plata en silencio: alerta in-app al owner.
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      account_id: "acc-byoa-a",
      user_id: "owner-a",
      type: "payment_link_late_paid",
      contact_id: "c-1",
    });
    expect(String(h.notifications[0].body)).toContain("Camiseta Chatteo");
    expect(String(h.notifications[0].body)).toContain("$1.500");
    // Plata entrando sobre un link cancelado = revisión manual.
    const critical = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("CRÍTICO") &&
          String(arg).includes("cancelled") &&
          String(arg).includes("pl-1"),
      ),
    );
    expect(critical).toBe(true);
    // La decisión terminal SÍ se procesó (no queda para el runbook).
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("APPROVED sobre link expired → CRÍTICO + alerta late_paid, nunca paid ni deal won", async () => {
    h.paymentLinks[0].status = "expired";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(
      byoaTxn({ id: "txn-pl-exp" }),
      "transaction.updated",
      SECRET_BYOA_A,
    );
    const res = await postEvent(ev);

    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("expired");
    expect(h.linkUpdates).toHaveLength(0);
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      type: "payment_link_late_paid",
      account_id: "acc-byoa-a",
      user_id: "owner-a",
    });
    const critical = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("CRÍTICO") &&
          String(arg).includes("expired") &&
          String(arg).includes("pl-1"),
      ),
    );
    expect(critical).toBe(true);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("APPROVED sobre link open con expires_at vencido (sin marcar aún) → concilia paid (la plata entró)", async () => {
    h.paymentLinks[0].status = "open";
    h.paymentLinks[0].expires_at = "2026-01-01T00:00:00Z";
    const ev = signedEvent(
      byoaTxn({ id: "txn-pl-open-exp" }),
      "transaction.updated",
      SECRET_BYOA_A,
    );
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.linkUpdates).toHaveLength(1);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({ type: "payment_link_paid" });
  });

  it("(L3) 401 sin secret y 401 firma inválida → MISMO body (no se puede sondear existencia)", async () => {
    // Caso 1: la cuenta del link no tiene webhook secret guardado.
    h.secretsByAccount["acc-byoa-a"] = {
      status: "connected",
      publicKey: "pub_test_A",
      privateKey: "prv_test_A",
      webhookSecret: null,
    };
    const r1 = await postEvent(
      signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A),
    );

    // Caso 2: secret guardado, pero el evento viene firmado por otra cuenta.
    h.secretsByAccount["acc-byoa-a"] = {
      status: "connected",
      publicKey: "pub_test_A",
      privateKey: "prv_test_A",
      webhookSecret: SECRET_BYOA_A,
    };
    const r2 = await postEvent(
      signedEvent(
        byoaTxn({ id: "txn-pl-201" }),
        "transaction.updated",
        SECRET_BYOA_B,
      ),
    );

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    // Respuestas indistinguibles para un atacante no autenticado;
    // los detalles (qué falló y de qué cuenta) viven solo en el log.
    expect(r1.body).toEqual(r2.body);
    expect(r1.body).toEqual({ error: "Firma inválida" });
    expect(h.events).toHaveLength(0);
    expect(h.linkUpdates).toHaveLength(0);
  });

  it("(T6) carrera SELECT→UPDATE: otra entrega ya pagó el link → 0 efectos y paid intacto", async () => {
    h.onPaymentLinkLookup = () => {
      // La copia del lookup decía 'open'; la fila real ya está paid.
      h.paymentLinks[0].status = "paid";
      h.paymentLinks[0].paid_at = "2026-12-11T11:59:59Z";
    };
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    const res = await postEvent(ev);

    expect(res.status).toBe(200);
    expect(h.linkUpdates).toHaveLength(0); // el UPDATE condicional no matcheó
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.paymentLinks[0].paid_at).toBe("2026-12-11T11:59:59Z");
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("(T7a) el driver lanza en el ledger → after() no escapa, webhook 2xx, error logueado", async () => {
    h.throwLedgerInsert = new Error("driver exploded");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    // Si recordEvent estuviera fuera del try, el drain de after()
    // rechazaría acá (mutación: catch → throw ⇒ rojo).
    const res = await postEvent(ev);
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("open");
    const logged = errSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("driver exploded")),
    );
    expect(logged).toBe(true);
  });

  it("(T7b) el driver lanza en el lookup global → no revienta el POST; fail-closed 401 + log CRÍTICO", async () => {
    h.throwLinkSelect = new Error("db down");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ev = signedEvent(byoaTxn(), "transaction.updated", SECRET_BYOA_A);
    // Sin el try/catch del lookup, POST rechaza y Next devuelve un 500
    // crudo (mutación ⇒ rojo). Con él: cae al flujo de suscripción,
    // donde la firma BYOA no valida contra el secret de env → 401.
    const res = await postEvent(ev);
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
    expect(h.paymentLinks[0].status).toBe("open");
    const logged = errSpy.mock.calls.some((c) =>
      c.some(
        (arg) =>
          String(arg).includes("CRÍTICO") && String(arg).includes("gwlink-A"),
      ),
    );
    expect(logged).toBe(true);
  });

  it("(T8a) evento válido de la cuenta B → efectos SOLO sobre filas de B", async () => {
    setupAccountB(false);
    const res = await postEvent(byoaEventB());
    expect(res.status).toBe(200);
    expect(h.secretsCalls).toEqual(["acc-byoa-b"]);

    // Link de B pagado; el de A intacto.
    expect(h.paymentLinks[1].status).toBe("paid");
    expect(h.paymentLinks[0].status).toBe("open");
    // Deal de B won; el de A intacto.
    expect(h.dealUpdates).toEqual([{ id: "d-2", patch: { status: "won" } }]);
    expect(h.deals.find((d) => d.id === "d-1")!.status).toBe("open");
    // WhatsApp por la conversación de B, con la cuenta de B.
    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendCalls[0].accountId).toBe("acc-byoa-b");
    expect(h.sendCalls[0].params.conversationId).toBe("conv-2");
    expect(String(h.sendCalls[0].params.contentText)).toContain("$800");
    // Alerta in-app al owner de B; usage de B.
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      account_id: "acc-byoa-b",
      user_id: "owner-b",
    });
    expect(h.usageCalls).toEqual([["acc-byoa-b", "payment_links"]]);
  });

  it("(T8b) evento de B firmado con el secret de A → 401 y CERO efectos sobre datos de B", async () => {
    setupAccountB(false);
    const res = await postEvent(
      byoaEventB({ id: "txn-pl-301" }, SECRET_BYOA_A),
    );
    expect(res.status).toBe(401);
    expect(h.events).toHaveLength(0);
    expect(h.paymentLinks[1].status).toBe("open");
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
  });

  it("(T8c) filas cruzadas por tenant: los filtros account_id de deal y conversación son el cinturón", async () => {
    // El deal_id y el contact_id del link de B apuntan a filas que son
    // de la cuenta A (datos corruptos/legado): con los filtros por
    // account_id, la reconciliación NO las toca (mutación: quitar
    // .eq('account_id') del deal o de la conversación ⇒ rojo).
    setupAccountB(true);
    const res = await postEvent(byoaEventB({ id: "txn-pl-302" }));
    expect(res.status).toBe(200);

    // El pago se acredita igual (la fila del link sí es de B).
    expect(h.paymentLinks[1].status).toBe("paid");
    // Deal ajeno: intacto.
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.deals[0].status).toBe("open");
    // Conversación ajena: sin envío al pagador (skip con log).
    expect(h.sendCalls).toHaveLength(0);
    // La alerta al owner de B igual sale, sin deep-link.
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      account_id: "acc-byoa-b",
      user_id: "owner-b",
      conversation_id: null,
    });
  });
});

describe("POST /api/wompi/webhook — add-on purchases (migración 094)", () => {
  function seedAddon(overrides: Record<string, unknown> = {}) {
    h.addonPurchases = [
      {
        id: "p-1",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        amount_cop: 30000,
        period: "2026-12-01",
        expires_at: "2099-01-01T00:00:00Z",
        status: "pending",
        remaining: 0,
        gateway_reference: "ADD-p-1",
        gateway_transaction_id: null,
        invoice_id: "inv-add-1",
        failure_code: null,
        ...overrides,
      },
    ];
    h.invoices.push({
      id: "inv-add-1",
      number: "ADD-p-1",
      account_id: "acc-1",
      subscription_id: "sub-1",
      amount_cop: 30000,
      status: "open",
      period_start: "2026-12-01",
      period_end: "2027-01-01",
      due_date: "2026-12-16",
      attempts: 1,
      failure_code: null,
    });
  }

  function addonTxn(overrides: Record<string, unknown> = {}) {
    return approvedTxn({
      id: "txn-add-1",
      reference: "ADD-p-1",
      amount_in_cents: 3_000_000,
      finalized_at: "2026-12-11T12:00:00Z",
      ...overrides,
    });
  }

  it("APPROVED pending → grant idempotente, invoice paid, SIN activar suscripción", async () => {
    seedAddon();
    const res = await postEvent(signedEvent(addonTxn()));
    expect(res.status).toBe(200);

    expect(h.rpcCalls).toEqual([
      {
        fn: "grant_ai_addon_purchase",
        params: {
          p_purchase_id: "p-1",
          p_account_id: "acc-1",
          p_gateway_transaction_id: "txn-add-1",
        },
      },
    ]);
    expect(h.addonPurchases[0]).toMatchObject({
      status: "paid",
      remaining: 10,
      gateway_transaction_id: "txn-add-1",
    });
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0]).toMatchObject({
      id: "inv-add-1",
      patch: {
        status: "paid",
        gateway_transaction_id: "txn-add-1",
        failure_code: null,
      },
    });
    // Nunca toca la suscripción ni activa plan.
    expect(h.subscriptionUpdates).toHaveLength(0);
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();
  });

  it("replay del mismo evento o segundo APPROVED sobre paid → no duplica grant ni invoice", async () => {
    seedAddon();
    const ev = signedEvent(addonTxn());
    await postEvent(ev);
    const rpcAfterFirst = h.rpcCalls.length;
    const invoiceAfterFirst = h.invoiceUpdates.length;

    await postEvent(ev);
    expect(h.rpcCalls).toHaveLength(rpcAfterFirst);
    expect(h.invoiceUpdates).toHaveLength(invoiceAfterFirst);

    const ev2 = signedEvent(addonTxn({ id: "txn-add-2" }));
    ev2.timestamp = 1747673999999;
    ev2.signature.checksum = eventChecksum(ev2, TEST_SECRET)!;
    const res2 = await postEvent(ev2);
    expect(res2.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(rpcAfterFirst);
    expect(h.invoiceUpdates).toHaveLength(invoiceAfterFirst);
    expect(h.addonPurchases[0].remaining).toBe(10);
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("APPROVED con expires_at placeholder vencido (PSE/3DS demorado) → grant igual y expiry = pago + 1 mes", async () => {
    seedAddon({ expires_at: "2020-01-01T00:00:00Z" });
    const res = await postEvent(signedEvent(addonTxn()));
    expect(res.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(1);
    expect(h.addonPurchases[0]).toMatchObject({
      status: "paid",
      remaining: 10,
      expires_at: "2027-01-11T10:05:00Z",
    });
  });

  it("DECLINED pending → purchase failed e invoice failed con failure_code, sin tocar suscripción", async () => {
    seedAddon();
    const res = await postEvent(
      signedEvent(
        addonTxn({
          id: "txn-add-3",
          status: "DECLINED",
          status_message: "Fondos insuficientes",
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(0);
    expect(h.addonPurchases[0]).toMatchObject({
      status: "failed",
      failure_code: "DECLINED: Fondos insuficientes",
      remaining: 0,
    });
    expect(h.invoiceUpdates).toHaveLength(1);
    expect(h.invoiceUpdates[0].patch).toMatchObject({
      status: "failed",
      failure_code: "DECLINED: Fondos insuficientes",
    });
    expect(h.subscriptionUpdates).toHaveLength(0);
  });

  it("APPROVED sobre purchase failed (terminal) → log crítico, sin grant ni activación", async () => {
    seedAddon({ status: "failed" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postEvent(signedEvent(addonTxn({ id: "txn-add-4" })));
    expect(res.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(0);
    expect(h.addonPurchases[0].status).toBe("failed");
    expect(h.invoiceUpdates).toHaveLength(0);
    expect(h.subscriptionUpdates).toHaveLength(0);
    const critical = errSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("CRÍTICO") && String(arg).includes("p-1")),
    );
    expect(critical).toBe(true);
  });

  it("referencia ADD- desconocida no rompe el flujo de suscripción", async () => {
    const res = await postEvent(
      signedEvent(addonTxn({ id: "txn-add-5", reference: "ADD-desconocido" })),
    );
    expect(res.status).toBe(200);
    expect(h.rpcCalls).toHaveLength(0);
    expect(h.invoiceUpdates).toHaveLength(0);
    expect(h.subscriptionUpdates).toHaveLength(0);
    expect(h.events).toHaveLength(1);
  });
});

describe("POST /api/wompi/webhook — SIN rate limit (T6.2)", () => {
  it("ráfagas de Wompi nunca reciben 429: la protección es la firma", async () => {
    // El webhook lo golpea Wompi (no usuarios logueados), con reintentos
    // y ráfagas fuera de nuestro control. Un presupuesto por IP/usuario
    // dejaría caer eventos legítimos — una invoice pagada perdida es peor
    // que un 401. Su guarda es verifyEventSignature, y acá la fijamos:
    // 200 eventos con firma inválida son 200×401, jamás un 429.
    for (let i = 0; i < 200; i++) {
      const res = (await POST(
        eventRequest({
          event: "transaction.updated",
          data: {},
          timestamp: i,
          signature: { properties: [], checksum: "checksum-invalido" },
        }),
      )) as unknown as { status: number };
      expect(res.status).toBe(401);
    }
  });

  it("el handler no cablea checkRateLimit (scan estático anti-regresión)", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(
      join(process.cwd(), "src/app/api/wompi/webhook/route.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/checkRateLimit|rateLimitResponse|RATE_LIMITS/);
  });
});

describe("POST /api/wompi/webhook — depósitos de agendamiento (S6)", () => {
  const APPT_ID = "a0000000-0000-4000-8000-000000000001";
  const APPT_B_ID = "a0000000-0000-4000-8000-000000000002";

  function setupDeposit(overrides: Record<string, unknown> = {}) {
    h.paymentLinks[0] = {
      ...h.paymentLinks[0],
      deal_id: null,
      appointment_id: APPT_ID,
      name: "Abono: Consulta",
      amount_cents: 2_000_000,
    };
    h.appointments = [
      {
        id: APPT_ID,
        account_id: "acc-byoa-a",
        contact_id: "c-1",
        conversation_id: "conv-1",
        service_id: "svc-1",
        staff_id: "st-1",
        starts_at: "2030-01-04T15:00:00Z",
        ends_at: "2030-01-04T16:00:00Z",
        timezone: "America/Bogota",
        status: "pending_payment",
        price_cents: 5_000_000,
        deposit_amount_cents: 2_000_000,
        deposit_payment_link_id: null,
        deposit_paid_at: null,
        hold_expires_at: "2026-12-18T12:30:00Z",
        ...overrides,
      },
    ];
    h.appointmentEvents = [];
    h.appointmentReminders = [];
    h.schedulingSettings = [
      {
        account_id: "acc-byoa-a",
        timezone: "America/Bogota",
        reminders_enabled: true,
        reminder_offsets_min: [1440, 120],
        reminder_template_name: null,
        reminder_template_language: null,
        cancellation_policy_text: null,
        portal_enabled: true,
      },
    ];
    h.schedulingServices = [
      { id: "svc-1", account_id: "acc-byoa-a", name: "Consulta" },
    ];
    h.schedulingStaff = [
      { id: "st-1", account_id: "acc-byoa-a", name: "Ana" },
    ];
    h.calendarIntegrations = [];
  }

  function depositEvent(
    overrides: Record<string, unknown> = {},
    secret = SECRET_BYOA_A,
  ) {
    return signedEvent(
      byoaTxn({
        id: "txn-dep-1",
        payment_link_id: "gwlink-A",
        amount_in_cents: 2_000_000,
        ...overrides,
      }),
      "transaction.updated",
      secret,
    );
  }

  it("APPROVED confirma la cita, audita, programa recordatorios, avisa y NO toca deals", async () => {
    setupDeposit();
    const res = await postEvent(depositEvent());
    expect(res.status).toBe(200);

    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.appointments[0]).toMatchObject({
      status: "confirmed",
      hold_expires_at: null,
      deposit_payment_link_id: "pl-1",
      calendar_sync_status: "not_applicable",
    });
    expect(h.appointments[0].deposit_paid_at).toBeTruthy();

    // No corre la rama genérica de cobranza.
    expect(h.dealUpdates).toHaveLength(0);
    expect(h.deals.find((d) => d.id === "d-1")?.status).toBe("open");
    expect(h.usageCalls).toEqual([["acc-byoa-a", "appointments"]]);
    expect(h.sendCalls).toHaveLength(1);
    const text = String(h.sendCalls[0].params.contentText);
    expect(text).toContain("Tu cita quedó confirmada");
    expect(text).toContain("Consulta");
    expect(text).not.toMatch(/Confirmamos tu pago/);

    const types = h.appointmentEvents.map((e) => e.event_type);
    expect(types).toContain("deposit_paid");
    expect(h.appointmentReminders).toHaveLength(2);
    expect(h.appointmentReminders.every((r) => r.status === "pending")).toBe(
      true,
    );
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      account_id: "acc-byoa-a",
      user_id: "owner-a",
      type: "scheduling_deposit_paid",
    });
  });

  it("APPROVED con calendario conectado deja el outbox pendiente", async () => {
    setupDeposit();
    h.calendarIntegrations = [
      {
        id: "cal-1",
        account_id: "acc-byoa-a",
        staff_id: "st-1",
        status: "connected",
      },
    ];
    const res = await postEvent(depositEvent({ id: "txn-dep-cal" }));
    expect(res.status).toBe(200);
    expect(h.appointments[0].status).toBe("confirmed");
    expect(h.appointments[0].calendar_sync_status).toBe("pending");
    const depositPaid = h.appointmentEvents.find(
      (e) => e.event_type === "deposit_paid",
    );
    expect(depositPaid).toBeTruthy();
    // El evento deposit_paid no queda marcado como procesado de calendario.
    expect(depositPaid?.calendar_processed_at ?? null).toBeNull();
  });

  it("webhook APPROVED duplicado → un solo conjunto de efectos", async () => {
    setupDeposit();
    const ev = depositEvent();
    await postEvent(ev);
    await postEvent(ev);
    expect(h.appointmentEvents.filter((e) => e.event_type === "deposit_paid")).toHaveLength(1);
    expect(h.usageCalls).toEqual([["acc-byoa-a", "appointments"]]);
    expect(h.sendCalls).toHaveLength(1);
    expect(h.notifications).toHaveLength(1);
  });

  it("DECLINED mantiene la cita en pending_payment y el link open", async () => {
    setupDeposit();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await postEvent(
      depositEvent({ id: "txn-dep-2", status: "DECLINED" }),
    );
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("open");
    expect(h.appointments[0].status).toBe("pending_payment");
    expect(h.sendCalls).toHaveLength(0);
    expect(h.notifications).toHaveLength(0);
    expect(h.appointmentEvents).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("pago tardío sobre cita expirada → CRÍTICO SCHEDULING_DEPOSIT_LATE + owner, sin confirmar ni reembolsar", async () => {
    setupDeposit({
      status: "expired",
      hold_expires_at: null,
      cancel_reason: "deposit_timeout",
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postEvent(depositEvent({ id: "txn-dep-3" }));
    expect(res.status).toBe(200);
    expect(h.paymentLinks[0].status).toBe("paid");
    expect(h.appointments[0].status).toBe("expired");
    expect(h.appointments[0].deposit_paid_at).toBeNull();
    expect(h.sendCalls).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    expect(
      h.appointmentEvents.some((e) => e.event_type === "deposit_late_paid"),
    ).toBe(true);
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toMatchObject({
      type: "scheduling_deposit_late",
      account_id: "acc-byoa-a",
      user_id: "owner-a",
    });
    const critical = errSpy.mock.calls.some((c) => {
      const joined = c.map(String).join(" ");
      return (
        joined.includes("SCHEDULING_DEPOSIT_LATE") && joined.includes(APPT_ID)
      );
    });
    expect(critical).toBe(true);
  });

  it("pago tardío sobre cita cancelada tampoco reactiva", async () => {
    setupDeposit({ status: "cancelled", hold_expires_at: null });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postEvent(depositEvent({ id: "txn-dep-cancel" }));
    expect(res.status).toBe(200);
    expect(h.appointments[0].status).toBe("cancelled");
    expect(h.sendCalls).toHaveLength(0);
    expect(
      errSpy.mock.calls.some((c) =>
        c.some((arg) => String(arg).includes("SCHEDULING_DEPOSIT_LATE")),
      ),
    ).toBe(true);
  });

  it("cross-tenant: link de A con appointment_id de B no confirma la cita de B", async () => {
    setupDeposit();
    h.appointments = [
      {
        id: APPT_B_ID,
        account_id: "acc-byoa-b",
        contact_id: "c-2",
        conversation_id: null,
        service_id: "svc-b",
        staff_id: "st-b",
        starts_at: "2030-01-04T15:00:00Z",
        ends_at: "2030-01-04T16:00:00Z",
        timezone: "America/Bogota",
        status: "pending_payment",
        price_cents: 5_000_000,
        deposit_amount_cents: 2_000_000,
        hold_expires_at: "2026-12-18T12:30:00Z",
      },
    ];
    h.paymentLinks[0].appointment_id = APPT_B_ID;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postEvent(depositEvent({ id: "txn-dep-4" }));
    expect(res.status).toBe(200);
    expect(h.appointments[0].status).toBe("pending_payment");
    expect(h.sendCalls).toHaveLength(0);
    expect(h.usageCalls).toHaveLength(0);
    const critical = errSpy.mock.calls.some((c) =>
      c.some((arg) => String(arg).includes("SCHEDULING_DEPOSIT_LATE")),
    );
    expect(critical).toBe(true);
  });
});
