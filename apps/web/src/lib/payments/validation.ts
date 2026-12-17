// ============================================================
// payments/validation — pure validators / normalizers for manual
// bank accounts and payment requests.
//
// No React, DB or Node-only imports: this module is shared by the
// server services/API routes and the client settings form.
// ============================================================

export const BANK_ACCOUNT_TYPES = ["savings", "checking"] as const;
export type BankAccountType = (typeof BANK_ACCOUNT_TYPES)[number];

export const BANK_ID_TYPES = ["cc", "nit"] as const;
export type BankIdType = (typeof BANK_ID_TYPES)[number];

export const BANK_ACCOUNT_LABEL_MAX = 100;
export const BANK_NAME_MAX = 100;
export const BANK_ACCOUNT_NUMBER_MIN = 4;
export const BANK_ACCOUNT_NUMBER_MAX = 40;
export const BANK_ID_NUMBER_MIN = 5;
export const BANK_ID_NUMBER_MAX = 20;
export const HOLDER_NAME_MIN = 2;
export const HOLDER_NAME_MAX = 150;
export const BRE_B_KEY_MIN = 3;
export const BRE_B_KEY_MAX = 100;

/** Same INTEGER ceiling used by payment links (Postgres integer). */
export const MAX_AMOUNT_CENTS = 2_147_483_647;
export const MANUAL_PAYMENT_CONCEPT_MAX = 100;

export interface BankAccountDto {
  id: string;
  accountId: string;
  label: string;
  bankName: string;
  accountType: BankAccountType;
  accountNumber: string;
  idType: BankIdType;
  idNumber: string;
  holderName: string;
  breBKey: string | null;
  isDefault: boolean;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NormalizedBankAccountInput {
  label: string;
  bankName: string;
  accountType: BankAccountType;
  accountNumber: string;
  idType: BankIdType;
  idNumber: string;
  holderName: string;
  breBKey: string | null;
  isDefault: boolean;
}

export type BankAccountValidationCode =
  | "invalid_label"
  | "invalid_bank_name"
  | "invalid_account_type"
  | "invalid_account_number"
  | "invalid_id_type"
  | "invalid_id_number"
  | "invalid_holder_name"
  | "invalid_bre_b_key";

export type BankAccountValidationResult =
  | { ok: true; value: NormalizedBankAccountInput }
  | { ok: false; code: BankAccountValidationCode };

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanDigits(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\s.-]/g, "").trim();
}

function isBankAccountType(value: string): value is BankAccountType {
  return (BANK_ACCOUNT_TYPES as readonly string[]).includes(value);
}

function isBankIdType(value: string): value is BankIdType {
  return (BANK_ID_TYPES as readonly string[]).includes(value);
}

export function validateBankAccountInput(input: {
  label?: unknown;
  bankName?: unknown;
  accountType?: unknown;
  accountNumber?: unknown;
  idType?: unknown;
  idNumber?: unknown;
  holderName?: unknown;
  breBKey?: unknown;
  isDefault?: unknown;
}): BankAccountValidationResult {
  const label = cleanText(input.label);
  if (label.length < 1 || label.length > BANK_ACCOUNT_LABEL_MAX) {
    return { ok: false, code: "invalid_label" };
  }

  const bankName = cleanText(input.bankName);
  if (bankName.length < 1 || bankName.length > BANK_NAME_MAX) {
    return { ok: false, code: "invalid_bank_name" };
  }

  const accountType = cleanText(input.accountType);
  if (!isBankAccountType(accountType)) {
    return { ok: false, code: "invalid_account_type" };
  }

  const accountNumber = cleanDigits(input.accountNumber);
  if (
    !new RegExp(
      `^[0-9]{${BANK_ACCOUNT_NUMBER_MIN},${BANK_ACCOUNT_NUMBER_MAX}}$`,
    ).test(accountNumber)
  ) {
    return { ok: false, code: "invalid_account_number" };
  }

  const idType = cleanText(input.idType);
  if (!isBankIdType(idType)) {
    return { ok: false, code: "invalid_id_type" };
  }

  const idNumber = cleanDigits(input.idNumber);
  if (
    !new RegExp(`^[0-9]{${BANK_ID_NUMBER_MIN},${BANK_ID_NUMBER_MAX}}$`).test(
      idNumber,
    )
  ) {
    return { ok: false, code: "invalid_id_number" };
  }

  const holderName = cleanText(input.holderName);
  if (holderName.length < HOLDER_NAME_MIN || holderName.length > HOLDER_NAME_MAX) {
    return { ok: false, code: "invalid_holder_name" };
  }

  let breBKey: string | null = null;
  if (
    input.breBKey !== undefined &&
    input.breBKey !== null &&
    input.breBKey !== ""
  ) {
    if (typeof input.breBKey !== "string") {
      return { ok: false, code: "invalid_bre_b_key" };
    }
    const trimmed = input.breBKey.trim();
    if (trimmed.length === 0) {
      breBKey = null;
    } else if (trimmed.length < BRE_B_KEY_MIN || trimmed.length > BRE_B_KEY_MAX) {
      return { ok: false, code: "invalid_bre_b_key" };
    } else {
      breBKey = trimmed;
    }
  }

  return {
    ok: true,
    value: {
      label,
      bankName,
      accountType,
      accountNumber,
      idType,
      idNumber,
      holderName,
      breBKey,
      isDefault: input.isDefault === true,
    },
  };
}

/** Parse a positive integer amount in COP cents (accepts digit strings). */
export function parseManualAmountCents(value: unknown): number | null {
  const candidate =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : value;
  if (
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate > 0
  ) {
    return candidate;
  }
  return null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidString(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function validateManualConcept(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > MANUAL_PAYMENT_CONCEPT_MAX) {
    return null;
  }
  return trimmed;
}
