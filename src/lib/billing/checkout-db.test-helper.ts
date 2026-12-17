/**
 * Fakes compartidos de `runCheckout` (extraídos de checkout.test.ts
 * sin cambio de comportamiento, D2b FIX 4) para que las suites de
 * propiedad — p.ej. src/lib/billing/cross-tenant.test.ts — puedan
 * correr la orquestación REAL de checkout contra el mismo fake fiel:
 *
 *  - UPDATE condicional: el patch se aplica solo a las filas que
 *    matchean TODOS los .eq() encadenados, en el momento del await
 *    (la base del claim atómico del reintento).
 *  - UNIQUE(number) en billing_invoices como en Postgres (061): el
 *    segundo INSERT con el mismo número choca 23505.
 *  - SELECTs devuelven snapshots (copias), no filas vivas.
 *  - thenables: `await from().select().eq()` resuelve { data, error }
 *    con todas las filas matcheadas (contrato supabase-js que usa
 *    voidStaleOpenInvoices).
 */
import { vi } from "vitest";

/** Convierte un patrón SQL LIKE a RegExp (^…$, % → .*, _ → .). */
export function likeToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\*]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`);
}

export function makeFakeGateway(overrides: Partial<Record<string, unknown>> = {}) {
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

export interface DbState {
  plans: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  invoices: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  profiles: Record<string, unknown>[];
  account_invitations: Record<string, unknown>[];
  subInsertError: { code: string; message: string } | null;
  /** Inyecta fallo en el UPDATE de subscriptions (activación, M3a). */
  subUpdateError: { code: string; message: string } | null;
  /** Inyecta fallo en el UPDATE invoice→paid (M3b). */
  invoicePaidUpdateError: { code: string; message: string } | null;
  insertedSubs: Record<string, unknown>[];
  updates: { table: string; id: unknown; patch: Record<string, unknown> }[];
  /** HIGH-1b: hook de concurrencia — se dispara UNA vez cuando un
   *  SELECT listado (thenable) de billing_invoices ya computó sus filas
   *  pero antes de resolverlas. Permite al test mutar el estado entre
   *  el SELECT y el UPDATE siguiente (como haría un webhook concurrente). */
  onInvoicesListSelect: (() => void) | null;
}

export function makeCheckoutDb(state: Partial<DbState> = {}) {
  const s: DbState = {
    plans: [
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1650000,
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
    sessions: [],
    profiles: [],
    account_invitations: [],
    subInsertError: null,
    subUpdateError: null,
    invoicePaidUpdateError: null,
    insertedSubs: [],
    updates: [],
    onInvoicesListSelect: null,
    ...state,
  };
  let idCounter = 0;

  const db = {
    from(table: string) {
      const filters: [string, unknown, string][] = [];
      const matches = (rows: Record<string, unknown>[]) =>
        rows.filter((r) =>
          filters.every(([c, v, op]) => {
            if (op === "in") return (v as unknown[]).includes(r[c]);
            if (op === "is") {
              return v === null ? r[c] === null || r[c] === undefined : r[c] === v;
            }
            if (op === "gt") return String(r[c] ?? "") > String(v);
            if (op === "lt") return String(r[c] ?? "") < String(v);
            if (op === "like")
              return likeToRegex(String(v)).test(String(r[c] ?? ""));
            return r[c] === v;
          }),
        );
      const rowsOf = (): Record<string, unknown>[] => {
        switch (table) {
          case "plans":
            return s.plans;
          case "subscriptions":
            return s.subscriptions;
          case "checkout_sessions":
            return s.sessions;
          case "billing_invoices":
            return s.invoices;
          case "profiles":
            return s.profiles;
          case "account_invitations":
            return s.account_invitations;
          default:
            throw new Error(`tabla inesperada: ${table}`);
        }
      };
      // Los SELECT devuelven SNAPSHOTS (copias), no las filas vivas:
      // dos runCheckout concurrentes son dos conexiones Postgres
      // independientes y no deben autoconfirmar la carrera compartiendo
      // objetos mutables.
      const snapshot = (row: Record<string, unknown> | undefined) =>
        row ? { ...row } : null;
      const builder: Record<string, unknown> = {
        select: (_cols?: unknown, _opts?: unknown) => builder,
        eq: (c: string, v: unknown) => {
          filters.push([c, v, "eq"]);
          return builder;
        },
        in: (c: string, v: unknown) => {
          filters.push([c, v, "in"]);
          return builder;
        },
        like: (c: string, p: unknown) => {
          filters.push([c, p, "like"]);
          return builder;
        },
        is: (c: string, v: unknown) => {
          filters.push([c, v, "is"]);
          return builder;
        },
        gt: (c: string, v: unknown) => {
          filters.push([c, v, "gt"]);
          return builder;
        },
        lt: (c: string, v: unknown) => {
          filters.push([c, v, "lt"]);
          return builder;
        },
        order: () => builder,
        limit: () => builder,
        // Los builders reales de Supabase son thenables: `await
        // from().select().eq()` resuelve { data, error } con TODAS las
        // filas matcheadas (el fake debe respetar ese contrato — M4 lo
        // usa para listar invoices open previas).
        then: (
          resolve: (r: {
            data: Record<string, unknown>[];
            error: null;
          }) => unknown,
        ) =>
          Promise.resolve().then(() => {
            const data = matches(rowsOf()).map((r) => ({ ...r }));
            // HIGH-1b: las filas YA se leyeron; el hook simula una
            // escritura concurrente (webhook) que aterriza entre este
            // SELECT y el UPDATE siguiente del caller.
            if (table === "billing_invoices" && s.onInvoicesListSelect) {
              const cb = s.onInvoicesListSelect;
              s.onInvoicesListSelect = null;
              cb();
            }
            resolve({ data, error: null });
          }),
        maybeSingle: async () => ({
          data: snapshot(matches(rowsOf())[0]),
          error: null,
        }),
        single: async () => ({
          data: snapshot(matches(rowsOf())[0]),
          error: null,
        }),
        insert: (row: Record<string, unknown>) => {
          if (table === "billing_invoices") {
            // UNIQUE(number) como en Postgres (061): el segundo INSERT
            // con el mismo número choca 23505.
            if (s.invoices.some((r) => r.number === row.number)) {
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
            const stored = { id: `inv-gen-${idCounter}`, ...row };
            s.invoices.push(stored);
            return {
              select: () => ({
                single: async () => ({ data: { ...stored }, error: null }),
              }),
            };
          }
          if (table === "subscriptions") {
            if (s.subInsertError) {
              const error = s.subInsertError;
              return {
                select: () => ({ single: async () => ({ data: null, error }) }),
              };
            }
            idCounter += 1;
            const stored = { id: `sub-gen-${idCounter}`, ...row };
            s.subscriptions.push(stored);
            s.insertedSubs.push(stored);
            return {
              select: () => ({
                single: async () => ({ data: { ...stored }, error: null }),
              }),
            };
          }
          if (table === "checkout_sessions") {
            idCounter += 1;
            const stored = { id: `ses-gen-${idCounter}`, ...row };
            s.sessions.push(stored);
            return {
              select: () => ({
                single: async () => ({ data: { ...stored }, error: null }),
              }),
            };
          }
          throw new Error(`insert inesperado en ${table}`);
        },
        update: (patch: Record<string, unknown>) => {
          // UPDATE condicional fiel a Postgres: el patch se aplica SOLO
          // a las filas que matchean TODOS los .eq() encadenados, en el
          // momento del await (no antes). 0 filas matcheadas = 0 filas
          // actualizadas — la base del claim atómico del reintento.
          // FIX M3 (test): errores de UPDATE inyectables.
          const runUpdate = (): {
            matched: Record<string, unknown>[];
            error: { code: string; message: string } | null;
          } => {
            if (table === "subscriptions" && s.subUpdateError) {
              return { matched: [], error: s.subUpdateError };
            }
            if (
              table === "billing_invoices" &&
              patch.status === "paid" &&
              s.invoicePaidUpdateError
            ) {
              return { matched: [], error: s.invoicePaidUpdateError };
            }
            const matched = matches(rowsOf());
            // Fiel a SQL: un UPDATE cuyo WHERE no matchea filas no
            // escribe nada — no se registra (HIGH-1b: el void
            // condicional que perdió la carrera no cuenta como update).
            if (matched.length > 0) {
              s.updates.push({ table, id: filters[0]?.[1], patch });
            }
            for (const row of matched) {
              Object.assign(row, patch);
            }
            return { matched, error: null };
          };
          const chain: Record<string, unknown> = {
            eq: (c: string, v: unknown) => {
              filters.push([c, v, "eq"]);
              return chain;
            },
            // RETURNING: filas matcheadas (copias) tras aplicar el patch.
            select: (_cols?: unknown) => ({
              then: (
                resolve: (r: {
                  data: Record<string, unknown>[];
                  error: unknown;
                }) => unknown,
              ) =>
                Promise.resolve().then(() => {
                  const { matched, error } = runUpdate();
                  resolve({ data: matched.map((r) => ({ ...r })), error });
                }),
            }),
            then: (
              resolve: (r: { data: null; error: unknown }) => unknown,
            ) =>
              Promise.resolve().then(() => {
                const { error } = runUpdate();
                resolve({ data: null, error });
              }),
          };
          return chain;
        },
      };
      return builder;
    },
  };
  return { db, state: s };
}
