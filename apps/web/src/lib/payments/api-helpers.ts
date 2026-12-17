// ============================================================
// payments/api-helpers — shared route error mapping.
// ============================================================

import { NextResponse } from "next/server";

import { getT } from "@/lib/i18n/translate";

import type { BankAccountValidationCode } from "./validation";

const t = getT("Payments.bankAccounts.api");

export const BANK_ACCOUNT_VALIDATION_KEYS: Record<
  BankAccountValidationCode,
  string
> = {
  invalid_label: "invalidLabel",
  invalid_bank_name: "invalidBankName",
  invalid_account_type: "invalidAccountType",
  invalid_account_number: "invalidAccountNumber",
  invalid_id_type: "invalidIdType",
  invalid_id_number: "invalidIdNumber",
  invalid_holder_name: "invalidHolderName",
  invalid_bre_b_key: "invalidBreBKey",
};

export function bankAccountValidationResponse(code: BankAccountValidationCode) {
  return NextResponse.json(
    { error: t(BANK_ACCOUNT_VALIDATION_KEYS[code]), code },
    { status: 400 },
  );
}
