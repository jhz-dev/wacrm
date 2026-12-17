// ============================================================
// scheduling/gate.ts — server-side feature/module gates.
//
// Server-only: reads DB-backed feature flags via the feature-flags
// server loader and plan entitlements via billing. Do not import from
// client components.
//
//  - scheduling_enabled is the global kill switch (registry default
//    ON; DB fail-safe falls back to the registry default).
//  - hasModule('scheduling') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
//  - Google sync / deposits flags default OFF (fail-closed).
// ============================================================

import {
  FLAG_REGISTRY,
  type EvaluationContext,
  type FlagKey,
} from "@chatteo/feature-flags";

import { hasModule } from "@/lib/billing/subscription";
import {
  isFeatureEnabled,
  type FeatureFlagChecker,
} from "@/lib/feature-flags/server";

export type SchedulingModuleChecker = (
  accountId: string,
  module: "scheduling",
) => Promise<boolean>;

export interface SchedulingGateDeps {
  isEnabled?: FeatureFlagChecker;
  hasModule?: SchedulingModuleChecker;
}

async function resolveSchedulingFlag(
  key: "scheduling_enabled" | "scheduling_google_sync_enabled" | "scheduling_deposits_enabled",
  ctx: EvaluationContext,
  deps: SchedulingGateDeps,
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker(key, ctx)) === true;
  } catch {
    return FLAG_REGISTRY[key].defaultEnabled;
  }
}

/** Global kill switch. Registry default true (fail-safe). */
export async function schedulingGloballyEnabled(
  ctx: EvaluationContext = {},
  deps: SchedulingGateDeps = {},
): Promise<boolean> {
  return resolveSchedulingFlag("scheduling_enabled", ctx, deps);
}

/** Google Calendar sync flag. Registry default false (fail-closed). */
export async function schedulingGoogleSyncEnabled(
  ctx: EvaluationContext = {},
  deps: SchedulingGateDeps = {},
): Promise<boolean> {
  return resolveSchedulingFlag("scheduling_google_sync_enabled", ctx, deps);
}

/** Wompi BYOA deposits flag. Registry default false (fail-closed). */
export async function schedulingDepositsEnabled(
  ctx: EvaluationContext = {},
  deps: SchedulingGateDeps = {},
): Promise<boolean> {
  return resolveSchedulingFlag("scheduling_deposits_enabled", ctx, deps);
}

/**
 * True only when the global flag is on AND the account has the
 * `scheduling` module. Any error (DB/RPC/throw) fails CLOSED.
 */
export async function isSchedulingAvailable(
  accountId: string,
  deps: SchedulingGateDeps = {},
): Promise<boolean> {
  if (!accountId) return false;
  if (!(await schedulingGloballyEnabled({ accountId }, deps))) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "scheduling")) === true;
  } catch {
    return false;
  }
}

export type { FlagKey };
