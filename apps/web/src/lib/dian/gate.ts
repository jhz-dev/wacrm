// ============================================================
// dian/gate.ts — server-side feature/module gates.
//
// Server-only: reads DB-backed dian flags via the feature-flags server
// loader and plan entitlements via billing. Do not import from client
// components.
//
//  - dian_enabled is a global kill switch, registry default OFF and
//    fail-closed.
//  - hasModule('dian') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
//  - Email delivery flag is fail-closed and also requires the
//    DIAN_EMAIL_FROM deployment config.
// ============================================================

import {
  FLAG_REGISTRY,
  type EvaluationContext,
} from "@chatteo/feature-flags";

import { hasModule } from "@/lib/billing/subscription";
import {
  isFeatureEnabled,
  type FeatureFlagChecker,
} from "@/lib/feature-flags/server";

export type DianModuleChecker = (
  accountId: string,
  module: "dian",
) => Promise<boolean>;

export interface DianGateDeps {
  env?: NodeJS.ProcessEnv;
  isEnabled?: FeatureFlagChecker;
  hasModule?: DianModuleChecker;
}

/** Global kill switch. Registry default false (fail-closed). */
export async function dianGloballyEnabled(
  ctx: EvaluationContext = {},
  deps: DianGateDeps = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker("dian_enabled", ctx)) === true;
  } catch {
    return FLAG_REGISTRY.dian_enabled.defaultEnabled;
  }
}

/**
 * Email delivery requires both the DB flag `dian_email_enabled` and the
 * `DIAN_EMAIL_FROM` deployment config. Fail-closed on any error.
 */
export async function dianDeliveryEmailEnabled(
  ctx: EvaluationContext = {},
  deps: DianGateDeps = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  const from = (env.DIAN_EMAIL_FROM ?? "").trim();
  if (from.length === 0) return false;
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker("dian_email_enabled", ctx)) === true;
  } catch {
    return FLAG_REGISTRY.dian_email_enabled.defaultEnabled;
  }
}

/**
 * True only when the global flag is on AND the account has the
 * `dian` module. Any error (DB/RPC/throw) fails CLOSED.
 */
export async function isDianAvailable(
  accountId: string,
  deps: DianGateDeps = {},
): Promise<boolean> {
  if (!accountId) return false;
  if (!(await dianGloballyEnabled({ accountId }, deps))) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "dian")) === true;
  } catch {
    return false;
  }
}
