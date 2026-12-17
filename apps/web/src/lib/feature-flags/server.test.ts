import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLAG_REGISTRY, rolloutBucket } from "@chatteo/feature-flags";

import { ForbiddenError } from "@/lib/auth/account";
import { createFakeFeatureFlagAdmin } from "./fake-admin.test-helper";

const h = vi.hoisted(() => ({
  admin: null as unknown,
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ({
      supabase: {},
      userId: "user-1",
      accountId: "acc-1",
      role: "admin",
      account: { id: "acc-1", name: "Test" },
    })),
  };
});

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
  getAccountFeatures,
  getFeatureFlags,
  hasFeature,
  isFeatureEnabled,
  requireFeature,
} from "./server";

function registryDefaults() {
  const defaults = {} as Record<string, boolean>;
  for (const [key, def] of Object.entries(FLAG_REGISTRY)) {
    defaults[key] = def.defaultEnabled;
  }
  return defaults;
}

const NOW = new Date("2026-12-17T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  __resetFeatureFlagsCacheForTests();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-role-test");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("feature-flags server loader", () => {
  it("falls back to registry defaults when DB/config is unavailable and never throws", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagsError: { code: "XX000", message: "down" },
    });
    h.admin = fake.admin;

    await expect(getFeatureFlags({ userId: "user-1", accountId: "acc-1" })).resolves.toEqual(
      registryDefaults(),
    );
    await expect(
      isFeatureEnabled("parser_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(false);
    await expect(
      isFeatureEnabled("scheduling_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(true);

    vi.unstubAllEnvs();
    __resetFeatureFlagsCacheForTests();
    await expect(getFeatureFlags()).resolves.toEqual(registryDefaults());
  });

  it("evaluates stored rows, targeting rules and deterministic rollout with context", async () => {
    const rolloutSubject = "user-55";
    const bucket = rolloutBucket("parser_enabled", rolloutSubject);
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "parser_enabled", default_enabled: false, status: "active" },
        { key: "dian_enabled", default_enabled: false, status: "active" },
        { key: "scheduling_enabled", default_enabled: true, status: "archived" },
      ],
      ruleRows: [
        {
          id: "rule-user",
          flag_key: "parser_enabled",
          priority: 0,
          subject_type: "user",
          subject_id: "user-1",
          enabled: true,
          rollout_percentage: null,
          starts_at: null,
          ends_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
        {
          id: "rule-account",
          flag_key: "dian_enabled",
          priority: 0,
          subject_type: "account",
          subject_id: "acc-1",
          enabled: true,
          rollout_percentage: null,
          starts_at: null,
          ends_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
        {
          id: "rule-rollout",
          flag_key: "parser_enabled",
          priority: 0,
          subject_type: "rollout",
          subject_id: null,
          enabled: true,
          rollout_percentage: bucket + 1,
          starts_at: null,
          ends_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
    h.admin = fake.admin;

    const flags = await getFeatureFlags({
      userId: "user-1",
      accountId: "acc-1",
    });
    expect(flags.parser_enabled).toBe(true);
    expect(flags.dian_enabled).toBe(true);
    // Archived flag ignores rules and uses the row default.
    expect(flags.scheduling_enabled).toBe(true);

    expect(
      await isFeatureEnabled("parser_enabled", {
        userId: "stranger",
        subjectKey: rolloutSubject,
      }),
    ).toBe(true);
    expect(
      await isFeatureEnabled("dian_enabled", { accountId: "other-account" }),
    ).toBe(false);
    expect(
      await getFeatureFlags({ userId: "stranger", accountId: "other" }).then(
        (all) => all.dian_enabled,
      ),
    ).toBe(false);
  });

  it("caches successful snapshots for 30s with promise dedupe, and recovers after expiry", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "parser_enabled", default_enabled: true, status: "active" },
      ],
    });
    h.admin = fake.admin;

    const [a, b] = await Promise.all([
      isFeatureEnabled("parser_enabled"),
      isFeatureEnabled("parser_enabled"),
    ]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(fake.state.tableCalls.feature_flags).toBe(1);
    expect(fake.state.tableCalls.feature_flag_rules).toBe(1);

    await isFeatureEnabled("parser_enabled");
    expect(fake.state.tableCalls.feature_flags).toBe(1);

    fake.state.flagRows = [
      { key: "parser_enabled", default_enabled: false, status: "active" },
    ];
    vi.advanceTimersByTime(30_001);
    await expect(isFeatureEnabled("parser_enabled")).resolves.toBe(false);
    expect(fake.state.tableCalls.feature_flags).toBe(2);
  });

  it("resolves the live subscription plan only when plan rules exist", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "scheduling_enabled", default_enabled: false, status: "active" },
      ],
      ruleRows: [
        {
          id: "rule-plan",
          flag_key: "scheduling_enabled",
          priority: 0,
          subject_type: "plan",
          subject_id: "business",
          enabled: true,
          rollout_percentage: null,
          starts_at: null,
          ends_at: null,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
      subscriptionRows: [
        {
          account_id: "acc-1",
          plan_id: "business",
          status: "active",
          trial_ends_at: null,
          current_period_end: "2027-01-01T00:00:00Z",
        },
      ],
    });
    h.admin = fake.admin;

    await expect(
      isFeatureEnabled("scheduling_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(true);
    expect(fake.state.tableCalls.subscriptions).toBe(1);

    // Cached plan lookup avoids another subscriptions query.
    await expect(
      isFeatureEnabled("scheduling_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(true);
    expect(fake.state.tableCalls.subscriptions).toBe(1);

    // Expired trial does not match the plan rule.
    __resetFeatureFlagsCacheForTests();
    fake.state.subscriptionRows = [
      {
        account_id: "acc-2",
        plan_id: "business",
        status: "trialing",
        trial_ends_at: "2026-12-16T00:00:00Z",
        current_period_end: "2027-01-01T00:00:00Z",
      },
    ];
    await expect(
      isFeatureEnabled("scheduling_enabled", { accountId: "acc-2" }),
    ).resolves.toBe(false);

    // Subscription lookup failure fails safe: no plan rule applies.
    __resetFeatureFlagsCacheForTests();
    fake.state.subscriptionsError = { code: "XX000", message: "down" };
    await expect(
      isFeatureEnabled("scheduling_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(false);
  });

  it("skips the plan lookup when no plan rules exist for the requested flag", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "parser_enabled", default_enabled: true, status: "active" },
      ],
    });
    h.admin = fake.admin;

    await expect(
      isFeatureEnabled("parser_enabled", { accountId: "acc-1" }),
    ).resolves.toBe(true);
    expect(fake.state.tableCalls.subscriptions).toBeUndefined();
  });

  it("honors test-only overrides without touching the DB and resets cleanly", async () => {
    const fake = createFakeFeatureFlagAdmin({
      flagRows: [
        { key: "parser_enabled", default_enabled: false, status: "active" },
      ],
    });
    h.admin = fake.admin;

    __setFeatureFlagForTests("parser_enabled", true);
    await expect(isFeatureEnabled("parser_enabled")).resolves.toBe(true);
    expect(fake.state.tableCalls.feature_flags).toBeUndefined();

    __resetFeatureFlagsCacheForTests();
    await expect(isFeatureEnabled("parser_enabled")).resolves.toBe(false);
    expect(fake.state.tableCalls.feature_flags).toBe(1);
  });
});

describe("feature-flags server entitlements", () => {
  it("hasFeature calls account_has_feature and fails closed on errors", async () => {
    const fake = createFakeFeatureFlagAdmin({
      rpcResult: { data: true, error: null },
    });
    h.admin = fake.admin;
    await expect(hasFeature("acc-1", "scheduling")).resolves.toBe(true);
    expect(fake.state.rpcCalls).toEqual([
      {
        fn: "account_has_feature",
        args: {
          target_account_id: "acc-1",
          target_feature_key: "scheduling",
        },
      },
    ]);

    fake.state.rpcResult = { data: false, error: null };
    await expect(hasFeature("acc-1", "scheduling")).resolves.toBe(false);

    fake.state.rpcResult = { data: true, error: { message: "boom" } };
    await expect(hasFeature("acc-1", "scheduling")).resolves.toBe(false);

    fake.state.rpcThrows = true;
    await expect(hasFeature("acc-1", "scheduling")).resolves.toBe(false);
    await expect(hasFeature("", "scheduling")).resolves.toBe(false);
  });

  it("getAccountFeatures maps all catalog keys through the RPC with fail-closed errors", async () => {
    const fake = createFakeFeatureFlagAdmin({
      featureRows: [{ key: "scheduling" }, { key: "payments.wompi_byoa" }],
      rpcHandler: (fn, args) => {
        if (fn !== "account_has_feature") {
          return { data: null, error: { message: "unexpected" } };
        }
        if (args.target_feature_key === "scheduling") {
          return { data: true, error: null };
        }
        return { data: null, error: { message: "rpc failed" } };
      },
    });
    h.admin = fake.admin;

    await expect(getAccountFeatures("acc-1")).resolves.toEqual({
      scheduling: true,
      "payments.wompi_byoa": false,
    });
  });

  it("getAccountFeatures falls back to seeded catalog keys when features lookup fails", async () => {
    const fake = createFakeFeatureFlagAdmin({
      featuresError: { message: "down" },
      rpcResult: { data: false, error: null },
    });
    h.admin = fake.admin;

    const features = await getAccountFeatures("acc-1");
    expect(Object.keys(features).sort()).toEqual(
      [
        "collections",
        "crm_ai",
        "dian",
        "parser",
        "payments.bank_transfer",
        "payments.receipt_review",
        "payments.wompi_byoa",
        "scheduling",
      ].sort(),
    );
    expect(Object.values(features).every((value) => value === false)).toBe(
      true,
    );
  });

  it("requireFeature returns the account context when allowed and throws ForbiddenError otherwise", async () => {
    const fake = createFakeFeatureFlagAdmin({
      rpcResult: { data: true, error: null },
    });
    h.admin = fake.admin;
    await expect(requireFeature("scheduling")).resolves.toMatchObject({
      accountId: "acc-1",
      userId: "user-1",
    });

    fake.state.rpcResult = { data: false, error: null };
    const err = await requireFeature("payments.wompi_byoa").catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).status).toBe(403);
    expect((err as Error).message).toContain("Wompi BYOA payments");
  });
});
