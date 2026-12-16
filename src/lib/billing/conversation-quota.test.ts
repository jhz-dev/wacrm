/**
 * Cuota mensual de conversaciones (migración 093): normalización de la
 * RPC, fail-closed sin lanzar, scoping por cuenta y elegibilidad de
 * resume.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ admin: null as unknown }));

vi.mock("./admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

import {
  canUseAiUnderConversationQuota,
  recordConversationInboundUsage,
} from "./conversation-quota";
import { currentPeriodKey } from "./usage";

type Row = Record<string, unknown>;
type ErrorMap = Record<string, { message: string } | null | undefined>;

function makeFakeDb(opts: {
  rpcData?: unknown;
  rpcError?: { message: string } | null;
  rpcThrows?: boolean;
  tables?: Record<string, Row[]>;
  errors?: ErrorMap;
} = {}) {
  const tables: Record<string, Row[]> = {
    conversation_quota_usage: [],
    subscriptions: [],
    plans: [],
    usage_counters: [],
    ...(opts.tables ?? {}),
  };
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  const queries: { table: string; filters: [string, unknown][] }[] = [];

  const matches = (row: Row, filters: [string, unknown][]) =>
    filters.every(([col, val]) => {
      if (Array.isArray(val)) return val.includes(row[col]);
      return row[col] === val;
    });

  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (opts.rpcThrows) throw new Error("rpc exploded");
      return { data: opts.rpcData ?? null, error: opts.rpcError ?? null };
    },
    from: (table: string) => {
      const record = { table, filters: [] as [string, unknown][] };
      queries.push(record);
      const rows = () => {
        const err = opts.errors?.[table];
        if (err) return { data: null, error: err };
        return {
          data: (tables[table] ?? [])
            .filter((row) => matches(row, record.filters))
            .map((row) => structuredClone(row)),
          error: null,
        };
      };
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          record.filters.push([col, val]);
          return chain;
        },
        in: (col: string, vals: unknown[]) => {
          record.filters.push([col, vals]);
          return chain;
        },
        order: () => chain,
        maybeSingle: async () => {
          const result = rows();
          return {
            data: result.error ? null : ((result.data as Row[])[0] ?? null),
            error: result.error,
          };
        },
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve().then(() => resolve(rows())),
      };
      return chain;
    },
  };

  return { db, rpcCalls, queries };
}

const PERIOD = currentPeriodKey();

beforeEach(() => {
  vi.restoreAllMocks();
  h.admin = null;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("recordConversationInboundUsage", () => {
  it("calls the RPC scoped to the account/conversation and normalizes a TABLE array row", async () => {
    const { db, rpcCalls } = makeFakeDb({
      rpcData: [
        {
          conversation_found: true,
          recorded: true,
          period: PERIOD,
          used: 3,
          quota_limit: 1000,
          within_quota: true,
          quota_exhausted: false,
          newly_exhausted: false,
          notified: false,
        },
      ],
    });

    const result = await recordConversationInboundUsage(
      db as never,
      "acc-1",
      "conv-1",
    );

    expect(rpcCalls).toEqual([
      {
        name: "record_inbound_conversation_usage",
        args: { p_account_id: "acc-1", p_conversation_id: "conv-1" },
      },
    ]);
    expect(result).toEqual({
      conversationFound: true,
      recorded: true,
      period: PERIOD,
      used: 3,
      quotaLimit: 1000,
      withinQuota: true,
      quotaExhausted: false,
      newlyExhausted: false,
      notified: false,
    });
  });

  it("accepts a bare object row and blocked/notification flags", async () => {
    const { db } = makeFakeDb({
      rpcData: {
        conversation_found: true,
        recorded: true,
        period: PERIOD,
        used: 1001,
        quota_limit: 1000,
        within_quota: false,
        quota_exhausted: true,
        newly_exhausted: false,
        notified: true,
      },
    });

    await expect(
      recordConversationInboundUsage(db as never, "acc-1", "conv-9"),
    ).resolves.toEqual({
      conversationFound: true,
      recorded: true,
      period: PERIOD,
      used: 1001,
      quotaLimit: 1000,
      withinQuota: false,
      quotaExhausted: true,
      newlyExhausted: false,
      notified: true,
    });
  });

  it("normalizes missing/partial fields to safe defaults", async () => {
    const { db } = makeFakeDb({
      rpcData: [{ conversation_found: true, within_quota: true }],
    });
    const result = await recordConversationInboundUsage(
      db as never,
      "acc-1",
      "conv-1",
    );
    expect(result).toEqual({
      conversationFound: true,
      recorded: false,
      period: PERIOD,
      used: 0,
      quotaLimit: null,
      withinQuota: true,
      quotaExhausted: false,
      newlyExhausted: false,
      notified: false,
    });
  });

  it("is fail-closed for AI on RPC error and never throws", async () => {
    const { db } = makeFakeDb({ rpcError: { message: "quota unavailable" } });
    const result = await recordConversationInboundUsage(
      db as never,
      "acc-1",
      "conv-1",
    );
    expect(result).toEqual({
      conversationFound: false,
      recorded: false,
      period: PERIOD,
      used: 0,
      quotaLimit: null,
      withinQuota: false,
      quotaExhausted: false,
      newlyExhausted: false,
      notified: false,
    });
    expect(console.error).toHaveBeenCalled();
  });

  it("is fail-closed on exception or empty row and never throws", async () => {
    const thrown = makeFakeDb({ rpcThrows: true });
    await expect(
      recordConversationInboundUsage(thrown.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ withinQuota: false, recorded: false });

    const empty = makeFakeDb({ rpcData: null });
    await expect(
      recordConversationInboundUsage(empty.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ withinQuota: false, conversationFound: false });
  });
});

describe("canUseAiUnderConversationQuota", () => {
  it("uses the current-period conversation row scoped to account and conversation", async () => {
    const { db, queries } = makeFakeDb({
      tables: {
        conversation_quota_usage: [
          {
            account_id: "acc-A",
            conversation_id: "conv-1",
            period: PERIOD,
            within_quota: false,
          },
          {
            account_id: "acc-B",
            conversation_id: "conv-1",
            period: PERIOD,
            within_quota: true,
          },
        ],
      },
    });

    await expect(
      canUseAiUnderConversationQuota(db as never, "acc-A", "conv-1"),
    ).resolves.toBe(false);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      table: "conversation_quota_usage",
      filters: [
        ["account_id", "acc-A"],
        ["conversation_id", "conv-1"],
        ["period", PERIOD],
      ],
    });

    await expect(
      canUseAiUnderConversationQuota(db as never, "acc-B", "conv-1"),
    ).resolves.toBe(true);
  });

  it("without a row: unlimited plan / no live subscription allows AI", async () => {
    const { db } = makeFakeDb({
      tables: {
        subscriptions: [
          {
            id: "sub-1",
            account_id: "acc-1",
            plan_id: "business",
            status: "active",
            trial_ends_at: null,
            current_period_start: "2026-12-01T00:00:00Z",
            current_period_end: "2027-01-01T00:00:00Z",
            cancel_at_period_end: false,
            payment_provider: "wompi",
          },
        ],
        plans: [
          {
            id: "business",
            name: "Business",
            price_cop_monthly: 200000,
            price_cop_yearly: null,
            modules: ["crm_ai"],
            max_agents: null,
            max_conversations_mo: null,
            ai_conversations_mo: null,
            ai_messages_mo: 10000,
            ai_max_per_conversation: 10,
          },
        ],
      },
    });

    h.admin = db;
    await expect(
      canUseAiUnderConversationQuota(db as never, "acc-1", "conv-1"),
    ).resolves.toBe(true);
    h.admin = null;
  });

  it("without a row: starter allows under the limit and blocks at/over it", async () => {
    const subscription = {
      id: "sub-1",
      account_id: "acc-1",
      plan_id: "starter",
      status: "active",
      trial_ends_at: null,
      current_period_start: "2026-12-01T00:00:00Z",
      current_period_end: "2027-01-01T00:00:00Z",
      cancel_at_period_end: false,
      payment_provider: "wompi",
    };
    const plan = {
      id: "starter",
      name: "Starter",
      price_cop_monthly: 90000,
      price_cop_yearly: null,
      modules: ["crm_ai"],
      max_agents: 2,
      max_conversations_mo: 1000,
      ai_conversations_mo: 30,
      ai_messages_mo: null,
      ai_max_per_conversation: 10,
    };

    const under = makeFakeDb({
      tables: {
        subscriptions: [subscription],
        plans: [plan],
        usage_counters: [
          {
            account_id: "acc-1",
            period: PERIOD,
            metric: "conversations",
            used: 999,
          },
        ],
      },
    });
    h.admin = under.db;
    await expect(
      canUseAiUnderConversationQuota(under.db as never, "acc-1", "conv-1"),
    ).resolves.toBe(true);

    const atLimit = makeFakeDb({
      tables: {
        subscriptions: [subscription],
        plans: [plan],
        usage_counters: [
          {
            account_id: "acc-1",
            period: PERIOD,
            metric: "conversations",
            used: 1000,
          },
        ],
      },
    });
    h.admin = atLimit.db;
    await expect(
      canUseAiUnderConversationQuota(atLimit.db as never, "acc-1", "conv-1"),
    ).resolves.toBe(false);
    h.admin = null;
  });

  it("fails closed on a usage lookup error or thrown query", async () => {
    const errorDb = makeFakeDb({
      errors: { conversation_quota_usage: { message: "db down" } },
    });
    await expect(
      canUseAiUnderConversationQuota(errorDb.db as never, "acc-1", "conv-1"),
    ).resolves.toBe(false);

    const throwing = {
      from: () => {
        throw new Error("boom");
      },
    };
    await expect(
      canUseAiUnderConversationQuota(throwing as never, "acc-1", "conv-1"),
    ).resolves.toBe(false);
  });
});
