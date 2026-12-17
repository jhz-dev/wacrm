// ============================================================
// parser/gate.ts — server-side feature/module gates.
//
// Server-only: reads the DB-backed parser_enabled flag via the
// feature-flags server loader and plan entitlements via billing. Do
// not import from client components.
//
//  - parser_enabled is a global kill switch, registry default OFF and
//    fail-closed.
//  - hasModule('parser') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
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

export type ParserModuleChecker = (
  accountId: string,
  module: "parser",
) => Promise<boolean>;

export interface ParserGateDeps {
  isEnabled?: FeatureFlagChecker;
  hasModule?: ParserModuleChecker;
}

/** Global kill switch. Registry default false (fail-closed). */
export async function parserGloballyEnabled(
  ctx: EvaluationContext = {},
  deps: ParserGateDeps = {},
): Promise<boolean> {
  const checker = deps.isEnabled ?? isFeatureEnabled;
  try {
    return (await checker("parser_enabled", ctx)) === true;
  } catch {
    return FLAG_REGISTRY.parser_enabled.defaultEnabled;
  }
}

/**
 * True only when the global flag is on AND the account has the
 * `parser` module. Any error (DB/RPC/throw) fails CLOSED.
 */
export async function isParserAvailable(
  accountId: string,
  deps: ParserGateDeps = {},
): Promise<boolean> {
  if (!accountId) return false;
  if (!(await parserGloballyEnabled({ accountId }, deps))) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "parser")) === true;
  } catch {
    return false;
  }
}
