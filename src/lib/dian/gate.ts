// ============================================================
// dian/gate.ts — server-side feature/module gates.
//
// Server-only: imports `hasModule` from billing, which uses the
// service-role admin client. Do not import from client components.
//
//  - DIAN_ENABLED is a global kill switch, default OFF and
//    fail-closed: ONLY "true" (trimmed, case-insensitive) enables it.
//  - hasModule('dian') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
//  - Delivery email flag is fail-closed and also requires a from address.
// ============================================================

import { hasModule } from "@/lib/billing/subscription";

export type DianModuleChecker = (
  accountId: string,
  module: "dian",
) => Promise<boolean>;

export interface DianGateDeps {
  env?: NodeJS.ProcessEnv;
  hasModule?: DianModuleChecker;
}

/** Global kill switch. Default false; only explicit "true" enables. */
export function dianGloballyEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.DIAN_ENABLED;
  if (raw === undefined) return false;
  return raw.trim().toLowerCase() === "true";
}

/** Email delivery requires both DIAN_EMAIL_ENABLED=true and a from address. */
export function dianDeliveryEmailEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = (env.DIAN_EMAIL_ENABLED ?? "").trim().toLowerCase() === "true";
  const from = (env.DIAN_EMAIL_FROM ?? "").trim();
  return enabled && from.length > 0;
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
  if (!dianGloballyEnabled(deps.env ?? process.env)) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "dian")) === true;
  } catch {
    return false;
  }
}
