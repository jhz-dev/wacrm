import { describe, expect, it } from "vitest";

import {
  FLAG_KEYS,
  FLAG_REGISTRY,
  evaluateFlag,
  evaluateFlags,
  isKnownFlagKey,
  rolloutBucket,
  type EvaluationContext,
  type FlagDefinitionFor,
  type FlagKey,
  type FlagRow,
  type FlagRule,
} from "./index";

const NOW = "2026-12-17T12:00:00.000Z";

function rule(
  overrides: Partial<FlagRule> & Pick<FlagRule, "flag_key" | "subject_type" | "enabled">,
): FlagRule {
  return {
    id: "rule-1",
    priority: 0,
    subject_id: null,
    rollout_percentage: null,
    starts_at: null,
    ends_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function flagRow(
  key: FlagKey,
  overrides: Partial<FlagRow> = {},
): FlagRow {
  return {
    key,
    default_enabled: FLAG_REGISTRY[key].defaultEnabled,
    status: "active",
    ...overrides,
  };
}

describe("FLAG_REGISTRY", () => {
  it("contains the 13 product flags with fail-safe code defaults", () => {
    expect([...FLAG_KEYS].sort()).toEqual(
      [
        "ai_addon_packs_enabled",
        "ai_breaker_enabled",
        "ai_quota_enforcement",
        "conversation_send_enforcement",
        "dian_email_enabled",
        "dian_enabled",
        "parser_enabled",
        "payments_bank_transfer_enabled",
        "payments_receipt_review_enabled",
        "scheduling_deposits_enabled",
        "scheduling_enabled",
        "scheduling_google_sync_enabled",
        "single_session_enforced",
      ].sort(),
    );
    expect(FLAG_REGISTRY.scheduling_enabled.defaultEnabled).toBe(true);
    expect(FLAG_REGISTRY.scheduling_google_sync_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.scheduling_deposits_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.parser_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.dian_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.dian_email_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.single_session_enforced.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.conversation_send_enforcement.defaultEnabled).toBe(true);
    expect(FLAG_REGISTRY.ai_quota_enforcement.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.ai_breaker_enabled.defaultEnabled).toBe(true);
    expect(FLAG_REGISTRY.ai_addon_packs_enabled.defaultEnabled).toBe(true);
    expect(FLAG_REGISTRY.payments_bank_transfer_enabled.defaultEnabled).toBe(false);
    expect(FLAG_REGISTRY.payments_receipt_review_enabled.defaultEnabled).toBe(false);
  });

  it("recognizes only known flag keys", () => {
    expect(isKnownFlagKey("dian_enabled")).toBe(true);
    expect(isKnownFlagKey("unknown_flag")).toBe(false);
    expect(isKnownFlagKey(null)).toBe(false);
    expect(isKnownFlagKey(42)).toBe(false);
  });
});

describe("evaluateFlag defaults and status", () => {
  const key: FlagKey = "parser_enabled";
  const definition: FlagDefinitionFor<FlagKey> = FLAG_REGISTRY[key];

  it("uses definition.defaultEnabled when the flag row is missing, ignoring rules", () => {
    const rules = [
      rule({
        flag_key: key,
        subject_type: "global",
        enabled: true,
      }),
    ];
    expect(evaluateFlag(definition, null, rules, {}, NOW)).toBe(false);
    expect(evaluateFlag(definition, undefined, rules, {}, NOW)).toBe(false);
  });

  it("falls back to row.default_enabled when no rule matches", () => {
    const row = flagRow(key, { default_enabled: true });
    expect(evaluateFlag(definition, row, [], {}, NOW)).toBe(true);
    const otherRule = rule({
      flag_key: key,
      subject_type: "user",
      subject_id: "other-user",
      enabled: false,
    });
    expect(evaluateFlag(definition, row, [otherRule], { userId: "u1" }, NOW)).toBe(true);
  });

  it("archived flags ignore every rule and return row.default_enabled", () => {
    const row = flagRow(key, {
      status: "archived",
      default_enabled: false,
    });
    const rules = [
      rule({
        flag_key: key,
        subject_type: "global",
        enabled: true,
      }),
      rule({
        flag_key: key,
        subject_type: "user",
        subject_id: "u1",
        enabled: true,
        priority: 10,
      }),
    ];
    expect(evaluateFlag(definition, row, rules, { userId: "u1" }, NOW)).toBe(false);
  });
});

describe("rule precedence, priority and subject matching", () => {
  const key: FlagKey = "scheduling_enabled";
  const definition = FLAG_REGISTRY[key];
  const row = flagRow(key, { default_enabled: false });

  it("applies user > account > plan > rollout > global precedence", () => {
    const rules = [
      rule({ id: "global", flag_key: key, subject_type: "global", enabled: true, priority: 100 }),
      rule({ id: "rollout", flag_key: key, subject_type: "rollout", enabled: true, rollout_percentage: 100 }),
      rule({ id: "plan", flag_key: key, subject_type: "plan", subject_id: "pro", enabled: true }),
      rule({ id: "account", flag_key: key, subject_type: "account", subject_id: "acc-1", enabled: true }),
      rule({ id: "user", flag_key: key, subject_type: "user", subject_id: "user-1", enabled: false }),
    ];
    const ctx: EvaluationContext = {
      userId: "user-1",
      accountId: "acc-1",
      planId: "pro",
    };
    expect(evaluateFlag(definition, row, rules, ctx, NOW)).toBe(false);

    const withoutUser = rules.filter((r) => r.id !== "user");
    expect(evaluateFlag(definition, row, withoutUser, ctx, NOW)).toBe(true);

    const accountAndBelow = withoutUser.filter((r) => r.subject_type !== "account");
    expect(evaluateFlag(definition, row, accountAndBelow, { planId: "pro" }, NOW)).toBe(true);

    const planAndBelow = accountAndBelow.filter((r) => r.subject_type !== "plan");
    expect(evaluateFlag(definition, row, planAndBelow, {}, NOW)).toBe(true);

    const rolloutOnly = planAndBelow.filter((r) => r.subject_type !== "rollout");
    expect(evaluateFlag(definition, row, rolloutOnly, {}, NOW)).toBe(true);
  });

  it("skips non-matching higher-precedence rules instead of blocking lower ones", () => {
    const rules = [
      rule({
        id: "user-other",
        flag_key: key,
        subject_type: "user",
        subject_id: "someone-else",
        enabled: true,
      }),
      rule({
        id: "account",
        flag_key: key,
        subject_type: "account",
        subject_id: "acc-1",
        enabled: true,
      }),
    ];
    expect(
      evaluateFlag(definition, row, rules, { userId: "user-1", accountId: "acc-1" }, NOW),
    ).toBe(true);
  });

  it("matches user, account and plan rules on their respective context fields", () => {
    const userRule = rule({
      flag_key: key,
      subject_type: "user",
      subject_id: "user-1",
      enabled: true,
    });
    expect(evaluateFlag(definition, row, [userRule], { userId: "user-1" }, NOW)).toBe(true);
    expect(evaluateFlag(definition, row, [userRule], { userId: "user-2" }, NOW)).toBe(false);
    expect(evaluateFlag(definition, row, [userRule], { accountId: "user-1" }, NOW)).toBe(false);

    const accountRule = rule({
      flag_key: key,
      subject_type: "account",
      subject_id: "acc-1",
      enabled: true,
    });
    expect(evaluateFlag(definition, row, [accountRule], { accountId: "acc-1" }, NOW)).toBe(true);
    expect(evaluateFlag(definition, row, [accountRule], { userId: "acc-1" }, NOW)).toBe(false);

    const planRule = rule({
      flag_key: key,
      subject_type: "plan",
      subject_id: "pro",
      enabled: true,
    });
    expect(evaluateFlag(definition, row, [planRule], { planId: "pro" }, NOW)).toBe(true);
    expect(evaluateFlag(definition, row, [planRule], { planId: "starter" }, NOW)).toBe(false);
  });

  it("orders same-subject rules by priority DESC, created_at DESC, then id ASC", () => {
    const lowPriority = rule({
      id: "a",
      flag_key: key,
      subject_type: "global",
      enabled: true,
      priority: 1,
    });
    const highPriority = rule({
      id: "b",
      flag_key: key,
      subject_type: "global",
      enabled: false,
      priority: 5,
    });
    expect(evaluateFlag(definition, row, [lowPriority, highPriority], {}, NOW)).toBe(false);

    const older = rule({
      id: "z",
      flag_key: key,
      subject_type: "account",
      subject_id: "acc-1",
      enabled: true,
      priority: 5,
      created_at: "2026-12-01T00:00:00.000Z",
    });
    const newer = rule({
      id: "a",
      flag_key: key,
      subject_type: "account",
      subject_id: "acc-1",
      enabled: false,
      priority: 5,
      created_at: "2026-12-10T00:00:00.000Z",
    });
    expect(
      evaluateFlag(definition, row, [older, newer], { accountId: "acc-1" }, NOW),
    ).toBe(false);

    const sameTimeA = rule({
      id: "a",
      flag_key: key,
      subject_type: "account",
      subject_id: "acc-1",
      enabled: true,
      priority: 5,
      created_at: "2026-12-01T00:00:00.000Z",
    });
    const sameTimeB = rule({
      id: "b",
      flag_key: key,
      subject_type: "account",
      subject_id: "acc-1",
      enabled: false,
      priority: 5,
      created_at: "2026-12-01T00:00:00.000Z",
    });
    expect(
      evaluateFlag(definition, row, [sameTimeB, sameTimeA], { accountId: "acc-1" }, NOW),
    ).toBe(true);
  });

  it("ignores rules belonging to another flag", () => {
    const otherFlagRule = rule({
      flag_key: "dian_enabled",
      subject_type: "global",
      enabled: true,
    });
    expect(evaluateFlag(definition, row, [otherFlagRule], {}, NOW)).toBe(false);
  });
});

describe("rule validity windows", () => {
  const key: FlagKey = "ai_breaker_enabled";
  const definition = FLAG_REGISTRY[key];
  const row = flagRow(key, { default_enabled: false });

  it("applies rules only when starts_at <= now and now < ends_at", () => {
    const active = rule({
      flag_key: key,
      subject_type: "global",
      enabled: true,
      starts_at: "2026-12-17T11:00:00.000Z",
      ends_at: "2026-12-17T13:00:00.000Z",
    });
    expect(evaluateFlag(definition, row, [active], {}, NOW)).toBe(true);

    expect(evaluateFlag(definition, row, [active], {}, "2026-12-17T10:59:59.999Z")).toBe(false);
    expect(evaluateFlag(definition, row, [active], {}, "2026-12-17T11:00:00.000Z")).toBe(true);
    expect(evaluateFlag(definition, row, [active], {}, "2026-12-17T13:00:00.000Z")).toBe(false);

    const future = rule({
      flag_key: key,
      subject_type: "global",
      enabled: true,
      starts_at: "2026-12-18T00:00:00.000Z",
    });
    expect(evaluateFlag(definition, row, [future], {}, NOW)).toBe(false);

    const expired = rule({
      flag_key: key,
      subject_type: "global",
      enabled: true,
      ends_at: "2026-12-17T12:00:00.000Z",
    });
    expect(evaluateFlag(definition, row, [expired], {}, NOW)).toBe(false);
  });

  it("accepts Date, ISO string and epoch ms for timestamps", () => {
    const active = rule({
      flag_key: key,
      subject_type: "global",
      enabled: true,
      starts_at: new Date("2026-12-17T11:00:00.000Z"),
      ends_at: new Date("2026-12-17T13:00:00.000Z").getTime(),
      created_at: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(evaluateFlag(definition, row, [active], {}, new Date(NOW))).toBe(true);
    expect(evaluateFlag(definition, row, [active], {}, Date.parse(NOW))).toBe(true);
  });
});

describe("rolloutBucket and percentage rollouts", () => {
  const key: FlagKey = "ai_addon_packs_enabled";
  const definition = FLAG_REGISTRY[key];
  const row = flagRow(key, { default_enabled: false });

  it("is deterministic and always within 0..99", () => {
    for (let i = 0; i < 200; i += 1) {
      const subject = `user-${i}`;
      const first = rolloutBucket("scheduling_enabled", subject);
      const second = rolloutBucket("scheduling_enabled", subject);
      expect(first).toBe(second);
      expect(Number.isInteger(first)).toBe(true);
      expect(first).toBeGreaterThanOrEqual(0);
      expect(first).toBeLessThan(100);
    }
    expect(rolloutBucket("scheduling_enabled", "user-1")).not.toBe(
      rolloutBucket("dian_enabled", "user-1"),
    );
  });

  it("has a reasonable spread across subjects", () => {
    const buckets = Array.from({ length: 400 }, (_, i) =>
      rolloutBucket("scheduling_enabled", `account-${i}`),
    );
    const low = buckets.filter((b) => b < 25).length;
    expect(low).toBeGreaterThan(50);
    expect(low).toBeLessThan(150);
  });

  it("matches when bucket < rollout_percentage", () => {
    const subject = "user-rollout";
    const bucket = rolloutBucket(key, subject);
    const make = (percentage: number) =>
      rule({
        flag_key: key,
        subject_type: "rollout",
        enabled: true,
        rollout_percentage: percentage,
      });

    expect(evaluateFlag(definition, row, [make(bucket)], { userId: subject }, NOW)).toBe(false);
    expect(evaluateFlag(definition, row, [make(bucket + 1)], { userId: subject }, NOW)).toBe(true);
    expect(evaluateFlag(definition, row, [make(0)], { userId: subject }, NOW)).toBe(false);
    expect(evaluateFlag(definition, row, [make(100)], { userId: subject }, NOW)).toBe(true);
  });

  it("uses userId ?? accountId ?? 'global' as the stable rollout subject", () => {
    const flagKey: FlagKey = key;
    const userId = "user-1";
    const accountId = "acc-1";
    const accountBucket = rolloutBucket(flagKey, accountId);
    const globalBucket = rolloutBucket(flagKey, "global");

    const accountRule = rule({
      flag_key: flagKey,
      subject_type: "rollout",
      enabled: true,
      rollout_percentage: accountBucket + 1,
    });
    expect(evaluateFlag(definition, row, [accountRule], { accountId }, NOW)).toBe(true);

    const userBucket = rolloutBucket(flagKey, userId);
    const userRule = rule({
      flag_key: flagKey,
      subject_type: "rollout",
      enabled: true,
      rollout_percentage: userBucket + 1,
    });
    expect(
      evaluateFlag(definition, row, [userRule], { userId, accountId }, NOW),
    ).toBe(true);
    const atUserThreshold = rule({
      flag_key: flagKey,
      subject_type: "rollout",
      enabled: true,
      rollout_percentage: userBucket,
    });
    expect(
      evaluateFlag(definition, row, [atUserThreshold], { userId, accountId }, NOW),
    ).toBe(false);

    const globalRule = rule({
      flag_key: flagKey,
      subject_type: "rollout",
      enabled: true,
      rollout_percentage: globalBucket + 1,
    });
    expect(evaluateFlag(definition, row, [globalRule], {}, NOW)).toBe(true);
    expect(
      evaluateFlag(definition, row, [globalRule], {}, NOW),
    ).toBe(
      evaluateFlag(
        definition,
        row,
        [
          rule({
            flag_key: flagKey,
            subject_type: "rollout",
            enabled: true,
            rollout_percentage: globalBucket + 1,
          }),
        ],
        { subjectKey: "global" },
        NOW,
      ),
    );
  });

  it("lets subjectKey override the rollout subject when provided", () => {
    let explicit = "explicit-1";
    while (
      rolloutBucket(key, explicit) === rolloutBucket(key, "user-1")
    ) {
      explicit = `${explicit}-x`;
    }
    const explicitRule = rule({
      flag_key: key,
      subject_type: "rollout",
      enabled: true,
      rollout_percentage: rolloutBucket(key, explicit) + 1,
    });
    // If this used userId instead of subjectKey it would still match maybe;
    // assert the negative case at the explicit threshold too.
    expect(
      evaluateFlag(
        definition,
        row,
        [explicitRule],
        { userId: "user-1", subjectKey: explicit },
        NOW,
      ),
    ).toBe(true);
    expect(
      evaluateFlag(
        definition,
        row,
        [
          rule({
            flag_key: key,
            subject_type: "rollout",
            enabled: true,
            rollout_percentage: rolloutBucket(key, explicit),
          }),
        ],
        { userId: "user-1", subjectKey: explicit },
        NOW,
      ),
    ).toBe(false);
  });
});

describe("evaluateFlags", () => {
  it("evaluates every registry key with per-flag rules and fail-safe defaults", () => {
    const rows: FlagRow[] = [
      flagRow("scheduling_enabled", { default_enabled: true }),
      flagRow("parser_enabled", { default_enabled: true }),
      flagRow("dian_enabled", { default_enabled: false }),
    ];
    const rules: FlagRule[] = [
      rule({
        flag_key: "scheduling_enabled",
        subject_type: "account",
        subject_id: "acc-1",
        enabled: false,
      }),
      rule({
        flag_key: "parser_enabled",
        subject_type: "global",
        enabled: true,
      }),
      rule({
        flag_key: "dian_enabled",
        subject_type: "rollout",
        enabled: true,
        rollout_percentage: 100,
      }),
    ];

    const set = evaluateFlags(rows, rules, { accountId: "acc-1", userId: "u1" }, NOW);
    expect(Object.keys(set).sort()).toEqual([...FLAG_KEYS].sort());
    expect(set.scheduling_enabled).toBe(false);
    expect(set.parser_enabled).toBe(true);
    expect(set.dian_enabled).toBe(true);
    // Missing rows use registry fail-safe defaults.
    expect(set.ai_addon_packs_enabled).toBe(true);
    expect(set.single_session_enforced).toBe(false);
    expect(set.conversation_send_enforcement).toBe(true);
  });
});
