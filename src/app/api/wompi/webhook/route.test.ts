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
  /** getWompiSecrets fakeado por cuenta (sin encrypt/decrypt real). */
  secretsByAccount: {} as Record<string, Record<string, unknown> | null>,
  secretsCalls: [] as string[],
  sendCalls: [] as { accountId: string; params: Record<string, unknown> }[],
  throwSend: null as Error | null,
  usageCalls: [] as [string, string][],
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
  }),
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      // Tablas de la rama BYOA (T3B.4): builder genérico select /
      // update(condicional por los .eq encadenados) / insert, con
      // registro de patches para afirmar transiciones y efectos.
      const tracked = (
        rows: Record<string, unknown>[],
        updates: { id: unknown; patch: Record<string, unknown> }[],
      ) => {
        const filters: [string, unknown][] = [];
        let op: "select" | "update" | "insert" = "select";
        let patch: Record<string, unknown> = {};
        let insertRow: Record<string, unknown> | null = null;
        const matches = () =>
          rows.filter((r) => filters.every(([c, v]) => r[c] === v));
        const execute = () => {
          if (op === "insert") {
            const row = {
              id: `gen-${rows.length + 1}`,
              ...insertRow,
            } as Record<string, unknown>;
            rows.push(row);
            return { data: [{ ...row }], error: null };
          }
          if (op === "update") {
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
          insert: (r: Record<string, unknown>) => {
            op = "insert";
            insertRow = r;
            return builder;
          },
          maybeSingle: async () => {
            const res = execute();
            return { data: res.data[0] ?? null, error: null };
          },
          then: (resolve: (r: ReturnType<typeof execute>) => unknown) =>
            Promise.resolve().then(() => resolve(execute())),
        };
        return builder;
      };
      if (table === "payment_links") return tracked(h.paymentLinks, h.linkUpdates);
      if (table === "deals") return tracked(h.deals, h.dealUpdates);
      if (table === "conversations") return tracked(h.conversations, []);
      if (table === "accounts") return tracked(h.accounts, []);
      if (table === "notifications") return tracked(h.notifications, []);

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
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, id: unknown) => {
              h.invoiceUpdates.push({ id, patch });
              const inv = h.invoices.find((i) => i.id === id);
              if (inv) Object.assign(inv, patch);
              return Promise.resolve({ error: null });
            },
          }),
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
  h.notifications = [];
  h.paymentLinks = [
    {
      id: "pl-1",
      account_id: "acc-byoa-a",
      contact_id: "c-1",
      deal_id: "d-1",
      gateway_link_id: "gwlink-A",
      name: "Camiseta partrio",
      amount_cents: 150_000,
      currency: "COP",
      status: "open",
      paid_at: null,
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
    });
    const text = String(h.sendCalls[0].params.contentText);
    expect(text).toContain("$1.500");
    expect(text).toContain("Camiseta partrio");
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
    expect(String(h.notifications[0].body)).toContain("Camiseta partrio");

    // Ledger con processed_at (misma tabla/semántica que suscripciones).
    expect(h.events).toHaveLength(1);
    expect(h.events[0].processed_at).toBeTruthy();

    // La suscripción partrio NO se toca en la rama BYOA.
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
    // evento de la suscripción partrio (invoice paid).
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
