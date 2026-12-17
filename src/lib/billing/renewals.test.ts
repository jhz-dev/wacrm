/**
 * runDailyBilling — el corazón del cron de renovaciones (T3A.4).
 *
 * Lógica diaria fijada por el plan + D9:
 *   1. trials vencidos → past_due + notificación al owner
 *   2. vencidos con fuente tokenizada → invoice del nuevo período +
 *      cobro 3RI (recurrent)
 *   3. dunning: reintento inicial en el vencimiento + 3 reintentos en
 *      días 1/3/5 (referencia única por intento: <number>-R<n>)
 *   4. agotados (4 cobros fallidos) → invoice failed + past_due + notificación
 *   5. cancel_at_period_end → canceled, sin cobrar
 * Idempotencia: misma corrida dos veces el mismo día NO doble-cobra
 * (guarda de last_attempt_at + referencia única que Wompi rechaza).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { runDailyBilling } from "./renewals";
import type { PaymentGateway } from "./gateway";

const NOW = new Date("2027-01-10T12:00:00Z");

function makeGateway(resultOverride?: () => Record<string, unknown>) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    gw: {
      provider: "wompi",
      getAcceptance: vi.fn(async () => ({
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
        termsUrl: "t",
        habeasDataUrl: "h",
      })),
      createSource: vi.fn(),
      getSource: vi.fn(),
      charge: vi.fn(async (input: Record<string, unknown>) => {
        calls.push({ name: "charge", args: input });
        return (
          resultOverride?.() ?? {
            id: `txn-${calls.length}`,
            reference: input.reference,
            status: "approved",
            statusMessage: null,
            amountInCents: input.amountInCents,
            currency: "COP",
          }
        );
      }),
      getCharge: vi.fn(),
    } as unknown as PaymentGateway,
  };
}

interface State {
  subscriptions: Record<string, unknown>[];
  invoices: Record<string, unknown>[];
  plans: Record<string, unknown>[];
  accounts: Record<string, unknown>[];
  notifications: Record<string, unknown>[];
  updates: { table: string; id: unknown; patch: Record<string, unknown> }[];
  /** Simula un ganador concurrente: el PRIMER insert de billing_invoices
   *  choca 23505 (y deja la fila del ganador) para forzar el reintento. */
  invoiceNumberConflictOnce: boolean;
  /** F8: TODOS los numbers intentados en INSERTs de billing_invoices,
   *  en orden — permite assertear que el reintento tras 23505 usa un
   *  número distinto al primer intento. */
  attemptedInvoiceNumbers: string[];
  /** LOW-4: filtros de cada SELECT resuelto (then/maybeSingle), para
   *  inspeccionar las queries que emite la corrida. */
  queries: { table: string; filters: [string, unknown, string][] }[];
  /** Sello de created_at para las notifications insertadas (la DB real
   *  usa DEFAULT NOW(); la idempotencia por día de los avisos de trial
   *  lo necesita). */
  nowIso: string;
  /** L2: cuentas cuyo SELECT de dedupe de avisos de trial RECHAZA la
   *  corrida con un error transitorio (simula DB down por fila). */
  failDedupeForAccounts: string[];
  rpcCalls: { name: string; args: Record<string, unknown> }[];
}

/** Convierte un patrón SQL LIKE a RegExp (^…$, % → .*, _ → .). */
function likeToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\*]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`);
}

function makeDb(partial: Partial<State> = {}) {
  const s: State = {
    subscriptions: [],
    invoices: [],
    plans: [
      { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true },
      { id: "starter", name: "Starter", price_cop_monthly: 90000, is_active: true },
    ],
    accounts: [{ id: "acc-1", owner_user_id: "user-1", name: "Test" }],
    notifications: [],
    updates: [],
    invoiceNumberConflictOnce: false,
    attemptedInvoiceNumbers: [],
    queries: [],
    nowIso: NOW.toISOString(),
    failDedupeForAccounts: [],
    rpcCalls: [],
    ...partial,
  };
  let idCounter = 0;

  const db = {
    from(table: string) {
      const filters: [string, unknown, string][] = [];
      const matches = (rows: Record<string, unknown>[]) =>
        rows.filter((r) =>
          filters.every(([c, v, op]) => {
            if (op === "in") return (v as unknown[]).includes(r[c]);
            if (op === "lt") return String(r[c] ?? "") < String(v);
            if (op === "gt") return String(r[c] ?? "") > String(v);
            if (op === "gte") return String(r[c] ?? "") >= String(v);
            if (op === "like") return likeToRegex(String(v)).test(String(r[c] ?? ""));
            return r[c] === v;
          }),
        );
      const rows = (): Record<string, unknown>[] => {
        switch (table) {
          case "subscriptions": return s.subscriptions;
          case "billing_invoices": return s.invoices;
          case "plans": return s.plans;
          case "accounts": return s.accounts;
          case "notifications": return s.notifications;
          default: throw new Error(`tabla inesperada: ${table}`);
        }
      };
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (c: string, v: unknown) => { filters.push([c, v, "eq"]); return builder; },
        in: (c: string, v: unknown) => { filters.push([c, v, "in"]); return builder; },
        lt: (c: string, v: unknown) => { filters.push([c, v, "lt"]); return builder; },
        gt: (c: string, v: unknown) => { filters.push([c, v, "gt"]); return builder; },
        gte: (c: string, v: unknown) => { filters.push([c, v, "gte"]); return builder; },
        like: (c: string, v: unknown) => { filters.push([c, v, "like"]); return builder; },
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          // LOW-4: registrar los filtros de la query resuelta.
          s.queries.push({ table, filters: filters.map((f) => [...f]) });
          return { data: matches(rows())[0] ?? null, error: null };
        },
        then: (
          resolve: (r: {
            data: Record<string, unknown>[];
            error: null;
          }) => unknown,
          reject?: (e: unknown) => unknown,
        ) => {
          // Contrato thenable completo: await(builder) espera a que se
          // llame resolve O reject — un throw sin reject colgaría la
          // corrida para siempre (timeout).
          Promise.resolve()
            .then(() => {
              s.queries.push({ table, filters: filters.map((f) => [...f]) });
              // L2: error transitorio selectivo para el dedupe de avisos.
              if (
                table === "notifications" &&
                s.failDedupeForAccounts.some((acc) =>
                  filters.some(([c, v]) => c === "account_id" && v === acc),
                )
              ) {
                throw new Error("db down (transitorio)");
              }
              return resolve({ data: matches(rows()), error: null });
            })
            .catch((err) => reject?.(err));
        },
        insert: (rawRow: Record<string, unknown>) => {
          // La DB real sella created_at con DEFAULT NOW(); los avisos de
          // trial deduplican por día contra ese sello.
          const row =
            table === "notifications" && rawRow.created_at === undefined
              ? { ...rawRow, created_at: s.nowIso }
              : rawRow;
          // F8: registrar cada number intentado (antes de decidir el
          // resultado del INSERT).
          if (table === "billing_invoices") {
            s.attemptedInvoiceNumbers.push(String(row.number));
          }
          // FIX M2 (test): primer insert de invoice choca 23505 y deja la
          // fila del "ganador concurrente" para que el re-escaneo suba el
          // número y el reintento use uno distinto.
          if (table === "billing_invoices" && s.invoiceNumberConflictOnce) {
            s.invoiceNumberConflictOnce = false;
            idCounter += 1;
            const winner = { id: `${table}-gen-${idCounter}`, ...row };
            rows().push(winner);
            return {
              select: () => ({
                single: async () => ({
                  data: null,
                  error: {
                    code: "23505",
                    message:
                      'duplicate key value violates unique constraint "billing_invoices_number_key"',
                  },
                }),
              }),
            };
          }
          idCounter += 1;
          const stored = { id: `${table}-gen-${idCounter}`, ...row };
          rows().push(stored);
          return { select: () => ({ single: async () => ({ data: stored, error: null }) }) };
        },
        update: (patch: Record<string, unknown>) => ({
          eq: (c: string, id: unknown) => {
            s.updates.push({ table, id, patch });
            filters.push([c, id, "eq"]);
            for (const row of matches(rows())) Object.assign(row, patch);
            return Promise.resolve({ error: null });
          },
        }),
      };
      return builder;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      s.rpcCalls.push({ name, args });
      return { data: null, error: null };
    },
  };
  return { db: db as never, state: s };
}

function dueSub(overrides: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    account_id: "acc-1",
    plan_id: "pro",
    status: "active",
    trial_ends_at: null,
    current_period_start: "2026-12-09T00:00:00Z",
    current_period_end: "2027-01-09T00:00:00Z", // venció ayer
    cancel_at_period_end: false,
    payment_provider: "wompi",
    gateway_source_token: "src-1",
    gateway_customer_id: "owner@example.com",
    ...overrides,
  };
}

function openInvoice(overrides: Record<string, unknown> = {}) {
  return {
    id: "inv-1",
    account_id: "acc-1",
    subscription_id: "sub-1",
    number: "SUB-2027-000001",
    amount_cop: 150000,
    status: "open",
    period_start: "2027-01-09",
    period_end: "2027-02-09",
    due_date: "2027-01-14",
    attempts: 0,
    last_attempt_at: null,
    failure_code: null,
    gateway_transaction_id: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("runDailyBilling — trials vencidos", () => {
  it("trialing vencido → past_due + notificación al owner", async () => {
    const { db, state } = makeDb({
      subscriptions: [
        dueSub({ status: "trialing", trial_ends_at: "2027-01-05T00:00:00Z", gateway_source_token: null }),
      ],
    });
    const { gw } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.trialsExpired).toBe(1);
    expect(state.subscriptions[0].status).toBe("past_due");
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({
      account_id: "acc-1",
      user_id: "user-1",
      type: "billing_trial_ended",
    });
  });
});

describe("runDailyBilling — renovación feliz", () => {
  it("vencida con fuente → crea invoice del período nuevo, cobra 3RI y activa", async () => {
    const { db, state } = makeDb({ subscriptions: [dueSub()] });
    const { gw, calls } = makeGateway();

    const report = await runDailyBilling(db, gw, NOW);

    // Invoice del período nuevo, con número correlativo y monto de la DB.
    expect(state.invoices).toHaveLength(1);
    expect(state.invoices[0]).toMatchObject({
      account_id: "acc-1",
      subscription_id: "sub-1",
      amount_cop: 150000,
      period_start: "2027-01-09",
      period_end: "2027-02-09",
      status: "paid",
      attempts: 1,
    });
    expect(String(state.invoices[0].number)).toMatch(/^SUB-2027-\d{6}$/);

    // Cobro recurrente con referencia = número de la invoice.
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toMatchObject({
      amountInCents: 15_000_000,
      recurrent: true,
      sourceId: "src-1",
    });
    expect(String(calls[0].args.reference)).toBe(String(state.invoices[0].number));

    // Suscripción activa con el período nuevo + notificación de cobro.
    expect(state.subscriptions[0]).toMatchObject({
      status: "active",
      current_period_start: "2027-01-09",
      current_period_end: "2027-02-09",
    });
    expect(
      state.notifications.some((n) => n.type === "billing_renewal_paid"),
    ).toBe(true);
    expect(report.renewalsApproved).toBe(1);
  });

  it("correr dos veces el mismo día NO doble-cobra (idempotencia)", async () => {
    const { db, state } = makeDb({ subscriptions: [dueSub()] });
    const { gw, calls } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    // Segunda corrida: el período ya se renovó → no queda nada vencido.
    const report2 = await runDailyBilling(db, gw, NOW);
    expect(calls).toHaveLength(1);
    expect(state.invoices).toHaveLength(1);
    expect(report2.renewalsApproved).toBe(0);
  });

  it("misma invoice, segundo intento el mismo día → bloqueado por last_attempt_at", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [openInvoice({ attempts: 1, last_attempt_at: "2027-01-10T08:00:00Z", failure_code: "DECLINED: x" })],
    });
    const { gw, calls } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    expect(calls).toHaveLength(0);
    expect(state.invoices[0].attempts).toBe(1);
  });
});

describe("runDailyBilling — colisión de número de invoice (M2)", () => {
  it("INSERT 23505 → reintenta UNA vez con número distinto y renueva (no salta en silencio)", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub()],
      invoiceNumberConflictOnce: true, // el 1er insert choca contra un ganador concurrente
    });
    const { gw, calls } = makeGateway();

    const report = await runDailyBilling(db, gw, NOW);

    // Antes del fix: created=null se ignoraba → `if (!invoice) continue`
    // salteaba la renovación en silencio (renewalsApproved 0, sin cobro) y
    // el hueco se autoperpetuaba. Ahora reintenta con número fresco.
    expect(report.renewalsApproved).toBe(1);
    expect(calls).toHaveLength(1);

    const paid = state.invoices.find((i) => i.status === "paid");
    expect(paid).toBeTruthy();
    expect(String(paid!.number)).toMatch(/^SUB-2027-\d{6}$/);
    // El reintento NO reusó el número que chocó (SUB-2027-000001 del ganador).
    expect(String(paid!.number)).not.toBe("SUB-2027-000001");
    expect(String(paid!.number)).toBe("SUB-2027-000002");
    // F8: el fake registra los numbers intentados — tras el 23505, el
    // intento 2 DEBE usar un número distinto al intento 1 (si el código
    // reusara el número viejo, el segundo INSERT chocaría de nuevo en
    // una DB real y la renovación se perdería).
    expect(state.attemptedInvoiceNumbers).toHaveLength(2);
    expect(state.attemptedInvoiceNumbers[0]).toBe("SUB-2027-000001");
    expect(state.attemptedInvoiceNumbers[1]).not.toBe(
      state.attemptedInvoiceNumbers[0],
    );
    expect(state.attemptedInvoiceNumbers[1]).toBe("SUB-2027-000002");
  });
});

describe("runDailyBilling — dunning (D9: reintentos días 1/3/5)", () => {
  function declinedGateway() {
    return makeGateway(() => ({
      id: "txn-d",
      reference: "x",
      status: "declined",
      statusMessage: "Fondos insuficientes",
      amountInCents: 15_000_000,
      currency: "COP",
    }));
  }

  it("primer cobro DECLINED → attempts 1, failure_code, suscripción sigue active", async () => {
    const { db, state } = makeDb({ subscriptions: [dueSub()] });
    const { gw } = declinedGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(state.invoices[0]).toMatchObject({
      status: "open",
      attempts: 1,
    });
    expect(String(state.invoices[0].failure_code)).toContain("Fondos insuficientes");
    expect(state.subscriptions[0].status).toBe("active"); // dunning abierto
    expect(report.retries).toBe(1);
  });

  it("reintento del día 1 usa la referencia -R2", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [openInvoice({ attempts: 1, last_attempt_at: "2027-01-09T12:00:00Z", failure_code: "DECLINED" })],
    });
    const { gw, calls } = declinedGateway();
    await runDailyBilling(db, gw, NOW); // 2027-01-10 = vencimiento + 1 día
    expect(calls).toHaveLength(1);
    expect(calls[0].args.reference).toBe("SUB-2027-000001-R2");
    expect(state.invoices[0].attempts).toBe(2);
    expect(state.subscriptions[0].status).toBe("past_due"); // aún en dunning
  });

  it("antes del día del reintento no cobra (día 1/3/5 desde el vencimiento)", async () => {
    // attempts=2 → próximo reintento en vencimiento + 3 días = 2027-01-12.
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [openInvoice({ attempts: 2, last_attempt_at: "2027-01-10T12:00:00Z" })],
    });
    const { gw, calls } = declinedGateway();
    await runDailyBilling(db, gw, new Date("2027-01-11T12:00:00Z")); // día +2
    expect(calls).toHaveLength(0);
    await runDailyBilling(db, gw, new Date("2027-01-12T12:00:00Z")); // día +3
    expect(calls).toHaveLength(1);
    expect(calls[0].args.reference).toBe("SUB-2027-000001-R3");
  });

  it("agotar los 4 intentos → TRANSICIÓN active→past_due + invoice failed + notificación (F3)", async () => {
    // FIX F3 (test): el fixture ANTERIOR nacía past_due y esperaba
    // past_due — autoconfirmado, no probaba la transición. Ahora la sub
    // nace `active` con el período vencido y se agotan los intentos.
    const { db, state } = makeDb({
      subscriptions: [dueSub()], // nace ACTIVE, período venció el 01-09
      invoices: [openInvoice({ attempts: 3, last_attempt_at: "2027-01-12T12:00:00Z" })],
    });
    const { gw, calls } = declinedGateway();

    // Barrera negativa: día +4 (entre el 3.º y el 5.º día del schedule
    // 0/1/3/5) NO se cobra.
    await runDailyBilling(db, gw, new Date("2027-01-13T12:00:00Z"));
    expect(calls).toHaveLength(0);
    expect(state.subscriptions[0].status).toBe("active"); // todavía no penalizada
    expect(state.invoices[0].status).toBe("open");

    // Día +5: 4.º intento → agotado.
    const report = await runDailyBilling(db, gw, new Date("2027-01-14T12:00:00Z"));
    expect(calls).toHaveLength(1);
    expect(calls[0].args.reference).toBe("SUB-2027-000001-R4");
    expect(state.invoices[0].status).toBe("failed");
    // La TRANSICIÓN es la prueba: active → past_due al agotar.
    expect(state.subscriptions[0].status).toBe("past_due");
    expect(
      state.notifications.some((n) => n.type === "billing_payment_failed"),
    ).toBe(true);
    expect(report.exhausted).toBe(1);
  });

  it("un cobro de dunning APROBADO reactiva la suscripción", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [openInvoice({ attempts: 1, last_attempt_at: "2027-01-09T12:00:00Z" })],
    });
    const { gw } = makeGateway(); // approved por defecto
    await runDailyBilling(db, gw, NOW);
    expect(state.invoices[0].status).toBe("paid");
    expect(state.subscriptions[0]).toMatchObject({
      status: "active",
      current_period_end: "2027-02-09",
    });
  });
});

describe("runDailyBilling — dunning agotado NO renace (A1)", () => {
  it("sub past_due + invoice PAID del período → reactiva idempotente, 0 cobros (MED-3)", async () => {
    // Pago manual marcado paid por operador, o fallo transitorio del
    // UPDATE de sub tras invoice→paid: el período está pagado pero la
    // sub quedó past_due. A1 trataba paid igual que failed/void
    // (continue) → la sub no se reactivaba NUNCA (el webhook
    // early-returna en paid antes de activate). La corrida debe curar:
    // status active + períodos de la invoice, sin cobrar.
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [
        openInvoice({
          status: "paid",
          attempts: 1,
          paid_at: "2027-01-09T18:00:00Z",
          last_attempt_at: "2027-01-09T18:00:00Z",
          gateway_transaction_id: "txn-manual",
        }),
      ],
    });
    const { gw, calls } = makeGateway();

    await runDailyBilling(db, gw, NOW);

    expect(calls).toHaveLength(0); // cero cobros
    expect(state.invoices).toHaveLength(1); // cero invoices nuevas
    expect(state.subscriptions[0]).toMatchObject({
      status: "active",
      current_period_start: "2027-01-09",
      current_period_end: "2027-02-09",
    });
  });

  it("sub past_due + invoice failed del período → 0 cobros y 0 invoices nuevas", async () => {
    // El bug: el paso 4 buscaba SOLO invoices `open`. Una sub past_due
    // cuya invoice del período ya está `failed` (dunning agotado) no
    // matcheaba → el cron creaba una invoice NUEVA con attempts=0 y
    // reiniciaba el ciclo de 4 cobros… para siempre.
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [
        openInvoice({
          status: "failed",
          attempts: 4,
          last_attempt_at: "2027-01-14T12:00:00Z",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });
    const { gw, calls } = makeGateway();

    const report = await runDailyBilling(
      db,
      gw,
      new Date("2027-01-15T12:00:00Z"), // día siguiente al agotamiento
    );

    expect(calls).toHaveLength(0); // cero cobros
    expect(state.invoices).toHaveLength(1); // cero invoices nuevas
    expect(state.invoices[0].status).toBe("failed"); // la failed intacta
    expect(state.subscriptions[0].status).toBe("past_due");
    expect(report.renewalsApproved).toBe(0);
    expect(report.exhausted).toBe(0);
    expect(report.retries).toBe(0);
  });
});

describe("runDailyBilling — query del período (LOW-4)", () => {
  it("la busca de la invoice del período filtra TAMBIÉN por account_id (monta en idx_billing_invoices_account)", async () => {
    // Sin account_id, el filtro subscription_id+period_start no tiene
    // índice (061 solo crea idx_billing_invoices_account) → seq scan
    // por suscripción en la corrida diaria.
    const { db, state } = makeDb({
      subscriptions: [dueSub({ status: "past_due" })],
      invoices: [
        openInvoice({
          status: "failed",
          attempts: 4,
          last_attempt_at: "2027-01-14T12:00:00Z",
          failure_code: "DECLINED: Fondos insuficientes",
        }),
      ],
    });
    const { gw } = makeGateway();
    await runDailyBilling(db, gw, new Date("2027-01-15T12:00:00Z"));

    const periodQuery = state.queries.find(
      (q) =>
        q.table === "billing_invoices" &&
        q.filters.some(([c]) => c === "period_start"),
    );
    expect(periodQuery).toBeTruthy();
    expect(
      periodQuery!.filters.some(
        ([c, v]) => c === "account_id" && v === "acc-1",
      ),
    ).toBe(true);
    expect(
      periodQuery!.filters.some(
        ([c, v]) => c === "subscription_id" && v === "sub-1",
      ),
    ).toBe(true);
  });
});

describe("runDailyBilling — casos sin cobro", () => {
  it("cancel_at_period_end vencida → canceled, sin cobrar", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ cancel_at_period_end: true })],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(calls).toHaveLength(0);
    expect(state.subscriptions[0].status).toBe("canceled");
    expect(report.canceled).toBe(1);
  });

  it("vencida sin fuente tokenizada → past_due + notificación, sin cobrar", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ gateway_source_token: null })],
    });
    const { gw, calls } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    expect(calls).toHaveLength(0);
    expect(state.subscriptions[0].status).toBe("past_due");
    expect(
      state.notifications.some((n) => n.type === "billing_payment_failed"),
    ).toBe(true);
  });

  it("gateway no configurado → trials igual expiran, cobros se omiten", async () => {
    const { db, state } = makeDb({
      subscriptions: [
        dueSub({ status: "trialing", trial_ends_at: "2027-01-05T00:00:00Z", gateway_source_token: null }),
        dueSub({ id: "sub-2" }),
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialsExpired).toBe(1);
    expect(state.subscriptions[0].status).toBe("past_due");
    // La renovación con fuente quedó intacta (no hay pasarela).
    expect(state.subscriptions[1].status).toBe("active");
    expect(state.invoices).toHaveLength(0);
    expect(report.gatewayConfigured).toBe(false);
  });
});

// ============================================================
// Avisos preventivos de fin de trial (T5.2): D-3 y D-1 antes de
// trial_ends_at, in-app al owner, idempotentes por día. NOW corre
// 2027-01-10T12:00Z — las fechas de los fixtures caen exactas o
// fraccionadas para cubrir el ceil de trialDaysLeft.
// ============================================================

describe("runDailyBilling — avisos preventivos D-3/D-1", () => {
  function trialingSub(trialEnds: string, overrides: Record<string, unknown> = {}) {
    return dueSub({
      status: "trialing",
      trial_ends_at: trialEnds,
      current_period_end: trialEnds,
      gateway_source_token: null,
      ...overrides,
    });
  }

  it("trial que termina en 3 días exactos → notificación billing_trial_reminder al owner", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({
      account_id: "acc-1",
      user_id: "user-1",
      type: "billing_trial_reminder",
    });
    // El trial NO se toca: sigue trialing, sin transición de estado.
    expect(state.subscriptions[0].status).toBe("trialing");
  });

  it("fracción de día cuenta hacia arriba: 2.5 días → D-3 avisa", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T00:00:00Z")],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(1);
  });

  it("1 día exacto → D-1 avisa", async () => {
    const { db } = makeDb({
      subscriptions: [trialingSub("2027-01-11T12:00:00Z")],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
  });

  it.each([
    ["2 días exactos", "2027-01-12T12:00:00Z"],
    ["1.25 días (ceil → 2)", "2027-01-11T18:00:00Z"],
    ["4 días exactos", "2027-01-14T12:00:00Z"],
    ["5 días", "2027-01-15T12:00:00Z"],
  ])("%s → fuera de la ventana D-3/D-1, sin aviso", async (_label, trialEnds) => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub(trialEnds)],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(0);
  });

  // K2c FIX 2: el dedupe es por BUCKET de 20h, no "alguna vez existió" —
  // un aviso de ayer (fuera del bucket) NO bloquea el aviso legítimo
  // de hoy. Si alguien quita el .gte(created_at), este test enrojece.
  it("reminder de AYER (26h, fuera del bucket) → permite el aviso nuevo de hoy", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
      notifications: [
        {
          id: "n-ayer",
          account_id: "acc-1",
          user_id: "user-1",
          type: "billing_trial_reminder",
          title: "x",
          body: "y",
          created_at: "2027-01-09T10:00:00Z", // NOW - 26h = ayer
        },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(2);
  });

  it("trial ya vencido → transición past_due + trial_ended, SIN reminder (ventanas disjuntas)", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-05T00:00:00Z")],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialsExpired).toBe(1);
    expect(report.trialReminders).toBe(0);
    expect(state.notifications.map((n) => n.type)).toEqual([
      "billing_trial_ended",
    ]);
  });

  it("idempotente por día: segunda corrida el mismo día NO duplica la notificación", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
    });
    const first = await runDailyBilling(db, null, NOW);
    const second = await runDailyBilling(db, null, NOW);
    expect(first.trialReminders).toBe(1);
    expect(second.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(1);
  });

  it("aviso preexistente dentro del bucket (otra corrida) → no vuelve a notificar", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
      notifications: [
        {
          id: "n-1",
          account_id: "acc-1",
          user_id: "user-1",
          type: "billing_trial_reminder",
          title: "x",
          body: "y",
          created_at: "2027-01-10T06:00:00Z",
        },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(1);
  });

  // L1: el dedupe por día UTC (dateOnly) permitía duplicados cuando dos
  // corridas caían a lado y lado de la medianoche UTC. El bucket es una
  // ventana rodante de 20h sobre created_at: mayor que cualquier
  // separación de doble corrida same-day, menor que la separación
  // mínima entre dos avisos legítimos D-3→D-1 (~24h+).
  it("dos corridas que cruzan medianoche UTC → UNA sola notificación (bucket 20h)", async () => {
    const NOW1 = new Date("2027-01-10T23:00:00Z");
    const NOW2 = new Date("2027-01-11T01:00:00Z"); // 2h después, otro día UTC
    const { db, state } = makeDb({
      // trial_ends_at elegido para que ceil dé 3 en ambas corridas
      // (2d22h y 2d20h restantes → ventana (2d,3d] de D-3).
      subscriptions: [trialingSub("2027-01-13T21:00:00Z")],
      nowIso: NOW1.toISOString(), // la DB sella created_at con NOW()
    });
    const first = await runDailyBilling(db, null, NOW1);
    const second = await runDailyBilling(db, null, NOW2);
    expect(first.trialReminders).toBe(1);
    expect(second.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(1);
  });

  it("aviso de hace 19h → dentro del bucket, no duplica", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
      notifications: [
        {
          id: "n-1",
          account_id: "acc-1",
          user_id: "user-1",
          type: "billing_trial_reminder",
          title: "x",
          body: "y",
          created_at: "2027-01-09T17:00:00Z", // NOW - 19h
        },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(1);
  });

  it("aviso de hace 21h → fuera del bucket, permite el aviso nuevo", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
      notifications: [
        {
          id: "n-1",
          account_id: "acc-1",
          user_id: "user-1",
          type: "billing_trial_reminder",
          title: "x",
          body: "y",
          created_at: "2027-01-09T15:00:00Z", // NOW - 21h
        },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(2);
  });

  it("un billing_trial_ended anterior NO cuenta como aviso preventivo (dedupe por type)", async () => {
    const { db, state } = makeDb({
      subscriptions: [trialingSub("2027-01-13T12:00:00Z")],
      notifications: [
        {
          id: "n-0",
          account_id: "acc-1",
          user_id: "user-1",
          type: "billing_trial_ended",
          title: "x",
          body: "y",
          created_at: "2027-01-10T06:00:00Z",
        },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(2);
  });

  // L2: sin try/catch por fila, un error transitorio del dedupe SELECT
  // abortaba runDailyBilling entero y las cuentas siguientes perdían SU
  // aviso para siempre (daysLeft sale de {3,1} al día siguiente).
  it("dedupe SELECT que falla en una sub → la corrida sigue y la otra cuenta recibe su aviso", async () => {
    const { db, state } = makeDb({
      subscriptions: [
        trialingSub("2027-01-13T12:00:00Z"),
        trialingSub("2027-01-13T12:00:00Z", { id: "sub-2", account_id: "acc-2" }),
      ],
      accounts: [
        { id: "acc-1", owner_user_id: "user-1", name: "Uno" },
        { id: "acc-2", owner_user_id: "user-2", name: "Dos" },
      ],
      failDedupeForAccounts: ["acc-1"],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(1);
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0]).toMatchObject({
      account_id: "acc-2",
      user_id: "user-2",
      type: "billing_trial_reminder",
    });
    // El fallo de la fila 1 queda logueado (spy de console.error del beforeEach).
    expect(console.error).toHaveBeenCalled();
  });

  it("subs active/past_due no reciben avisos de trial", async () => {    const { db, state } = makeDb({
      subscriptions: [
        dueSub({ id: "sub-a", status: "active", current_period_end: "2027-02-09T00:00:00Z" }),
        dueSub({ id: "sub-p", status: "past_due", current_period_end: "2027-02-09T00:00:00Z" }),
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(0);
    expect(
      state.notifications.filter((n) => n.type === "billing_trial_reminder"),
    ).toHaveLength(0);
  });
});


describe("runDailyBilling — planes Free excluidos", () => {
  it("suscripción Free vencida no recibe cobro, invoice, past_due ni notificación", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ plan_id: "free", status: "active" })],
      plans: [
        { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true, is_free: false },
        { id: "free", name: "Free", price_cop_monthly: 0, is_active: true, is_free: true },
      ],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report).toMatchObject({
      trialsExpired: 0,
      renewalsApproved: 0,
      pendingCharges: 0,
      retries: 0,
      exhausted: 0,
      skippedNoSource: 0,
    });
    expect(calls).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    expect(state.invoices).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
    expect(state.subscriptions[0].status).toBe("active");
  });

  it("suscripción con plan free marcada trialing vencida tampoco pasa a past_due", async () => {
    const { db, state } = makeDb({
      subscriptions: [
        dueSub({
          plan_id: "free",
          status: "trialing",
          trial_ends_at: "2027-01-05T00:00:00Z",
          gateway_source_token: null,
        }),
      ],
      plans: [
        { id: "free", name: "Free", price_cop_monthly: 0, is_active: true, is_free: true },
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialsExpired).toBe(0);
    expect(state.updates).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
  });

  it("renovación de plan pago persiste plan_id en la invoice", async () => {
    const { db, state } = makeDb({ subscriptions: [dueSub()] });
    const { gw } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    expect(state.invoices[0]).toMatchObject({ plan_id: "pro" });
  });
});

describe("runDailyBilling — Business por asientos (107)", () => {
  const businessPlan = {
    id: "business",
    name: "Business",
    price_cop_monthly: 249000,
    price_cop_yearly: 2739000,
    max_agents: null,
    included_seats: 2,
    extra_seat_price_cop_monthly: 69000,
    extra_seat_price_cop_yearly: 759000,
    is_active: true,
    is_free: false,
  };

  it("renueva Business con base + asientos extra según subscriptions.seats", async () => {
    const { db, state } = makeDb({
      plans: [businessPlan],
      subscriptions: [
        dueSub({
          plan_id: "business",
          seats: 4,
          current_period_end: "2027-01-09T00:00:00Z",
        }),
      ],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.renewalsApproved).toBe(1);
    // 249.000 + 2×69.000 = 387.000 COP
    expect(state.invoices[0]).toMatchObject({
      plan_id: "business",
      amount_cop: 387000,
      seats: 4,
    });
    const charge = calls.find((c) => c.name === "charge")!.args;
    expect(charge.amountInCents).toBe(38_700_000);
  });

  it("invoice de plan fijo no multiplica precio aunque tenga seats", async () => {
    const { db, state } = makeDb({
      subscriptions: [dueSub({ plan_id: "pro", seats: 5 })],
      plans: [
        {
          id: "pro",
          name: "Pro",
          price_cop_monthly: 150000,
          price_cop_yearly: 1650000,
          max_agents: 5,
          included_seats: 5,
          extra_seat_price_cop_monthly: null,
          extra_seat_price_cop_yearly: null,
          is_active: true,
          is_free: false,
        },
      ],
    });
    const { gw } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    expect(state.invoices[0]).toMatchObject({ amount_cop: 150000, seats: 5 });
  });
});

describe("runDailyBilling — facturación anual (111)", () => {
  const annualProPlan = {
    id: "pro",
    name: "Pro",
    price_cop_monthly: 150000,
    price_cop_yearly: 1650000,
    max_agents: 5,
    included_seats: 5,
    extra_seat_price_cop_monthly: null,
    extra_seat_price_cop_yearly: null,
    is_active: true,
    is_free: false,
  };
  const annualBusinessPlan = {
    id: "business",
    name: "Business",
    price_cop_monthly: 249000,
    price_cop_yearly: 2739000,
    max_agents: null,
    included_seats: 2,
    extra_seat_price_cop_monthly: 69000,
    extra_seat_price_cop_yearly: 759000,
    is_active: true,
    is_free: false,
  };

  it("suscripción yearly renueva con precio anual y extiende +1 año", async () => {
    const { db, state } = makeDb({
      plans: [annualProPlan],
      subscriptions: [
        dueSub({
          plan_id: "pro",
          billing_interval: "yearly",
          current_period_end: "2027-01-09T00:00:00Z",
        }),
      ],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.renewalsApproved).toBe(1);
    expect(state.invoices[0]).toMatchObject({
      plan_id: "pro",
      amount_cop: 1650000,
      billing_interval: "yearly",
      period_start: "2027-01-09",
      period_end: "2028-01-09",
    });
    expect(calls[0].args.amountInCents).toBe(165_000_000);
    expect(state.subscriptions[0]).toMatchObject({
      status: "active",
      current_period_end: "2028-01-09",
      billing_interval: "yearly",
    });
  });

  it("Business anual con asientos extra: base 2.739.000 + 2 × 759.000 = 4.257.000 COP", async () => {
    const { db, state } = makeDb({
      plans: [annualBusinessPlan],
      subscriptions: [
        dueSub({
          plan_id: "business",
          seats: 4,
          billing_interval: "yearly",
          current_period_end: "2027-01-09T00:00:00Z",
        }),
      ],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.renewalsApproved).toBe(1);
    expect(state.invoices[0]).toMatchObject({
      plan_id: "business",
      amount_cop: 4257000,
      seats: 4,
      billing_interval: "yearly",
      period_start: "2027-01-09",
      period_end: "2028-01-09",
    });
    expect(calls[0].args.amountInCents).toBe(425_700_000);
  });

  it("suscripción sin billing_interval (legacy) renueva mensual como siempre", async () => {
    const { db, state } = makeDb({ subscriptions: [dueSub()] });
    const { gw } = makeGateway();
    await runDailyBilling(db, gw, NOW);
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 150000,
      billing_interval: "monthly",
      period_end: "2027-02-09",
    });
  });

  it("dunning/reintento de una invoice anual conserva monto e intervalo", async () => {
    const { db, state } = makeDb({
      plans: [annualProPlan],
      subscriptions: [
        dueSub({
          plan_id: "pro",
          status: "past_due",
          billing_interval: "yearly",
          current_period_end: "2027-01-09T00:00:00Z",
        }),
      ],
      invoices: [
        openInvoice({
          amount_cop: 1650000,
          billing_interval: "yearly",
          period_end: "2028-01-09",
          attempts: 1,
          last_attempt_at: "2027-01-09T08:00:00Z",
          failure_code: "DECLINED: x",
        }),
      ],
    });
    const { gw, calls } = makeGateway(() => ({
      id: "txn-annual-retry",
      reference: "SUB-2027-000001-R2",
      status: "declined",
      statusMessage: "Fondos insuficientes",
      amountInCents: 165000000,
      currency: "COP",
    }));
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.retries).toBe(1);
    expect(calls[0].args.amountInCents).toBe(165_000_000);
    expect(state.invoices[0]).toMatchObject({
      amount_cop: 1650000,
      billing_interval: "yearly",
      period_end: "2028-01-09",
      attempts: 2,
      failure_code: "DECLINED: Fondos insuficientes",
    });
  });
});

describe("runDailyBilling — downgrade programado a Free (107)", () => {
  const freePlan = {
    id: "free",
    name: "Free",
    price_cop_monthly: 0,
    is_active: true,
    is_free: true,
  };

  it("vencida con pending_plan_id=free due → aplica RPC sin cobrar ni invoice", async () => {
    const { db, state } = makeDb({
      plans: [
        { id: "pro", name: "Pro", price_cop_monthly: 150000, is_active: true },
        freePlan,
      ],
      subscriptions: [
        dueSub({
          pending_plan_id: "free",
          pending_plan_at: "2027-01-09T00:00:00Z",
        }),
      ],
    });
    const { gw, calls } = makeGateway();
    const report = await runDailyBilling(db, gw, NOW);
    expect(report.downgraded).toBe(1);
    expect(report.renewalsApproved).toBe(0);
    expect(state.rpcCalls).toEqual([
      {
        name: "apply_scheduled_downgrade",
        args: { p_subscription_id: "sub-1" },
      },
    ]);
    expect(calls).toHaveLength(0);
    expect(state.invoices).toHaveLength(0);
    expect(
      state.updates.some((u) => u.table === "subscriptions" && u.patch.status === "past_due"),
    ).toBe(false);
  });

  it("trial vencido con downgrade programado → Free (no past_due/notificación)", async () => {
    const { db, state } = makeDb({
      plans: [
        { id: "business", name: "Business", price_cop_monthly: 249000, is_active: true },
        freePlan,
      ],
      subscriptions: [
        dueSub({
          plan_id: "business",
          status: "trialing",
          trial_ends_at: "2027-01-05T00:00:00Z",
          current_period_end: "2027-01-05T00:00:00Z",
          pending_plan_id: "free",
          pending_plan_at: "2027-01-05T00:00:00Z",
          gateway_source_token: null,
        }),
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.downgraded).toBe(1);
    expect(report.trialsExpired).toBe(0);
    expect(state.rpcCalls[0]).toEqual({
      name: "apply_scheduled_downgrade",
      args: { p_subscription_id: "sub-1" },
    });
    expect(state.notifications).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it("trial con downgrade programado no recibe recordatorio de pago D-3/D-1", async () => {
    const { db, state } = makeDb({
      plans: [
        { id: "business", name: "Business", price_cop_monthly: 249000, is_active: true },
        freePlan,
      ],
      subscriptions: [
        dueSub({
          plan_id: "business",
          status: "trialing",
          trial_ends_at: "2027-01-13T12:00:00Z", // NOW + 3 días
          current_period_end: "2027-01-13T12:00:00Z",
          pending_plan_id: "free",
          pending_plan_at: "2027-01-13T12:00:00Z",
        }),
      ],
    });
    const report = await runDailyBilling(db, null, NOW);
    expect(report.trialReminders).toBe(0);
    expect(state.notifications).toHaveLength(0);
  });
});
