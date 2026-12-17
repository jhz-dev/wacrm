// ============================================================
// /api/payments/bank-accounts/[id] — update / delete one account.
//
//   PATCH  — admin+, partial update (supports { isDefault: true }).
//   DELETE — admin+; deleting the default promotes the oldest
//            remaining account.
// ============================================================

import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/billing/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  deleteBankAccount,
  updateBankAccount,
} from "@/lib/payments/bank-accounts";
import { bankAccountValidationResponse } from "@/lib/payments/api-helpers";
import { requireManualPaymentsContext } from "@/lib/payments/gate";
import { isUuidString } from "@/lib/payments/validation";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

const t = getT("Payments.bankAccounts.api");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireManualPaymentsContext("admin");
    const rateLimit = checkRateLimit(
      `payments-bank-accounts-write:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuidString(id)) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }
    if (!isPlainObject(body) || Object.keys(body).length === 0) {
      return NextResponse.json(
        { error: t("invalidBody"), code: "invalid_body" },
        { status: 400 },
      );
    }

    const result = await updateBankAccount({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      id,
      input: body,
    });
    if (!result.ok) {
      if (result.status === "invalid") {
        return bankAccountValidationResponse(result.code);
      }
      if (result.status === "not_found") {
        return NextResponse.json(
          { error: t("notFound"), code: "not_found" },
          { status: 404 },
        );
      }
      return NextResponse.json(
        {
          error: t(result.status === "load_failed" ? "loadFailed" : "saveFailed"),
          code: result.status,
        },
        { status: 500 },
      );
    }
    return NextResponse.json({ account: result.account });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const ctx = await requireManualPaymentsContext("admin");
    const rateLimit = checkRateLimit(
      `payments-bank-accounts-write:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!rateLimit.success) return rateLimitResponse(rateLimit);

    const { id } = await params;
    if (!isUuidString(id)) {
      return NextResponse.json(
        { error: t("notFound"), code: "not_found" },
        { status: 404 },
      );
    }

    const result = await deleteBankAccount({
      db: supabaseAdmin(),
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) {
      if (result.status === "not_found") {
        return NextResponse.json(
          { error: t("notFound"), code: "not_found" },
          { status: 404 },
        );
      }
      return NextResponse.json(
        { error: t("saveFailed"), code: "save_failed" },
        { status: 500 },
      );
    }
    return NextResponse.json({
      ok: true,
      deletedId: result.deletedId,
      defaultAccountId: result.defaultAccountId,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
