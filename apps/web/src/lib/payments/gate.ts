// ============================================================
// payments/gate — server-only feature + entitlement gates for manual
// bank transfer / Bre-B payments and receipt review.
//
// Rules (fail-closed in EVERY branch):
//   - bank transfer instructions/account management require BOTH
//     the plan entitlement `payments.bank_transfer` AND the DB flag
//     `payments_bank_transfer_enabled` (registry default false).
//   - receipt review requires `payments.receipt_review` AND
//     `payments_receipt_review_enabled` (registry default false).
//   - routes resolve session + minimum role through
//     `requireManualPaymentsContext(minRole)`; reads use viewer+ and
//     mutations use admin+ (documented in docs/manual-payments.md).
// ============================================================

import type { AccountContext } from "@/lib/auth/account";
import { hasMinRole, type AccountRole } from "@/lib/auth/roles";
import {
  hasFeature,
  isFeatureEnabled,
  type FeatureFlagChecker,
} from "@/lib/feature-flags/server";
import { getT } from "@/lib/i18n/translate";

export const PAYMENTS_BANK_TRANSFER_FEATURE = "payments.bank_transfer";
export const PAYMENTS_BANK_TRANSFER_FLAG = "payments_bank_transfer_enabled" as const;
export const PAYMENTS_RECEIPT_REVIEW_FEATURE = "payments.receipt_review";
export const PAYMENTS_RECEIPT_REVIEW_FLAG = "payments_receipt_review_enabled" as const;

export interface PaymentsGateDeps {
  isFlagEnabled?: FeatureFlagChecker;
  hasFeature?: (accountId: string, featureKey: string) => Promise<boolean>;
}

export interface PaymentsGateContext {
  userId?: string | null;
  planId?: string | null;
}

const tAuth = getT("LibErrors.auth");
const tPayments = getT("Payments.bankAccounts");
const tReceipts = getT("Payments.receipts");

async function paymentGate(input: {
  accountId: string;
  featureKey: string;
  flagKey: "payments_bank_transfer_enabled" | "payments_receipt_review_enabled";
  context?: PaymentsGateContext;
  deps?: PaymentsGateDeps;
}): Promise<boolean> {
  const { accountId, featureKey, flagKey, context, deps = {} } = input;
  if (!accountId) return false;
  try {
    const flagOn = await (deps.isFlagEnabled ?? isFeatureEnabled)(flagKey, {
      accountId,
      ...(context?.userId ? { userId: context.userId } : {}),
      ...(context?.planId ? { planId: context.planId } : {}),
    });
    if (flagOn !== true) return false;
    const entitled = await (deps.hasFeature ?? hasFeature)(accountId, featureKey);
    return entitled === true;
  } catch {
    return false;
  }
}

export async function bankTransferEnabledForAccount(
  accountId: string,
  context?: PaymentsGateContext,
  deps?: PaymentsGateDeps,
): Promise<boolean> {
  return paymentGate({
    accountId,
    featureKey: PAYMENTS_BANK_TRANSFER_FEATURE,
    flagKey: PAYMENTS_BANK_TRANSFER_FLAG,
    context,
    deps,
  });
}

export async function receiptReviewEnabledForAccount(
  accountId: string,
  context?: PaymentsGateContext,
  deps?: PaymentsGateDeps,
): Promise<boolean> {
  return paymentGate({
    accountId,
    featureKey: PAYMENTS_RECEIPT_REVIEW_FEATURE,
    flagKey: PAYMENTS_RECEIPT_REVIEW_FLAG,
    context,
    deps,
  });
}

export async function requireManualPaymentsContext(
  minRole: AccountRole = "viewer",
): Promise<AccountContext> {
  // Dynamic import keeps the AI pipeline / tools from eagerly pulling
  // next/headers through auth/account.
  const { getCurrentAccount, ForbiddenError } = await import("@/lib/auth/account");
  const ctx = await getCurrentAccount();
  if (!hasMinRole(ctx.role, minRole)) {
    throw new ForbiddenError(
      tAuth("requiresRole", { min: tAuth(`roleNames.${minRole}`) }),
    );
  }
  const allowed = await bankTransferEnabledForAccount(
    ctx.accountId,
    { userId: ctx.userId },
  );
  if (!allowed) {
    throw new ForbiddenError(tPayments("featureDisabled"));
  }
  return ctx;
}

/**
 * Receipt review routes gate on `payments.receipt_review` + the
 * `payments_receipt_review_enabled` flag (not the bank-transfer gate:
 * reviewing receipts must not require the transfer instruction flag to
 * be on simultaneously). Fail-closed, same 401/403 contract.
 */
export async function requireReceiptReviewContext(
  minRole: AccountRole = "viewer",
): Promise<AccountContext> {
  const { getCurrentAccount, ForbiddenError } = await import("@/lib/auth/account");
  const ctx = await getCurrentAccount();
  if (!hasMinRole(ctx.role, minRole)) {
    throw new ForbiddenError(
      tAuth("requiresRole", { min: tAuth(`roleNames.${minRole}`) }),
    );
  }
  const allowed = await receiptReviewEnabledForAccount(
    ctx.accountId,
    { userId: ctx.userId },
  );
  if (!allowed) {
    throw new ForbiddenError(tReceipts("featureDisabled"));
  }
  return ctx;
}
