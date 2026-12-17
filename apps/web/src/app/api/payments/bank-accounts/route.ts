// ============================================================
// /api/payments/bank-accounts — manual transfer / Bre-B accounts.
//
//   GET  — viewer+ lists the account's bank accounts.
//   POST — admin creates a bank account (feature + flag gated).
//
// Mutations use the service-role client with explicit account_id
// filters; validation codes are stable for the UI form.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import { createBankAccount, listBankAccounts } from "@/lib/payments/bank-accounts";
import { bankAccountValidationResponse } from "@/lib/payments/api-helpers";
import { requireManualPaymentsContext } from "@/lib/payments/gate";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.bankAccounts.api");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function GET() {
  try {
    const ctx = await requireManualPaymentsContext("viewer");
    const rateLimit = checkRateLimit(
      `payments-bank-accounts-read:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const result = await listBankAccounts(supabaseAdmin(), ctx.accountId);
    if (!result.ok) {
      return NextResponse.json(
        { error: t("loadFailed"), code: "load_failed" },
        { status: 500 },
      );
    }
    return NextResponse.json({ accounts: result.accounts });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireManualPaymentsContext("admin");
    const rateLimit = checkRateLimit(
      `payments-bank-accounts-write:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (!isPlainObject(body)) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }

    const result = await createBankAccount({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      userId: ctx.userId,
      input: body,
    });
    if (!result.ok) {
      if (result.status === "invalid") {
        return bankAccountValidationResponse(result.code);
      }
      return NextResponse.json(
        {
          error: t(result.status === "load_failed" ? "loadFailed" : "saveFailed"),
          code: result.status,
        },
        { status: 500 },
      );
    }
    return NextResponse.json({ account: result.account }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
