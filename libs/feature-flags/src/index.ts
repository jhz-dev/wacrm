// ============================================================
// @chatteo/feature-flags — pure registry + deterministic evaluator.
//
// No Next.js, Supabase or Node-only imports: this package runs in
// server route handlers, RSC and browser clients alike.
//
// Two kinds of defaults live here:
//   - FLAG_REGISTRY defaultEnabled is the FAIL-SAFE code default
//     (the value the app should keep if the DB is unavailable or the
//     flag row is missing).
//   - The DB seed (migration 112) stores the CURRENT PRODUCTION
//     state so Slice B can migrate env flags without changing behavior.
// Keep both documented in docs/feature-flags.md.
// ============================================================

export interface FlagDefinition {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
}

export const FLAG_REGISTRY = {
  scheduling_enabled: {
    key: "scheduling_enabled",
    name: "Scheduling module enabled",
    description:
      "Global kill switch for the scheduling module (dashboard, AI tools, cron, portal writes).",
    defaultEnabled: true,
  },
  scheduling_google_sync_enabled: {
    key: "scheduling_google_sync_enabled",
    name: "Google Calendar sync enabled",
    description:
      "Enables Google Calendar connect/callback/webhook and calendar sync for scheduling staff.",
    defaultEnabled: false,
  },
  scheduling_deposits_enabled: {
    key: "scheduling_deposits_enabled",
    name: "Scheduling deposits enabled",
    description:
      "Enables Wompi BYOA deposit collection for scheduling services.",
    defaultEnabled: false,
  },
  parser_enabled: {
    key: "parser_enabled",
    name: "Document parser enabled",
    description: "Global kill switch for the document parser module.",
    defaultEnabled: false,
  },
  dian_enabled: {
    key: "dian_enabled",
    name: "DIAN invoicing enabled",
    description: "Global kill switch for electronic invoicing via DIAN.",
    defaultEnabled: false,
  },
  dian_email_enabled: {
    key: "dian_email_enabled",
    name: "DIAN email delivery enabled",
    description: "Enables email delivery of DIAN invoices through Resend.",
    defaultEnabled: false,
  },
  single_session_enforced: {
    key: "single_session_enforced",
    name: "Single session enforcement enabled",
    description: "Enforces one active session per user across devices.",
    defaultEnabled: false,
  },
  conversation_send_enforcement: {
    key: "conversation_send_enforcement",
    name: "Conversation send enforcement enabled",
    description:
      "Blocks outbound sends when the account exceeds its monthly conversation quota.",
    defaultEnabled: true,
  },
  ai_quota_enforcement: {
    key: "ai_quota_enforcement",
    name: "AI quota enforcement enabled",
    description:
      "Blocks AI replies when the account exhausts its monthly AI conversation quota.",
    defaultEnabled: false,
  },
  ai_breaker_enabled: {
    key: "ai_breaker_enabled",
    name: "AI circuit breaker enabled",
    description:
      "Trips the AI circuit breaker after repeated provider failures.",
    defaultEnabled: true,
  },
  ai_addon_packs_enabled: {
    key: "ai_addon_packs_enabled",
    name: "AI add-on packs enabled",
    description:
      "Allows purchasing one-time AI conversation add-on packs on Starter and Pro.",
    defaultEnabled: true,
  },
  payments_bank_transfer_enabled: {
    key: "payments_bank_transfer_enabled",
    name: "Bank transfer payments enabled",
    description:
      "Enables manual bank transfer / Bre-B payment instructions and requests.",
    defaultEnabled: false,
  },
  payments_receipt_review_enabled: {
    key: "payments_receipt_review_enabled",
    name: "Payment receipt review enabled",
    description:
      "Enables payment receipt capture and human review for manual transfers.",
    defaultEnabled: false,
  },
} as const satisfies Record<string, FlagDefinition>;

export type FlagKey = keyof typeof FLAG_REGISTRY;
export type FlagDefinitionFor<K extends FlagKey> = (typeof FLAG_REGISTRY)[K];

export const FLAG_KEYS: readonly FlagKey[] = Object.freeze(
  Object.keys(FLAG_REGISTRY) as FlagKey[],
);

export function isKnownFlagKey(value: unknown): value is FlagKey {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(FLAG_REGISTRY, value)
  );
}

/** Minimal definition shape accepted by evaluateFlag. */
export interface FlagDefinitionLike {
  key: string;
  defaultEnabled: boolean;
}

export type FlagStatus = "active" | "archived";

/** Serialized/DB row from `feature_flags`. */
export interface FlagRow {
  key: string;
  default_enabled: boolean;
  status: FlagStatus | string;
}

export type FlagSubjectType =
  | "global"
  | "user"
  | "account"
  | "plan"
  | "rollout";

export type Timestamp = string | number | Date;

/** Serialized/DB row from `feature_flag_rules`. */
export interface FlagRule {
  id: string;
  flag_key: string;
  priority: number;
  subject_type: FlagSubjectType;
  subject_id: string | null;
  enabled: boolean;
  rollout_percentage: number | null;
  starts_at: Timestamp | null;
  ends_at: Timestamp | null;
  created_at: Timestamp;
}

export interface EvaluationContext {
  userId?: string | null;
  accountId?: string | null;
  planId?: string | null;
  /**
   * Optional explicit rollout subject (e.g. an anonymous visitor id).
   * When omitted the rollout subject is `userId ?? accountId ?? "global"`.
   */
  subjectKey?: string | null;
}

export type FlagSet = Record<FlagKey, boolean>;

const SUBJECT_PRECEDENCE: Record<FlagSubjectType, number> = {
  user: 0,
  account: 1,
  plan: 2,
  rollout: 3,
  global: 4,
};

function toEpochMs(value: Timestamp): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return Date.parse(value);
}

function ruleSortKey(value: Timestamp): number {
  const ms = toEpochMs(value);
  return Number.isFinite(ms) ? ms : 0;
}

function isRuleActive(rule: FlagRule, nowMs: number): boolean {
  if (rule.starts_at !== null && rule.starts_at !== undefined) {
    const startsAt = toEpochMs(rule.starts_at);
    if (!(startsAt <= nowMs)) return false;
  }
  if (rule.ends_at !== null && rule.ends_at !== undefined) {
    const endsAt = toEpochMs(rule.ends_at);
    if (!(nowMs < endsAt)) return false;
  }
  return true;
}

function rolloutSubject(context: EvaluationContext): string {
  return (
    context.subjectKey ??
    context.userId ??
    context.accountId ??
    "global"
  );
}

function subjectMatches(
  rule: FlagRule,
  context: EvaluationContext,
  flagKey: string,
): boolean {
  switch (rule.subject_type) {
    case "global":
      return true;
    case "user":
      return (
        typeof context.userId === "string" &&
        context.userId.length > 0 &&
        rule.subject_id === context.userId
      );
    case "account":
      return (
        typeof context.accountId === "string" &&
        context.accountId.length > 0 &&
        rule.subject_id === context.accountId
      );
    case "plan":
      return (
        typeof context.planId === "string" &&
        context.planId.length > 0 &&
        rule.subject_id === context.planId
      );
    case "rollout": {
      if (
        rule.subject_id !== null ||
        typeof rule.rollout_percentage !== "number"
      ) {
        return false;
      }
      return (
        rolloutBucket(flagKey, rolloutSubject(context)) <
        rule.rollout_percentage
      );
    }
    default:
      return false;
  }
}

function compareRules(a: FlagRule, b: FlagRule): number {
  const precedence =
    (SUBJECT_PRECEDENCE[a.subject_type] ?? 99) -
    (SUBJECT_PRECEDENCE[b.subject_type] ?? 99);
  if (precedence !== 0) return precedence;
  if (a.priority !== b.priority) return b.priority - a.priority;
  const createdAt =
    ruleSortKey(b.created_at) - ruleSortKey(a.created_at);
  if (createdAt !== 0) return createdAt;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * Deterministic rollout bucket in `[0, 99]`.
 *
 * FNV-1a 32-bit over UTF-16 code units of `${flagKey}:${subject}`,
 * then modulo 100. Pure synchronous JS that produces the exact same
 * bucket in Node and browsers (no crypto/Web Crypto dependency and no
 * async). Good enough distribution for percentage rollouts and stable
 * across releases as long as the algorithm stays unchanged.
 */
export function rolloutBucket(flagKey: string, subject: string): number {
  const input = `${flagKey}:${subject}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

/**
 * Evaluate one flag.
 *
 * - Missing row: return definition.defaultEnabled (fail-safe).
 * - Non-active (archived) row: ignore rules, return row.default_enabled.
 * - Rules are filtered to this flag and their validity window
 *   (starts_at <= now, ends_at null or now < ends_at).
 * - Precedence: user > account > plan > rollout > global.
 * - Within a subject type: priority DESC, created_at DESC, id ASC.
 * - First matching rule wins; otherwise row.default_enabled.
 */
export function evaluateFlag(
  definition: FlagDefinitionLike,
  flagRow: FlagRow | null | undefined,
  rules: readonly FlagRule[],
  context: EvaluationContext,
  now: Timestamp,
): boolean {
  if (!flagRow) return definition.defaultEnabled;
  if (flagRow.status !== "active") return flagRow.default_enabled;

  const nowMs = toEpochMs(now);
  const matchingRules = rules
    .filter(
      (rule) =>
        rule.flag_key === definition.key && isRuleActive(rule, nowMs),
    )
    .sort(compareRules);

  for (const rule of matchingRules) {
    if (subjectMatches(rule, context, definition.key)) {
      return rule.enabled;
    }
  }
  return flagRow.default_enabled;
}

/**
 * Evaluate every key in FLAG_REGISTRY against the provided rows/rules.
 * Rows/rules for other keys are ignored; missing flags fall back to the
 * registry fail-safe default.
 */
export function evaluateFlags(
  flags: readonly FlagRow[],
  rules: readonly FlagRule[],
  context: EvaluationContext,
  now: Timestamp,
): FlagSet {
  const rowsByKey = new Map<string, FlagRow>();
  for (const flag of flags) {
    if (!rowsByKey.has(flag.key)) rowsByKey.set(flag.key, flag);
  }

  const result = {} as FlagSet;
  for (const key of FLAG_KEYS) {
    const definition = FLAG_REGISTRY[key];
    result[key] = evaluateFlag(
      definition,
      rowsByKey.get(key) ?? null,
      rules.filter((rule) => rule.flag_key === key),
      context,
      now,
    );
  }
  return result;
}
