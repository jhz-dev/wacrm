// ============================================================
// parser/gate.ts — server-side feature/module gates.
//
// Server-only: imports `hasModule` from billing, which uses the
// service-role admin client. Do not import from client components.
//
//  - PARSER_ENABLED is a global kill switch, default OFF and
//    fail-closed: ONLY the literal string "true" enables it.
//  - hasModule('parser') is the plan entitlement authority and is
//    fail-closed: errors/throws resolve to false.
// ============================================================

import { hasModule } from "@/lib/billing/subscription";

export type ParserModuleChecker = (
  accountId: string,
  module: "parser",
) => Promise<boolean>;

export interface ParserGateDeps {
  env?: NodeJS.ProcessEnv;
  hasModule?: ParserModuleChecker;
}

/** Global kill switch. Default false; only explicit "true" enables. */
export function parserGloballyEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PARSER_ENABLED;
  if (raw === undefined) return false;
  return raw.trim().toLowerCase() === "true";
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
  if (!parserGloballyEnabled(deps.env ?? process.env)) return false;
  const checker = deps.hasModule ?? hasModule;
  try {
    return (await checker(accountId, "parser")) === true;
  } catch {
    return false;
  }
}
