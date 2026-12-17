// ============================================================
// Gate server-side por módulo — el equivalente comercial de
// `requireRole` (src/lib/auth/account.ts).
//
// Uso en cualquier route handler (2 líneas, como pide el plan):
//
//   try {
//     const ctx = await requireModule("collections");
//     …
//   } catch (err) {
//     return toErrorResponse(err);
//   }
//
// La autoridad de "¿tiene el módulo?" es la RPC
// `account_has_module` (061) vía `hasModule` — que respeta el
// vencimiento del trial en la DB y falla CERRADO (false) ante
// cualquier error. Este helper traduce ese false en
// `ForbiddenError` (403 + mensaje del catálogo activo), nunca 500.
// ============================================================

import {
  ForbiddenError,
  getCurrentAccount,
  type AccountContext,
} from "@/lib/auth/account";
import { getT } from "@/lib/i18n/translate";

import { hasModule } from "./subscription";
import type { ModuleId } from "./types";

const tGate = getT("Billing.gate");
const tModule = getT("Billing.modules");

/**
 * Resuelve el contexto de la cuenta y verifica el módulo. Lanza
 * `UnauthorizedError` sin sesión, `ForbiddenError` sin el módulo
 * (o si la verificación falla — fail-closed).
 */
export async function requireModule(
  module: ModuleId,
): Promise<AccountContext> {
  const ctx = await getCurrentAccount();
  const allowed = await hasModule(ctx.accountId, module);
  if (!allowed) {
    throw new ForbiddenError(tGate("denied", { module: tModule(module) }));
  }
  return ctx;
}
