// ============================================================
// scheduling/gate.ts — server-side feature/module gates.
//
// Server-only: imports `hasModule` from billing, which uses the
// service-role admin client. Do not import from client components.
//
//  - SCHEDULING_ENABLED is the global kill switch (default ON when
//    unset, per design; "false"/"0" disables every scheduling surface).
//  - hasModule('scheduling') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
//  - Google sync / deposits flags default OFF (v1.1, fail-closed).
// ============================================================

import { hasModule } from "@/lib/billing/subscription";

export type SchedulingModuleChecker = (
  accountId: string,
  module: "scheduling",
) => Promise<boolean>;

export interface SchedulingGateDeps {
  env?: NodeJS.ProcessEnv;
  hasModule?: SchedulingModuleChecker;
}

/** Global kill switch. Default true; only explicit false/0 disables it. */
export function schedulingGloballyEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.SCHEDULING_ENABLED;
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== "false" && normalized !== "0";
}

export function schedulingGoogleSyncEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env.SCHEDULING_GOOGLE_SYNC_ENABLED ?? "").trim().toLowerCase() === "true";
}

export function schedulingDepositsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env.SCHEDULING_DEPOSITS_ENABLED ?? "").trim().toLowerCase() === "true";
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
  if (!schedulingGloballyEnabled(deps.env ?? process.env)) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "scheduling")) === true;
  } catch {
    return false;
  }
}
