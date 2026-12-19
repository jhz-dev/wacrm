// ============================================================
// Server-authoritative feature flags + plan entitlements loader.
//
// Server-only: uses the service-role admin client to read
// `feature_flags` / `feature_flag_rules` / `features` and to call
// `account_has_feature`. Never import this module from client
// components (the client snapshot comes from GET /api/feature-flags).
//
// Fail-safe: any DB/config error resolves to the registry defaults in
// `@chatteo/feature-flags` (never throws) and entitlement reads fail
// closed (`false`). Flags/rules are cached in-process for ~30s with
// promise dedupe; unsuccessful loads are not cached so recovery is
// immediate.
// ============================================================

import {
  FLAG_REGISTRY,
  FLAG_KEYS,
  evaluateFlag,
  evaluateFlags,
  isKnownFlagKey,
  type EvaluationContext,
  type FlagKey,
  type FlagRow,
  type FlagRule,
  type FlagSet,
  type FlagSubjectType,
} from "@chatteo/feature-flags";

import type { AccountContext } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";

export const FEATURE_FLAGS_CACHE_TTL_MS = 30_000;
export const FEATURE_FLAG_PLAN_CACHE_TTL_MS = 30_000;

export type FeatureFlagContext = EvaluationContext;

export type FeatureFlagChecker = (
  key: FlagKey,
  context?: FeatureFlagContext,
) => Promise<boolean>;

export interface FlagDataSnapshot {
  rows: FlagRow[];
  rules: FlagRule[];
}

interface CacheEntry {
  snapshot: FlagDataSnapshot;
  expiresAt: number;
}

interface PlanCacheEntry {
  planId: string | null;
  expiresAt: number;
}

const SUBJECT_TYPES: ReadonlySet<string> = new Set([
  "global",
  "user",
  "account",
  "plan",
  "rollout",
]);

/**
 * Known seeded catalog keys used only as a fallback when the `features`
 * table cannot be read. Entitlement checks still go through the RPC and
 * fail closed (`false`) on error.
 */
const FALLBACK_FEATURE_KEYS = [
  "crm_ai",
  "collections",
  "scheduling",
  "dian",
  "parser",
  "payments.wompi_byoa",
  "payments.bank_transfer",
  "payments.receipt_review",
] as const;

const FEATURE_LABEL_KEYS: Record<string, string> = {
  crm_ai: "crmAi",
  collections: "collections",
  scheduling: "scheduling",
  dian: "dian",
  parser: "parser",
  broadcasts: "broadcasts",
  "payments.wompi_byoa": "paymentsWompiByoa",
  "payments.bank_transfer": "paymentsBankTransfer",
  "payments.receipt_review": "paymentsReceiptReview",
};

const tGate = getT("Billing.gate");
const tFeatures = getT("Billing.features");

let snapshotCache: CacheEntry | null = null;
let snapshotInflight: Promise<FlagDataSnapshot | null> | null = null;
const planCache = new Map<string, PlanCacheEntry>();
let catalogCache: { keys: string[]; expiresAt: number } | null = null;
let catalogInflight: Promise<string[]> | null = null;

/**
 * Test-only override map. When set, flag reads short-circuit to
 * registry defaults overlaid with these values (no DB access). Reset
 * with `__resetFeatureFlagsCacheForTests`.
 */
let testFlagOverrides: Partial<FlagSet> | null = null;

export function registryFlagDefaults(): FlagSet {
  const defaults = {} as FlagSet;
  for (const key of FLAG_KEYS) {
    defaults[key] = FLAG_REGISTRY[key].defaultEnabled;
  }
  return defaults;
}

function normalizeBoolean(value: unknown): boolean {
  return value === true;
}

function normalizeFlagRows(raw: unknown): FlagRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: FlagRow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.key !== "string" ||
      row.key.length === 0 ||
      typeof row.status !== "string"
    ) {
      continue;
    }
    rows.push({
      key: row.key,
      default_enabled: normalizeBoolean(row.default_enabled),
      status: row.status,
    });
  }
  return rows;
}

function normalizeNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

function normalizeTimestampOrNull(value: unknown): string | number | null {
  if (typeof value === "string" || typeof value === "number") return value;
  return null;
}

function normalizeFlagRules(raw: unknown): FlagRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: FlagRule[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      typeof row.flag_key !== "string" ||
      typeof row.subject_type !== "string" ||
      !SUBJECT_TYPES.has(row.subject_type) ||
      typeof row.enabled !== "boolean"
    ) {
      continue;
    }
    const createdAt = normalizeTimestampOrNull(row.created_at) ?? 0;
    rules.push({
      id: row.id,
      flag_key: row.flag_key,
      priority:
        typeof row.priority === "number" && Number.isFinite(row.priority)
          ? row.priority
          : 0,
      subject_type: row.subject_type as FlagSubjectType,
      subject_id: typeof row.subject_id === "string" ? row.subject_id : null,
      enabled: row.enabled,
      rollout_percentage: normalizeNumberOrNull(row.rollout_percentage),
      starts_at: normalizeTimestampOrNull(row.starts_at),
      ends_at: normalizeTimestampOrNull(row.ends_at),
      created_at: createdAt,
    });
  }
  return rules;
}

function hasAdminConfig(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() &&
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
  );
}

function logLoadFailure(scope: string, code: string): void {
  console.error(`[feature-flags] ${scope} failed:`, JSON.stringify({ code }));
}

async function fetchFlagSnapshot(): Promise<FlagDataSnapshot | null> {
  if (!hasAdminConfig()) return null;
  try {
    const admin = supabaseAdmin();
    const [flagsResult, rulesResult] = await Promise.all([
      admin
        .from("feature_flags")
        .select("key, default_enabled, status"),
      admin
        .from("feature_flag_rules")
        .select(
          "id, flag_key, priority, subject_type, subject_id, enabled, rollout_percentage, starts_at, ends_at, created_at",
        ),
    ]);
    if (flagsResult.error || rulesResult.error) {
      logLoadFailure(
        "load",
        flagsResult.error?.code ?? rulesResult.error?.code ?? "error",
      );
      return null;
    }
    return {
      rows: normalizeFlagRows(flagsResult.data),
      rules: normalizeFlagRules(rulesResult.data),
    };
  } catch (err) {
    logLoadFailure(
      "load",
      err instanceof Error ? err.name : "exception",
    );
    return null;
  }
}

async function loadFlagSnapshot(): Promise<FlagDataSnapshot | null> {
  const now = Date.now();
  if (snapshotCache && snapshotCache.expiresAt > now) {
    return snapshotCache.snapshot;
  }
  if (snapshotInflight) return snapshotInflight;

  snapshotInflight = fetchFlagSnapshot()
    .then((snapshot) => {
      if (snapshot) {
        snapshotCache = {
          snapshot,
          expiresAt: Date.now() + FEATURE_FLAGS_CACHE_TTL_MS,
        };
      }
      return snapshot;
    })
    .finally(() => {
      snapshotInflight = null;
    });
  return snapshotInflight;
}

function isUsableId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function resolveLivePlanId(accountId: string): Promise<string | null> {
  const now = Date.now();
  const cached = planCache.get(accountId);
  if (cached && cached.expiresAt > now) return cached.planId;
  if (!hasAdminConfig()) return null;

  try {
    const admin = supabaseAdmin();
    const { data, error } = await admin
      .from("subscriptions")
      .select("plan_id, status, trial_ends_at, current_period_end")
      .eq("account_id", accountId)
      .in("status", ["trialing", "active"]);
    if (error) {
      logLoadFailure("plan lookup", error.code ?? "error");
      return null;
    }

    let best: {
      planId: string;
      active: boolean;
      periodEndMs: number;
    } | null = null;

    const rows = Array.isArray(data) ? data : [];
    for (const entry of rows) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as Record<string, unknown>;
      if (!isUsableId(row.plan_id)) continue;
      const status = row.status;
      if (status !== "active" && status !== "trialing") continue;
      if (status === "trialing") {
        const trialEndsRaw = row.trial_ends_at;
        const trialEndsMs =
          typeof trialEndsRaw === "string" ? Date.parse(trialEndsRaw) : NaN;
        if (!Number.isFinite(trialEndsMs) || trialEndsMs <= now) continue;
      }
      const periodEndRaw = row.current_period_end;
      const periodEndMs =
        typeof periodEndRaw === "string" ? Date.parse(periodEndRaw) : 0;
      const candidate = {
        planId: row.plan_id,
        active: status === "active",
        periodEndMs: Number.isFinite(periodEndMs) ? periodEndMs : 0,
      };
      if (
        !best ||
        (candidate.active && !best.active) ||
        (candidate.active === best.active &&
          candidate.periodEndMs > best.periodEndMs)
      ) {
        best = candidate;
      }
    }

    const planId = best?.planId ?? null;
    planCache.set(accountId, {
      planId,
      expiresAt: now + FEATURE_FLAG_PLAN_CACHE_TTL_MS,
    });
    return planId;
  } catch (err) {
    logLoadFailure(
      "plan lookup",
      err instanceof Error ? err.name : "exception",
    );
    return null;
  }
}

function hasPlanRuleFor(
  snapshot: FlagDataSnapshot,
  keys: readonly FlagKey[],
): boolean {
  const keySet = new Set<string>(keys);
  return snapshot.rules.some(
    (rule) =>
      rule.subject_type === "plan" && keySet.has(rule.flag_key),
  );
}

async function resolveEvaluationContext(
  context: FeatureFlagContext | undefined,
  snapshot: FlagDataSnapshot,
  keys: readonly FlagKey[],
): Promise<EvaluationContext> {
  const resolved: EvaluationContext = {
    userId: context?.userId ?? null,
    accountId: context?.accountId ?? null,
    planId: context?.planId ?? null,
  };
  if (context?.subjectKey !== undefined) {
    resolved.subjectKey = context.subjectKey;
  }

  if (
    !isUsableId(resolved.planId) &&
    isUsableId(resolved.accountId) &&
    hasPlanRuleFor(snapshot, keys)
  ) {
    const planId = await resolveLivePlanId(resolved.accountId);
    if (planId) resolved.planId = planId;
  }

  return resolved;
}

/**
 * Evaluate every registry flag for the given context.
 * Missing rows/DB errors resolve to the registry fail-safe defaults.
 */
export async function getFeatureFlags(
  context: FeatureFlagContext = {},
): Promise<FlagSet> {
  if (testFlagOverrides !== null) {
    return { ...registryFlagDefaults(), ...testFlagOverrides };
  }

  const snapshot = await loadFlagSnapshot();
  if (!snapshot) return registryFlagDefaults();

  const resolved = await resolveEvaluationContext(
    context,
    snapshot,
    FLAG_KEYS,
  );
  return evaluateFlags(snapshot.rows, snapshot.rules, resolved, new Date());
}

/** Evaluate one flag for the given context (fail-safe registry default). */
export async function isFeatureEnabled(
  key: FlagKey,
  context: FeatureFlagContext = {},
): Promise<boolean> {
  if (!isKnownFlagKey(key)) return false;
  const definition = FLAG_REGISTRY[key];

  if (testFlagOverrides !== null) {
    const override = testFlagOverrides[key];
    return override === undefined ? definition.defaultEnabled : override;
  }

  const snapshot = await loadFlagSnapshot();
  if (!snapshot) return definition.defaultEnabled;

  const resolved = await resolveEvaluationContext(context, snapshot, [key]);
  const row = snapshot.rows.find((candidate) => candidate.key === key) ?? null;
  return evaluateFlag(
    definition,
    row,
    snapshot.rules,
    resolved,
    new Date(),
  );
}

// ============================================================
// Plan entitlements (features catalog + account_has_feature RPC)
// ============================================================

async function fetchFeatureCatalogKeys(): Promise<string[]> {
  const fallback = [...FALLBACK_FEATURE_KEYS];
  if (!hasAdminConfig()) return fallback;
  try {
    const admin = supabaseAdmin();
    const { data, error } = await admin.from("features").select("key");
    if (error) {
      logLoadFailure("catalog lookup", error.code ?? "error");
      return fallback;
    }
    const keys = (Array.isArray(data) ? data : [])
      .map((entry) =>
        entry && typeof entry === "object"
          ? (entry as Record<string, unknown>).key
          : null,
      )
      .filter((key): key is string => isUsableId(key));
    return keys.length > 0 ? keys : fallback;
  } catch (err) {
    logLoadFailure(
      "catalog lookup",
      err instanceof Error ? err.name : "exception",
    );
    return fallback;
  }
}

async function loadFeatureCatalogKeys(): Promise<string[]> {
  const now = Date.now();
  if (catalogCache && catalogCache.expiresAt > now) {
    return catalogCache.keys;
  }
  if (catalogInflight) return catalogInflight;

  catalogInflight = fetchFeatureCatalogKeys()
    .then((keys) => {
      catalogCache = {
        keys,
        expiresAt: Date.now() + FEATURE_FLAGS_CACHE_TTL_MS,
      };
      return keys;
    })
    .finally(() => {
      catalogInflight = null;
    });
  return catalogInflight;
}

/** Fail-closed entitlement check via `account_has_feature` RPC. */
export async function hasFeature(
  accountId: string,
  featureKey: string,
): Promise<boolean> {
  if (!isUsableId(accountId) || !isUsableId(featureKey)) return false;
  try {
    const { data, error } = await supabaseAdmin().rpc("account_has_feature", {
      target_account_id: accountId,
      target_feature_key: featureKey,
    });
    if (error) {
      logLoadFailure("entitlement lookup", error.code ?? "error");
      return false;
    }
    return data === true;
  } catch (err) {
    logLoadFailure(
      "entitlement lookup",
      err instanceof Error ? err.name : "exception",
    );
    return false;
  }
}

/**
 * Effective entitlements for every catalog feature of an account.
 * Individual RPC errors fail closed to `false`.
 */
export async function getAccountFeatures(
  accountId: string,
): Promise<Record<string, boolean>> {
  const keys = await loadFeatureCatalogKeys();
  if (!isUsableId(accountId)) {
    return Object.fromEntries(keys.map((key) => [key, false]));
  }
  const entries = await Promise.all(
    keys.map(async (key) => [key, await hasFeature(accountId, key)] as const),
  );
  return Object.fromEntries(entries);
}

function featureLabel(featureKey: string): string {
  const labelKey = FEATURE_LABEL_KEYS[featureKey];
  return labelKey ? tFeatures(labelKey) : featureKey;
}

/**
 * Resolve the caller's account context and require an entitlement.
 * Mirrors `requireModule`: throws 401/403, never 500 for a denied feature.
 */
export async function requireFeature(
  featureKey: string,
): Promise<AccountContext> {
  // Dynamic import keeps middleware (which only needs isFeatureEnabled)
  // from eagerly pulling `next/headers` through auth/account.
  const { ForbiddenError, getCurrentAccount } = await import(
    "@/lib/auth/account"
  );
  const ctx = await getCurrentAccount();
  const allowed = await hasFeature(ctx.accountId, featureKey);
  if (!allowed) {
    throw new ForbiddenError(
      tGate("featureDenied", { feature: featureLabel(featureKey) }),
    );
  }
  return ctx;
}

// ============================================================
// Test-only hooks
// ============================================================

/** Test-only: force a flag value without touching Supabase. */
export function __setFeatureFlagForTests(
  key: FlagKey,
  enabled: boolean,
): void {
  testFlagOverrides = { ...(testFlagOverrides ?? {}), [key]: enabled };
}

/**
 * Test-only: reset the in-process cache, plan cache, catalog cache and
 * any flag overrides installed by `__setFeatureFlagForTests`.
 */
export function __resetFeatureFlagsCacheForTests(): void {
  snapshotCache = null;
  snapshotInflight = null;
  planCache.clear();
  catalogCache = null;
  catalogInflight = null;
  testFlagOverrides = null;
}
