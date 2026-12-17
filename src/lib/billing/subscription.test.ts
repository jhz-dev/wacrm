/**
 * Núcleo de suscripción: getCurrentSubscription / hasModule / startTrial.
 *
 * El cliente service-role se mockea (`./admin-client`) con un fake
 * encadenable — molde: los fakes de `auto-reply.test.ts` y
 * `fake-db.test-helper.ts`.
 *
 * Contrato clave (aceptación T2.1): `hasModule` es fail-closed —
 * ante error o excepción de la RPC devuelve false, NUNCA lanza.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  subRow: null as Record<string, unknown> | null,
  subError: null as { message: string } | null,
  planRow: null as Record<string, unknown> | null,
  rpcData: null as unknown,
  rpcError: null as { message: string } | null,
  rpcThrows: false,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  queries: [] as { table: string; filters: [string, unknown][] }[],
}));

vi.mock("./admin-client", () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const filters: [string, unknown][] = [];
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          filters.push([col, val]);
          return chain;
        },
        in: (col: string, vals: unknown) => {
          filters.push([col, vals]);
          return chain;
        },
        maybeSingle: async () => {
          h.queries.push({ table, filters });
          if (table === "subscriptions") {
            return { data: h.subRow, error: h.subError };
          }
          return { data: h.planRow, error: null };
        },
      };
      return chain;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args });
      if (h.rpcThrows) throw new Error("boom");
      return { data: h.rpcData, error: h.rpcError };
    },
  }),
}));

import {
  allowsByok,
  getCurrentSubscription,
  hasModule,
  startTrial,
} from "./subscription";

const SUB_ROW = {
  id: "sub-1",
  account_id: "acc-1",
  plan_id: "pro",
  status: "trialing",
  trial_ends_at: "2026-12-30T00:00:00Z",
  current_period_start: "2026-12-10T00:00:00Z",
  current_period_end: "2026-12-30T00:00:00Z",
  cancel_at_period_end: false,
  payment_provider: "wompi",
};

const PLAN_ROW = {
  id: "pro",
  name: "Pro",
  price_cop_monthly: 150000,
  price_cop_yearly: 1500000,
  modules: ["crm_ai", "collections", "scheduling"],
  max_agents: null,
  max_conversations_mo: null,
  ai_conversations_mo: 100,
  ai_messages_mo: null,
  ai_max_per_conversation: 10,
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.subRow = null;
  h.subError = null;
  h.planRow = null;
  h.rpcData = null;
  h.rpcError = null;
  h.rpcThrows = false;
  h.rpcCalls = [];
  h.queries = [];
});

describe("getCurrentSubscription", () => {
  it("devuelve null cuando la cuenta no tiene suscripción viva", async () => {
    await expect(getCurrentSubscription("acc-1")).resolves.toBeNull();
  });

  it("devuelve el dominio en camelCase con el plan anidado", async () => {
    h.subRow = SUB_ROW;
    h.planRow = PLAN_ROW;
    const sub = await getCurrentSubscription("acc-1");
    expect(sub).toMatchObject({
      id: "sub-1",
      accountId: "acc-1",
      planId: "pro",
      status: "trialing",
      trialEndsAt: "2026-12-30T00:00:00Z",
      cancelAtPeriodEnd: false,
      paymentProvider: "wompi",
    });
    expect(sub?.plan).toMatchObject({
      id: "pro",
      modules: ["crm_ai", "collections", "scheduling"],
      maxAgents: null,
      maxConversationsMo: null,
      aiConversationsMo: 100,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      priceCopMonthly: 150000,
    });
  });

  it("expone seats y downgrade programado (107) + billingInterval (111, default monthly)", async () => {
    h.subRow = {
      ...SUB_ROW,
      seats: 4,
      pending_plan_id: "free",
      pending_plan_at: "2027-01-10T00:00:00Z",
    };
    h.planRow = PLAN_ROW;
    const sub = await getCurrentSubscription("acc-1");
    expect(sub).toMatchObject({
      seats: 4,
      pendingPlanId: "free",
      pendingPlanAt: "2027-01-10T00:00:00Z",
      billingInterval: "monthly",
    });

    h.subRow = { ...SUB_ROW, billing_interval: "yearly" };
    const yearly = await getCurrentSubscription("acc-1");
    expect(yearly?.billingInterval).toBe("yearly");
  });

  it("filtra por la cuenta y los estados vivos (trialing/active/past_due)", async () => {
    h.subRow = SUB_ROW;
    h.planRow = PLAN_ROW;
    await getCurrentSubscription("acc-1");
    const q = h.queries.find((x) => x.table === "subscriptions");
    expect(q?.filters).toContainEqual(["account_id", "acc-1"]);
    expect(q?.filters).toContainEqual([
      "status",
      ["trialing", "active", "past_due"],
    ]);
  });

  it("falla cerrado: error de DB → null, sin lanzar", async () => {
    h.subError = { message: "db down" };
    await expect(getCurrentSubscription("acc-1")).resolves.toBeNull();
  });

  it("si el plan no existe en la tabla, igual devuelve la suscripción con plan null", async () => {
    h.subRow = SUB_ROW;
    h.planRow = null;
    const sub = await getCurrentSubscription("acc-1");
    expect(sub?.planId).toBe("pro");
    expect(sub?.plan).toBeNull();
  });
});

describe("hasModule", () => {
  it("true cuando la RPC confirma el módulo contratado", async () => {
    h.rpcData = true;
    await expect(hasModule("acc-1", "collections")).resolves.toBe(true);
    expect(h.rpcCalls).toEqual([
      {
        name: "account_has_module",
        args: { target_account_id: "acc-1", target_module: "collections" },
      },
    ]);
  });

  it("false cuando la cuenta no lo tiene (p.ej. past_due)", async () => {
    h.rpcData = false;
    await expect(hasModule("acc-1", "dian")).resolves.toBe(false);
  });

  it("fail-closed: error de la RPC → false", async () => {
    h.rpcError = { message: "permission denied" };
    await expect(hasModule("acc-1", "crm_ai")).resolves.toBe(false);
  });

  it("fail-closed: excepción de la RPC → false, nunca lanza", async () => {
    h.rpcThrows = true;
    await expect(hasModule("acc-1", "crm_ai")).resolves.toBe(false);
  });
});

describe("startTrial", () => {
  it("llama a start_trial con el plan pedido y devuelve el id de suscripción", async () => {
    h.rpcData = "sub-9";
    await expect(startTrial("acc-1", "business")).resolves.toBe("sub-9");
    expect(h.rpcCalls).toEqual([
      {
        name: "start_trial",
        args: { target_account_id: "acc-1", target_plan: "business" },
      },
    ]);
  });

  it("por defecto abre el trial Starter", async () => {
    h.rpcData = "sub-9";
    await startTrial("acc-1");
    expect(h.rpcCalls[0].args.target_plan).toBe("starter");
  });

  it("lanza cuando la RPC falla (doble trial, plan inválido)", async () => {
    h.rpcError = { message: "duplicate key value" };
    await expect(startTrial("acc-1", "pro")).rejects.toThrow(
      /duplicate key value/,
    );
  });
});


describe("allowsByok", () => {
  it("true cuando la RPC confirma plan con BYOK", async () => {
    h.rpcData = true;
    await expect(allowsByok("acc-1")).resolves.toBe(true);
    expect(h.rpcCalls).toEqual([
      {
        name: "account_allows_byok",
        args: { target_account_id: "acc-1" },
      },
    ]);
  });

  it("false cuando el plan no permite BYOK", async () => {
    h.rpcData = false;
    await expect(allowsByok("acc-1")).resolves.toBe(false);
  });

  it("fail-closed: error de la RPC → false", async () => {
    h.rpcError = { message: "permission denied" };
    await expect(allowsByok("acc-1")).resolves.toBe(false);
  });

  it("fail-closed: excepción de la RPC → false, nunca lanza", async () => {
    h.rpcThrows = true;
    await expect(allowsByok("acc-1")).resolves.toBe(false);
  });
});
