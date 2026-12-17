// ============================================================
// payments/bank-accounts — account-scoped CRUD for manual
// transfer / Bre-B accounts.
//
// Every query filters explicitly by account_id (callers pass the
// service-role client; tenancy is enforced here + RLS still limits
// authenticated reads). Validation is pure (validation.ts).
// Never logs account numbers / ID numbers / holder names.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  validateBankAccountInput,
  type BankAccountDto,
  type BankAccountType,
  type BankIdType,
  type BankAccountValidationCode,
} from "./validation";

interface BankAccountRow {
  id?: unknown;
  account_id?: unknown;
  label?: unknown;
  bank_name?: unknown;
  account_type?: unknown;
  account_number?: unknown;
  id_type?: unknown;
  id_number?: unknown;
  holder_name?: unknown;
  bre_b_key?: unknown;
  is_default?: unknown;
  created_by_user_id?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

export type BankAccountListResult =
  | { ok: true; accounts: BankAccountDto[] }
  | { ok: false; status: "load_failed" };

export type BankAccountWriteResult =
  | { ok: true; account: BankAccountDto }
  | { ok: false; status: "invalid"; code: BankAccountValidationCode }
  | { ok: false; status: "not_found" }
  | { ok: false; status: "load_failed" }
  | { ok: false; status: "save_failed" };

export type BankAccountDeleteResult =
  | { ok: true; deletedId: string; defaultAccountId: string | null }
  | { ok: false; status: "not_found" }
  | { ok: false; status: "save_failed" };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asType<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function toBankAccountDto(row: BankAccountRow): BankAccountDto {
  return {
    id: asString(row.id),
    accountId: asString(row.account_id),
    label: asString(row.label),
    bankName: asString(row.bank_name),
    accountType: asType<BankAccountType>(
      row.account_type,
      ["savings", "checking"],
      "savings",
    ),
    accountNumber: asString(row.account_number),
    idType: asType<BankIdType>(row.id_type, ["cc", "nit"], "cc"),
    idNumber: asString(row.id_number),
    holderName: asString(row.holder_name),
    breBKey: asNullableString(row.bre_b_key),
    isDefault: row.is_default === true,
    createdByUserId: asNullableString(row.created_by_user_id),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

async function fetchOrderedAccounts(
  db: SupabaseClient,
  accountId: string,
): Promise<{ ok: true; rows: BankAccountRow[] } | { ok: false }> {
  const { data, error } = await db
    .from("account_bank_accounts")
    .select("*")
    .eq("account_id", accountId)
    .order("is_default", { ascending: false })
    .order("created_at", { ascending: true });
  if (error) return { ok: false };
  return { ok: true, rows: Array.isArray(data) ? (data as BankAccountRow[]) : [] };
}

export async function listBankAccounts(
  db: SupabaseClient,
  accountId: string,
): Promise<BankAccountListResult> {
  const result = await fetchOrderedAccounts(db, accountId);
  if (!result.ok) return { ok: false, status: "load_failed" };
  return { ok: true, accounts: result.rows.map(toBankAccountDto) };
}

async function getAccountRow(
  db: SupabaseClient,
  accountId: string,
  id: string,
): Promise<{ ok: true; row: BankAccountRow | null } | { ok: false }> {
  const { data, error } = await db
    .from("account_bank_accounts")
    .select("*")
    .eq("id", id)
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) return { ok: false };
  return { ok: true, row: (data as BankAccountRow | null) ?? null };
}

function pickField(
  patch: Record<string, unknown>,
  key: string,
  fallback: unknown,
): unknown {
  return Object.prototype.hasOwnProperty.call(patch, key) ? patch[key] : fallback;
}

export async function createBankAccount(args: {
  db: SupabaseClient;
  accountId: string;
  userId: string;
  input: Record<string, unknown>;
}): Promise<BankAccountWriteResult> {
  const { db, accountId, userId, input } = args;
  const validation = validateBankAccountInput(input);
  if (!validation.ok) {
    return { ok: false, status: "invalid", code: validation.code };
  }
  const value = validation.value;

  const existing = await fetchOrderedAccounts(db, accountId);
  if (!existing.ok) return { ok: false, status: "save_failed" };

  const isFirst = existing.rows.length === 0;
  const makeDefault = value.isDefault || isFirst;
  if (makeDefault) {
    const cleared = await db
      .from("account_bank_accounts")
      .update({ is_default: false })
      .eq("account_id", accountId)
      .eq("is_default", true);
    if ((cleared as { error?: unknown } | null)?.error) {
      return { ok: false, status: "save_failed" };
    }
  }

  const now = new Date().toISOString();
  const { data, error } = await db
    .from("account_bank_accounts")
    .insert({
      id: crypto.randomUUID(),
      account_id: accountId,
      label: value.label,
      bank_name: value.bankName,
      account_type: value.accountType,
      account_number: value.accountNumber,
      id_type: value.idType,
      id_number: value.idNumber,
      holder_name: value.holderName,
      bre_b_key: value.breBKey,
      is_default: makeDefault,
      created_by_user_id: userId,
      created_at: now,
      updated_at: now,
    })
    .select("*")
    .maybeSingle();
  if (error || !data) return { ok: false, status: "save_failed" };
  return { ok: true, account: toBankAccountDto(data as BankAccountRow) };
}

export async function updateBankAccount(args: {
  db: SupabaseClient;
  accountId: string;
  id: string;
  input: Record<string, unknown>;
}): Promise<BankAccountWriteResult> {
  const { db, accountId, id, input } = args;
  const current = await getAccountRow(db, accountId, id);
  if (!current.ok) return { ok: false, status: "load_failed" };
  const existing = current.row;
  if (!existing) return { ok: false, status: "not_found" };

  const existingDto = toBankAccountDto(existing);
  const merged = {
    label: pickField(input, "label", existingDto.label),
    bankName: pickField(input, "bankName", existingDto.bankName),
    accountType: pickField(input, "accountType", existingDto.accountType),
    accountNumber: pickField(input, "accountNumber", existingDto.accountNumber),
    idType: pickField(input, "idType", existingDto.idType),
    idNumber: pickField(input, "idNumber", existingDto.idNumber),
    holderName: pickField(input, "holderName", existingDto.holderName),
    breBKey: pickField(input, "breBKey", existingDto.breBKey),
    isDefault: pickField(input, "isDefault", existingDto.isDefault),
  };
  const validation = validateBankAccountInput(merged);
  if (!validation.ok) {
    return { ok: false, status: "invalid", code: validation.code };
  }
  const value = validation.value;

  const siblings = await fetchOrderedAccounts(db, accountId);
  if (!siblings.ok) return { ok: false, status: "save_failed" };
  const others = siblings.rows
    .map((row) => ({ id: asString(row.id), dto: toBankAccountDto(row) }))
    .filter((entry) => entry.id !== id);

  let nextIsDefault = value.isDefault;
  let promoteId: string | null = null;
  if (!nextIsDefault && existingDto.isDefault) {
    if (others.length > 0) {
      promoteId = others[0].id;
    } else {
      nextIsDefault = true;
    }
  }

  if (nextIsDefault) {
    const cleared = await db
      .from("account_bank_accounts")
      .update({ is_default: false })
      .eq("account_id", accountId)
      .eq("is_default", true);
    if ((cleared as { error?: unknown } | null)?.error) {
      return { ok: false, status: "save_failed" };
    }
  }

  const now = new Date().toISOString();
  const { data, error } = await db
    .from("account_bank_accounts")
    .update({
      label: value.label,
      bank_name: value.bankName,
      account_type: value.accountType,
      account_number: value.accountNumber,
      id_type: value.idType,
      id_number: value.idNumber,
      holder_name: value.holderName,
      bre_b_key: value.breBKey,
      is_default: nextIsDefault,
      updated_at: now,
    })
    .eq("id", id)
    .eq("account_id", accountId)
    .select("*")
    .maybeSingle();
  if (error || !data) return { ok: false, status: "save_failed" };

  if (promoteId) {
    const promoted = await db
      .from("account_bank_accounts")
      .update({ is_default: true, updated_at: now })
      .eq("id", promoteId)
      .eq("account_id", accountId);
    if ((promoted as { error?: unknown } | null)?.error) {
      return { ok: false, status: "save_failed" };
    }
  }

  return { ok: true, account: toBankAccountDto(data as BankAccountRow) };
}

export async function deleteBankAccount(args: {
  db: SupabaseClient;
  accountId: string;
  id: string;
}): Promise<BankAccountDeleteResult> {
  const { db, accountId, id } = args;
  const current = await getAccountRow(db, accountId, id);
  if (!current.ok) return { ok: false, status: "save_failed" };
  const existing = current.row;
  if (!existing) return { ok: false, status: "not_found" };
  const wasDefault = existing.is_default === true;

  const { error } = await db
    .from("account_bank_accounts")
    .delete()
    .eq("id", id)
    .eq("account_id", accountId);
  if (error) return { ok: false, status: "save_failed" };

  if (!wasDefault) {
    return { ok: true, deletedId: id, defaultAccountId: null };
  }

  const remaining = await fetchOrderedAccounts(db, accountId);
  if (!remaining.ok) {
    return { ok: true, deletedId: id, defaultAccountId: null };
  }
  const sorted = remaining.rows
    .map((row) => ({ id: asString(row.id), createdAt: asString(row.created_at) }))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const next = sorted[0];
  if (!next) {
    return { ok: true, deletedId: id, defaultAccountId: null };
  }
  const promoted = await db
    .from("account_bank_accounts")
    .update({ is_default: true, updated_at: new Date().toISOString() })
    .eq("id", next.id)
    .eq("account_id", accountId);
  if ((promoted as { error?: unknown } | null)?.error) {
    return { ok: false, status: "save_failed" };
  }
  return { ok: true, deletedId: id, defaultAccountId: next.id };
}

/**
 * Pick the bank account for a new manual request:
 * explicit id (must belong to account) → default → oldest → null.
 */
export async function resolveBankAccountForRequest(
  db: SupabaseClient,
  accountId: string,
  bankAccountId?: string | null,
): Promise<
  | { ok: true; account: BankAccountDto | null; explicitMissing?: boolean }
  | { ok: false; status: "load_failed" }
> {
  if (bankAccountId) {
    const explicit = await getAccountRow(db, accountId, bankAccountId);
    if (!explicit.ok) return { ok: false, status: "load_failed" };
    if (!explicit.row) {
      return { ok: true, account: null, explicitMissing: true };
    }
    return { ok: true, account: toBankAccountDto(explicit.row) };
  }
  const list = await fetchOrderedAccounts(db, accountId);
  if (!list.ok) return { ok: false, status: "load_failed" };
  const accounts = list.rows.map(toBankAccountDto);
  const chosen =
    accounts.find((account) => account.isDefault) ?? accounts[0] ?? null;
  return { ok: true, account: chosen };
}
