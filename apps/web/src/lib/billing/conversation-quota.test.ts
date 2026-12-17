/**
 * Cuota mensual de conversaciones (migración 093): normalización de la
 * RPC, fail-closed sin lanzar, scoping por cuenta y elegibilidad de
 * resume.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ admin: null as unknown }));

vi.mock("./admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

import {
  assertConversationSendAllowed,
  canUseAiUnderConversationQuota,
  ConversationQuotaExceededError,
  getConversationSendEntitlement,
  isConversationSendEnforcementEnabled,
  recordConversationInboundUsage,
} from "./conversation-quota";
import { currentPeriodKey } from "./usage";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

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
      let headCount = false;
      const matchedRows = () =>
        (tables[table] ?? []).filter((row) => matches(row, record.filters));
      const rows = () => {
        const err = opts.errors?.[table];
        if (err) return { data: null, error: err, count: null };
        return {
          data: headCount
            ? null
            : matchedRows().map((row) => structuredClone(row)),
          error: null,
          count: matchedRows().length,
        };
      };
      const chain: Record<string, unknown> = {
        select: (_cols?: unknown, selectOpts?: { head?: boolean }) => {
          if (selectOpts?.head) headCount = true;
          return chain;
        },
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
            data: result.error ? null : ((result.data as Row[] | null)?.[0] ?? null),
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
  __resetFeatureFlagsCacheForTests();
  h.admin = null;
  vi.unstubAllEnvs();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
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
            price_cop_monthly: 249000,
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

// ============================================================
// Conversation over-limit send gate (change conversation-overlimit-block)
// ============================================================

const SUB_STARTER = {
  id: "sub-1",
  account_id: "acc-1",
  plan_id: "starter",
  status: "active",
};
const SUB_BUSINESS = {
  id: "sub-1",
  account_id: "acc-1",
  plan_id: "business",
  status: "active",
};
const PLAN_STARTER = {
  id: "starter",
  max_conversations_mo: 2,
};
const PLAN_BUSINESS = {
  id: "business",
  max_conversations_mo: null,
};

function gateDb(opts: {
  rows?: Row[];
  subscriptions?: Row[];
  plans?: Row[];
  counters?: Row[];
  errors?: ErrorMap;
} = {}) {
  const fake = makeFakeDb({
    tables: {
      conversation_quota_usage: opts.rows ?? [],
      subscriptions: opts.subscriptions ?? [],
      plans: opts.plans ?? [],
      usage_counters: opts.counters ?? [],
    },
    errors: opts.errors,
  });
  h.admin = fake.db;
  return fake;
}

function row(overrides: Row = {}): Row {
  return {
    account_id: "acc-1",
    conversation_id: "conv-1",
    period: PERIOD,
    within_quota: false,
    ...overrides,
  };
}

function counter(used: number, overrides: Row = {}): Row {
  return {
    account_id: "acc-1",
    period: PERIOD,
    metric: "conversations",
    used,
    ...overrides,
  };
}

describe("isConversationSendEnforcementEnabled", () => {
  it("uses the DB flag and falls back to registry default ON on errors", async () => {
    await expect(
      isConversationSendEnforcementEnabled({}, { isEnabled: async () => true }),
    ).resolves.toBe(true);
    await expect(
      isConversationSendEnforcementEnabled(
        { accountId: "acc-1" },
        { isEnabled: async () => false },
      ),
    ).resolves.toBe(false);
    await expect(
      isConversationSendEnforcementEnabled(
        {},
        {
          isEnabled: async () => {
            throw new Error("db down");
          },
        },
      ),
    ).resolves.toBe(true);
  });
});

describe("getConversationSendEntitlement", () => {
  it("allows bypass and flag-off without touching the DB", async () => {
    const { db, queries } = gateDb();

    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1", { bypass: true }),
    ).resolves.toMatchObject({ allowed: true, reason: "bypass", period: PERIOD });
    expect(queries).toHaveLength(0);

    __setFeatureFlagForTests("conversation_send_enforcement", false);
    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: true, reason: "disabled" });
    expect(queries).toHaveLength(0);
  });

  it("allows a within_quota=true row without consulting plan/usage", async () => {
    const { db, queries } = gateDb({
      rows: [row({ within_quota: true })],
    });

    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toEqual({
      allowed: true,
      reason: "within_quota",
      period: PERIOD,
      limit: null,
      used: 0,
      withinQuota: true,
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      table: "conversation_quota_usage",
      filters: [
        ["account_id", "acc-1"],
        ["conversation_id", "conv-1"],
        ["period", PERIOD],
      ],
    });
  });

  it("denies a within_quota=false row when the plan limit is still full", async () => {
    const { db } = gateDb({
      rows: [
        row({ within_quota: false }),
        row({ conversation_id: "conv-2", within_quota: true }),
        row({ conversation_id: "conv-3", within_quota: true }),
        // Another tenant's row must not count toward this account.
        row({ account_id: "acc-2", conversation_id: "conv-x", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      counters: [counter(3), counter(99, { account_id: "acc-2" })],
    });

    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toEqual({
      allowed: false,
      reason: "over_limit",
      period: PERIOD,
      limit: 2,
      used: 3,
      withinQuota: false,
    });
  });

  it("promotes a blocked row on read when a live upgrade leaves free capacity", async () => {
    const { db } = gateDb({
      rows: [
        row({ within_quota: false }),
        row({ conversation_id: "conv-2", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [{ ...PLAN_STARTER, max_conversations_mo: 3 }],
      counters: [counter(2)],
    });

    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toEqual({
      allowed: true,
      reason: "promoted_capacity",
      period: PERIOD,
      limit: 3,
      used: 2,
      withinQuota: true,
    });
  });

  it("allows a blocked row when upgraded to an unlimited plan or legacy account", async () => {
    const unlimited = gateDb({
      rows: [row({ within_quota: false })],
      subscriptions: [SUB_BUSINESS],
      plans: [PLAN_BUSINESS],
    });
    await expect(
      getConversationSendEntitlement(unlimited.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({
      allowed: true,
      reason: "unlimited",
      limit: null,
      withinQuota: true,
    });

    const legacy = gateDb({
      rows: [row({ within_quota: false })],
    });
    await expect(
      getConversationSendEntitlement(legacy.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({
      allowed: true,
      reason: "legacy",
      limit: null,
      withinQuota: true,
    });
  });

  it("ignores a row from another period and evaluates the current month", async () => {
    const { db } = gateDb({
      rows: [
        row({ period: "2020-01-01", within_quota: false }),
        row({ period: PERIOD }),
        row({ conversation_id: "conv-2", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [{ ...PLAN_STARTER, max_conversations_mo: 1 }],
      counters: [counter(2), counter(50, { period: "2020-01-01" })],
    });

    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({
      allowed: false,
      reason: "over_limit",
      limit: 1,
      used: 2,
    });
  });

  it("without a row: allows when used < limit and denies when used >= limit", async () => {
    const under = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      counters: [counter(1)],
    });
    await expect(
      getConversationSendEntitlement(under.db as never, "acc-1", "conv-new"),
    ).resolves.toEqual({
      allowed: true,
      reason: "capacity_available",
      period: PERIOD,
      limit: 2,
      used: 1,
      withinQuota: true,
    });

    const atLimit = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      counters: [counter(2)],
    });
    await expect(
      getConversationSendEntitlement(atLimit.db as never, "acc-1", "conv-new"),
    ).resolves.toEqual({
      allowed: false,
      reason: "over_limit",
      period: PERIOD,
      limit: 2,
      used: 2,
      withinQuota: false,
    });

    const overLimit = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      counters: [counter(5)],
    });
    await expect(
      getConversationSendEntitlement(overLimit.db as never, "acc-1", "conv-new"),
    ).resolves.toMatchObject({ allowed: false, reason: "over_limit" });
  });

  it("without a row: missing usage counter means used=0; unlimited/legacy allow", async () => {
    const noCounter = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
    });
    await expect(
      getConversationSendEntitlement(noCounter.db as never, "acc-1", "conv-new"),
    ).resolves.toMatchObject({
      allowed: true,
      reason: "capacity_available",
      used: 0,
    });

    const unlimited = gateDb({
      subscriptions: [SUB_BUSINESS],
      plans: [PLAN_BUSINESS],
    });
    await expect(
      getConversationSendEntitlement(unlimited.db as never, "acc-1", "conv-new"),
    ).resolves.toMatchObject({ allowed: true, reason: "unlimited" });

    const legacy = gateDb();
    await expect(
      getConversationSendEntitlement(legacy.db as never, "acc-1", "conv-new"),
    ).resolves.toMatchObject({ allowed: true, reason: "legacy" });
  });

  it("fails closed on row lookup, plan lookup or usage counter errors", async () => {
    const rowError = gateDb({
      errors: { conversation_quota_usage: { message: "db down" } },
    });
    await expect(
      getConversationSendEntitlement(rowError.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });

    const planError = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      errors: { plans: { message: "plans down" } },
    });
    await expect(
      getConversationSendEntitlement(planError.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });

    const subError = gateDb({
      rows: [row()],
      errors: { subscriptions: { message: "subs down" } },
    });
    await expect(
      getConversationSendEntitlement(subError.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });

    const counterError = gateDb({
      subscriptions: [SUB_STARTER],
      plans: [PLAN_STARTER],
      errors: { usage_counters: { message: "counters down" } },
    });
    await expect(
      getConversationSendEntitlement(counterError.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });
  });

  it("fails closed when the DB throws or the admin client is missing", async () => {
    const throwing = {
      from: () => {
        throw new Error("boom");
      },
    };
    await expect(
      getConversationSendEntitlement(throwing as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });

    h.admin = null;
    const { db } = makeFakeDb({});
    await expect(
      getConversationSendEntitlement(db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: false, reason: "error" });
  });

  it("assertConversationSendAllowed throws the typed 403 error only when denied", async () => {
    const denied = gateDb({
      rows: [
        row({ within_quota: false }),
        row({ conversation_id: "conv-2", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [{ ...PLAN_STARTER, max_conversations_mo: 1 }],
      counters: [counter(2)],
    });
    await expect(
      assertConversationSendAllowed(denied.db as never, "acc-1", "conv-1"),
    ).rejects.toMatchObject({
      code: "conversation_quota_exceeded",
      status: 403,
      entitlement: expect.objectContaining({ allowed: false, reason: "over_limit" }),
    });
    await expect(
      assertConversationSendAllowed(denied.db as never, "acc-1", "conv-1"),
    ).rejects.toBeInstanceOf(ConversationQuotaExceededError);

    const allowed = gateDb({
      rows: [row({ within_quota: true })],
    });
    await expect(
      assertConversationSendAllowed(allowed.db as never, "acc-1", "conv-1"),
    ).resolves.toMatchObject({ allowed: true, reason: "within_quota" });
  });

  it("canUseAiUnderConversationQuota honors upgrade promotion but ignores the send kill switch", async () => {
    const promoted = gateDb({
      rows: [
        row({ within_quota: false }),
        row({ conversation_id: "conv-2", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [{ ...PLAN_STARTER, max_conversations_mo: 3 }],
      counters: [counter(2)],
    });
    await expect(
      canUseAiUnderConversationQuota(promoted.db as never, "acc-1", "conv-1"),
    ).resolves.toBe(true);

    __setFeatureFlagForTests("conversation_send_enforcement", false);
    const blocked = gateDb({
      rows: [
        row({ within_quota: false }),
        row({ conversation_id: "conv-2", within_quota: true }),
      ],
      subscriptions: [SUB_STARTER],
      plans: [{ ...PLAN_STARTER, max_conversations_mo: 1 }],
      counters: [counter(2)],
    });
    await expect(
      canUseAiUnderConversationQuota(blocked.db as never, "acc-1", "conv-1"),
    ).resolves.toBe(false);
  });
});
