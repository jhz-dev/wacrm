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

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => ({
    from(table: string) {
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
  ev.signature.checksum = eventChecksum(ev, TEST_SECRET)!;
  return ev;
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
