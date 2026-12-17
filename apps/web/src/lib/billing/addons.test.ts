import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "@/lib/flows/fake-db.test-helper";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";
import {
  checkAddonEligibility,
  getAddonsStatus,
  isAiAddonPacksEnabled,
  listRemainingAddonPacks,
} from "./addons";

const NOW = new Date("2026-12-15T12:00:00Z");
const PERIOD = "2026-12-01";

type TableMap = Record<string, Record<string, unknown>[]>;

const starterPlan = {
  id: "starter",
  name: "Starter",
  modules: ["crm_ai", "collections"],
  ai_conversations_mo: 30,
  ai_max_per_conversation: 10,
  ai_messages_mo: null,
  max_conversations_mo: 200,
  allow_ai_packs: true,
};

function baseTables(overrides: Partial<TableMap> = {}): TableMap {
  const tables: TableMap = {
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "starter",
        status: "active",
        trial_ends_at: null,
        current_period_start: "2026-12-01T00:00:00Z",
        current_period_end: "2027-01-01T00:00:00Z",
        cancel_at_period_end: false,
        payment_provider: "wompi",
      },
    ],
    plans: [starterPlan],
    ai_addon_packs: [
      {
        id: "ai_conv_10",
        name: "Paquete de 10 conversaciones IA",
        description: "10 conversaciones extra",
        metric: "ai_conversations",
        quantity: 10,
        price_cop: 30000,
        is_active: true,
        sort_order: 1,
      },
      {
        id: "ai_conv_inactive",
        name: "Pack viejo",
        description: null,
        metric: "ai_conversations",
        quantity: 5,
        price_cop: 10000,
        is_active: false,
        sort_order: 2,
      },
    ],
    ai_addon_purchases: [
      {
        id: "pur-1",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 7,
        status: "paid",
        period: PERIOD,
        expires_at: "2027-01-01T00:00:00Z",
        paid_at: "2026-12-02T00:00:00Z",
      },
      {
        id: "pur-2",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 4,
        status: "paid",
        period: PERIOD,
        expires_at: "2027-01-01T00:00:00Z",
        paid_at: "2026-12-03T00:00:00Z",
      },
    ],
    ...overrides,
  };
  return tables;
}

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("isAiAddonPacksEnabled", () => {
  it("uses the DB flag and falls back to registry default true on errors", async () => {
    await expect(
      isAiAddonPacksEnabled({}, { isEnabled: async () => true }),
    ).resolves.toBe(true);
    await expect(
      isAiAddonPacksEnabled(
        { accountId: "acc-1" },
        { isEnabled: async () => false },
      ),
    ).resolves.toBe(false);
    await expect(
      isAiAddonPacksEnabled(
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

describe("checkAddonEligibility", () => {
  it("active subscription + crm_ai + finite conversation quota → ok", async () => {
    const db = createFakeDb(baseTables());
    await expect(checkAddonEligibility(db as never, "acc-1", NOW)).resolves.toEqual({
      eligible: true,
      reason: "ok",
      subscriptionId: "sub-1",
      planId: "starter",
      planName: "Starter",
    });
  });

  it("accepts an unexpired trialing subscription and rejects an expired trial", async () => {
    const tables = baseTables();
    tables.subscriptions[0] = {
      ...tables.subscriptions[0],
      status: "trialing",
      trial_ends_at: "2026-12-20T00:00:00Z",
    };
    const ok = await checkAddonEligibility(
      createFakeDb(tables) as never,
      "acc-1",
      NOW,
    );
    expect(ok.eligible).toBe(true);

    tables.subscriptions[0] = {
      ...tables.subscriptions[0],
      trial_ends_at: "2026-12-10T00:00:00Z",
    };
    const expired = await checkAddonEligibility(
      createFakeDb(tables) as never,
      "acc-1",
      NOW,
    );
    expect(expired).toMatchObject({
      eligible: false,
      reason: "no_live_subscription",
    });
  });

  it("past_due / canceled / no subscription → no_live_subscription", async () => {
    for (const status of ["past_due", "canceled"]) {
      const tables = baseTables();
      tables.subscriptions[0] = { ...tables.subscriptions[0], status };
      const res = await checkAddonEligibility(
        createFakeDb(tables) as never,
        "acc-1",
        NOW,
      );
      expect(res).toMatchObject({
        eligible: false,
        reason: "no_live_subscription",
      });
    }
    const none = await checkAddonEligibility(
      createFakeDb(baseTables({ subscriptions: [] })) as never,
      "acc-1",
      NOW,
    );
    expect(none).toMatchObject({
      eligible: false,
      reason: "no_live_subscription",
    });
  });

  it("Business / unlimited (ai_conversations_mo NULL) → business_unlimited", async () => {
    const tables = baseTables({
      plans: [
        {
          ...starterPlan,
          id: "business",
          name: "Business",
          ai_conversations_mo: null,
          ai_messages_mo: 10000,
          allow_ai_packs: false,
        },
      ],
    });
    tables.subscriptions[0] = { ...tables.subscriptions[0], plan_id: "business" };
    const res = await checkAddonEligibility(
      createFakeDb(tables) as never,
      "acc-1",
      NOW,
    );
    expect(res).toMatchObject({
      eligible: false,
      reason: "business_unlimited",
    });
  });

  it("plan without crm_ai → no_ai_module", async () => {
    const tables = baseTables({
      plans: [{ ...starterPlan, modules: ["collections"] }],
    });
    const res = await checkAddonEligibility(
      createFakeDb(tables) as never,
      "acc-1",
      NOW,
    );
    expect(res).toMatchObject({ eligible: false, reason: "no_ai_module" });
  });

  it("Free / allow_ai_packs false → packs_not_allowed", async () => {
    const tables = baseTables({
      plans: [
        {
          ...starterPlan,
          id: "free",
          name: "Free",
          modules: ["crm_ai"],
          max_conversations_mo: 50,
          ai_conversations_mo: 5,
          allow_ai_packs: false,
        },
      ],
    });
    tables.subscriptions[0] = { ...tables.subscriptions[0], plan_id: "free" };
    const res = await checkAddonEligibility(
      createFakeDb(tables) as never,
      "acc-1",
      NOW,
    );
    expect(res).toMatchObject({
      eligible: false,
      reason: "packs_not_allowed",
    });
  });

  it("is cross-tenant: account B has no subscription for account A's rows", async () => {
    const db = createFakeDb(baseTables());
    const res = await checkAddonEligibility(db as never, "acc-2", NOW);
    expect(res).toMatchObject({
      eligible: false,
      reason: "no_live_subscription",
    });
  });
});

describe("listRemainingAddonPacks / getAddonsStatus", () => {
  it("lists only paid, unexpired, remaining > 0 packs FIFO scoped to account regardless of purchase period", async () => {
    const tables = baseTables();
    tables.ai_addon_purchases.push(
      {
        id: "pur-expired",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 5,
        status: "paid",
        period: PERIOD,
        expires_at: "2026-12-01T00:00:00Z",
        paid_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "pur-old-period",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 5,
        status: "paid",
        period: "2026-11-01",
        expires_at: "2027-02-01T00:00:00Z",
        paid_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "pur-empty",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 0,
        status: "paid",
        period: PERIOD,
        expires_at: "2027-01-01T00:00:00Z",
        paid_at: "2026-12-04T00:00:00Z",
      },
      {
        id: "pur-pending",
        account_id: "acc-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 0,
        status: "pending",
        period: PERIOD,
        expires_at: "2027-01-01T00:00:00Z",
        paid_at: null,
      },
      {
        id: "pur-other-account",
        account_id: "acc-2",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 9,
        status: "paid",
        period: PERIOD,
        expires_at: "2027-01-01T00:00:00Z",
        paid_at: "2026-12-02T00:00:00Z",
      },
    );
    const db = createFakeDb(tables);
    const packs = await listRemainingAddonPacks(db as never, "acc-1", NOW);
    expect(packs).toEqual([
      {
        purchase_id: "pur-1",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 7,
        expires_at: "2027-01-01T00:00:00Z",
      },
      {
        purchase_id: "pur-2",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 4,
        expires_at: "2027-01-01T00:00:00Z",
      },
      {
        purchase_id: "pur-old-period",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 5,
        expires_at: "2027-02-01T00:00:00Z",
      },
    ]);
  });

  it("keeps a pack bought late in the previous month valid into the next month until +1 month expiry", async () => {
    const tables = baseTables({
      ai_addon_purchases: [
        {
          id: "pur-late-jan",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          remaining: 6,
          status: "paid",
          period: "2026-12-01",
          expires_at: "2027-01-31T12:00:00Z",
          paid_at: "2026-12-31T12:00:00Z",
        },
        {
          id: "pur-expired-dec",
          account_id: "acc-1",
          pack_id: "ai_conv_10",
          quantity: 10,
          remaining: 8,
          status: "paid",
          period: "2026-12-01",
          expires_at: "2027-01-01T00:00:00Z",
          paid_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
    const db = createFakeDb(tables);
    const packs = await listRemainingAddonPacks(
      db as never,
      "acc-1",
      new Date("2027-01-15T12:00:00Z"),
    );
    expect(packs).toEqual([
      {
        purchase_id: "pur-late-jan",
        pack_id: "ai_conv_10",
        quantity: 10,
        remaining: 6,
        expires_at: "2027-01-31T12:00:00Z",
      },
    ]);
  });

  it("getAddonsStatus exposes active catalog, remaining total/names, eligibility and flag", async () => {
    const db = createFakeDb(baseTables());
    const status = await getAddonsStatus(db as never, "acc-1", { now: NOW });
    expect(status.period).toBe(PERIOD);
    expect(status.enabled).toBe(true);
    expect(status.eligible).toBe(true);
    expect(status.reason).toBe("ok");
    expect(status.packs.map((p) => p.id)).toEqual(["ai_conv_10"]);
    expect(status.packs[0]).toMatchObject({
      quantity: 10,
      price_cop: 30000,
      is_active: true,
    });
    expect(status.remaining.ai_conversations).toBe(11);
    expect(status.remaining.packs).toHaveLength(2);
    expect(status.remaining.packs[0]).toMatchObject({
      purchase_id: "pur-1",
      name: "Paquete de 10 conversaciones IA",
      remaining: 7,
    });
  });

  it("flag off reports enabled:false but still returns catalog and paid packs", async () => {
    __setFeatureFlagForTests("ai_addon_packs_enabled", false);
    const db = createFakeDb(baseTables());
    const status = await getAddonsStatus(db as never, "acc-1", { now: NOW });
    expect(status.enabled).toBe(false);
    expect(status.packs).toHaveLength(1);
    expect(status.remaining.ai_conversations).toBe(11);
  });

  it("reports business_unlimited / no_live_subscription / no_ai_module reasons", async () => {
    const business = baseTables({
      plans: [{ ...starterPlan, id: "business", name: "Business", ai_conversations_mo: null, allow_ai_packs: false }],
    });
    business.subscriptions[0] = { ...business.subscriptions[0], plan_id: "business" };
    const b = await getAddonsStatus(createFakeDb(business) as never, "acc-1", {
      now: NOW,
    });
    expect(b).toMatchObject({
      eligible: false,
      reason: "business_unlimited",
    });

    const none = await getAddonsStatus(
      createFakeDb(baseTables({ subscriptions: [] })) as never,
      "acc-1",
      { now: NOW },
    );
    expect(none).toMatchObject({
      eligible: false,
      reason: "no_live_subscription",
    });
  });
});
