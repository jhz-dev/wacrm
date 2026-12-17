import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import {
  createBankAccount,
  deleteBankAccount,
  listBankAccounts,
  resolveBankAccountForRequest,
  updateBankAccount,
} from "./bank-accounts";

const ACCOUNT_A = "acc-a";
const ACCOUNT_B = "acc-b";

const INPUT = {
  label: "Ahorros A",
  bankName: "Bancolombia",
  accountType: "savings",
  accountNumber: "1234567890",
  idType: "cc",
  idNumber: "1020304050",
  holderName: "Comercio A",
  breBKey: "bre-b-a",
  isDefault: false,
};

function seedAccount(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "bank-1",
    account_id: ACCOUNT_A,
    label: "Ahorros A",
    bank_name: "Bancolombia",
    account_type: "savings",
    account_number: "1234567890",
    id_type: "cc",
    id_number: "1020304050",
    holder_name: "Comercio A",
    bre_b_key: null,
    is_default: false,
    created_by_user_id: "user-1",
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setup(rows: Record<string, unknown>[] = []): {
  db: SupabaseClient;
  tables: FakeTables;
} {
  const tables: FakeTables = { account_bank_accounts: rows };
  return { db: createFakeDb(tables) as unknown as SupabaseClient, tables };
}

describe("bank-accounts CRUD + defaults", () => {
  it("creates the first account as default and validates input", async () => {
    const { db, tables } = setup();
    const created = await createBankAccount({
      db,
      accountId: ACCOUNT_A,
      userId: "user-1",
      input: INPUT,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.account).toMatchObject({
      accountId: ACCOUNT_A,
      label: "Ahorros A",
      isDefault: true,
      createdByUserId: "user-1",
    });
    expect(tables.account_bank_accounts).toHaveLength(1);
  });

  it("rejects invalid input with a stable code and writes nothing", async () => {
    const { db, tables } = setup();
    const result = await createBankAccount({
      db,
      accountId: ACCOUNT_A,
      userId: "user-1",
      input: { ...INPUT, accountNumber: "12ab" },
    });
    expect(result).toEqual({
      ok: false,
      status: "invalid",
      code: "invalid_account_number",
    });
    expect(tables.account_bank_accounts).toHaveLength(0);
  });

  it("creating a new default clears the previous default for the same account only", async () => {
    const { db, tables } = setup([
      seedAccount({ id: "bank-a1", account_id: ACCOUNT_A, is_default: true }),
      seedAccount({ id: "bank-b1", account_id: ACCOUNT_B, is_default: true }),
    ]);
    const result = await createBankAccount({
      db,
      accountId: ACCOUNT_A,
      userId: "user-1",
      input: { ...INPUT, label: "Nueva", isDefault: true },
    });
    expect(result.ok).toBe(true);
    const rows = tables.account_bank_accounts;
    expect(rows.find((r) => r.id === "bank-a1")?.is_default).toBe(false);
    expect(rows.find((r) => r.id === "bank-b1")?.is_default).toBe(true);
    expect(rows.filter((r) => r.account_id === ACCOUNT_A && r.is_default)).toHaveLength(1);
  });

  it("updating isDefault=true clears the other default", async () => {
    const { db, tables } = setup([
      seedAccount({ id: "bank-a1", is_default: true }),
      seedAccount({ id: "bank-a2", label: "Second", is_default: false }),
    ]);
    const result = await updateBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "bank-a2",
      input: { isDefault: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.isDefault).toBe(true);
    expect(tables.account_bank_accounts.find((r) => r.id === "bank-a1")?.is_default).toBe(false);
    expect(tables.account_bank_accounts.find((r) => r.id === "bank-a2")?.is_default).toBe(true);
  });

  it("unsetting default on the default account promotes the oldest remaining", async () => {
    const { db, tables } = setup([
      seedAccount({
        id: "bank-old",
        label: "Old",
        created_at: "2026-12-01T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-default",
        label: "Default",
        is_default: true,
        created_at: "2026-12-02T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-new",
        label: "New",
        created_at: "2026-12-03T00:00:00.000Z",
      }),
    ]);
    const result = await updateBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "bank-default",
      input: { isDefault: false },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.isDefault).toBe(false);
    expect(tables.account_bank_accounts.find((r) => r.id === "bank-old")?.is_default).toBe(true);
  });

  it("does not allow the only account to stop being default", async () => {
    const { db, tables } = setup([seedAccount({ id: "only", is_default: true })]);
    const result = await updateBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "only",
      input: { isDefault: false },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.account.isDefault).toBe(true);
    expect(tables.account_bank_accounts[0].is_default).toBe(true);
  });

  it("cross-tenant update/delete return not_found and leave rows untouched", async () => {
    const { db, tables } = setup([
      seedAccount({ id: "bank-a1", account_id: ACCOUNT_A, is_default: true }),
    ]);
    const update = await updateBankAccount({
      db,
      accountId: ACCOUNT_B,
      id: "bank-a1",
      input: { label: "Hijacked" },
    });
    expect(update).toEqual({ ok: false, status: "not_found" });
    const del = await deleteBankAccount({
      db,
      accountId: ACCOUNT_B,
      id: "bank-a1",
    });
    expect(del).toEqual({ ok: false, status: "not_found" });
    expect(tables.account_bank_accounts[0].label).toBe("Ahorros A");
  });

  it("deleting the default promotes the oldest remaining account; deleting last returns null", async () => {
    const { db, tables } = setup([
      seedAccount({
        id: "bank-default",
        is_default: true,
        created_at: "2026-12-01T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-old",
        created_at: "2026-12-02T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-new",
        created_at: "2026-12-03T00:00:00.000Z",
      }),
    ]);
    const first = await deleteBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "bank-default",
    });
    expect(first).toEqual({
      ok: true,
      deletedId: "bank-default",
      defaultAccountId: "bank-old",
    });
    expect(tables.account_bank_accounts.find((r) => r.id === "bank-old")?.is_default).toBe(true);

    // Delete remaining rows one by one until empty.
    await deleteBankAccount({ db, accountId: ACCOUNT_A, id: "bank-old" });
    const last = await deleteBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "bank-new",
    });
    expect(last).toEqual({
      ok: true,
      deletedId: "bank-new",
      defaultAccountId: null,
    });
  });

  it("deleting a non-default returns defaultAccountId null", async () => {
    const { db } = setup([
      seedAccount({ id: "bank-default", is_default: true }),
      seedAccount({ id: "bank-other", created_at: "2026-12-02T00:00:00.000Z" }),
    ]);
    const result = await deleteBankAccount({
      db,
      accountId: ACCOUNT_A,
      id: "bank-other",
    });
    expect(result).toEqual({
      ok: true,
      deletedId: "bank-other",
      defaultAccountId: null,
    });
  });

  it("lists only the account rows ordered default first then oldest", async () => {
    const { db } = setup([
      seedAccount({
        id: "bank-a-old",
        account_id: ACCOUNT_A,
        created_at: "2026-12-01T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-a-default",
        account_id: ACCOUNT_A,
        is_default: true,
        created_at: "2026-12-02T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-b",
        account_id: ACCOUNT_B,
        is_default: true,
      }),
    ]);
    const result = await listBankAccounts(db, ACCOUNT_A);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.accounts.map((a) => a.id)).toEqual([
      "bank-a-default",
      "bank-a-old",
    ]);
  });

  it("resolveBankAccountForRequest picks explicit, then default, then oldest", async () => {
    const { db } = setup([
      seedAccount({
        id: "bank-default",
        is_default: true,
        created_at: "2026-12-02T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-old",
        created_at: "2026-12-01T00:00:00.000Z",
      }),
    ]);
    const explicit = await resolveBankAccountForRequest(db, ACCOUNT_A, "bank-old");
    expect(explicit.ok && explicit.account?.id).toBe("bank-old");

    const missing = await resolveBankAccountForRequest(
      db,
      ACCOUNT_A,
      "bank-other-tenant",
    );
    expect(missing).toEqual({ ok: true, account: null, explicitMissing: true });

    const fallback = await resolveBankAccountForRequest(db, ACCOUNT_A, null);
    expect(fallback.ok && fallback.account?.id).toBe("bank-default");

    const noDefault = setup([
      seedAccount({
        id: "bank-old",
        created_at: "2026-12-01T00:00:00.000Z",
      }),
      seedAccount({
        id: "bank-new",
        created_at: "2026-12-02T00:00:00.000Z",
      }),
    ]);
    const oldest = await resolveBankAccountForRequest(noDefault.db, ACCOUNT_A, null);
    expect(oldest.ok && oldest.account?.id).toBe("bank-old");

    const none = setup();
    const empty = await resolveBankAccountForRequest(none.db, ACCOUNT_A, null);
    expect(empty).toEqual({ ok: true, account: null });
  });
});
