import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SupabaseClient } from "@supabase/supabase-js";

import { createFakeDb } from "@/lib/flows/fake-db.test-helper";
import type { CanonicalReceipt } from "@/lib/parser/types";

import {
  buildReceiptMatch,
  buildReceiptMatchFromCents,
  receiptAmountCents,
  syncReceiptReviewState,
} from "./receipts";

function receipt(overrides: Partial<CanonicalReceipt> = {}): CanonicalReceipt {
  return {
    amount: "50000.00",
    currency: "COP",
    paid_at: "2026-12-15T10:00:00-05:00",
    reference: "REF-1",
    sender_name: "Ana",
    recipient_name: "Comercio",
    recipient_account_last4: "7890",
    bank_name: "Bancolombia",
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("payments/receipts — money + match helpers", () => {
  it("converts decimal strings to integer cents without floats", () => {
    expect(receiptAmountCents(receipt())).toBe(5_000_000);
    expect(receiptAmountCents(receipt({ amount: "1234.56" }))).toBe(123_456);
    expect(receiptAmountCents(receipt({ amount: null }))).toBeNull();
  });

  it("matches expected vs extracted amounts and computes delta", () => {
    expect(buildReceiptMatch(receipt(), 5_000_000)).toEqual({
      amount_matches: true,
      expected_amount_cents: 5_000_000,
      extracted_amount_cents: 5_000_000,
      delta_cents: 0,
    });
    expect(buildReceiptMatch(receipt({ amount: "45000.00" }), 5_000_000)).toEqual({
      amount_matches: false,
      expected_amount_cents: 5_000_000,
      extracted_amount_cents: 4_500_000,
      delta_cents: -500_000,
    });
    expect(buildReceiptMatch(receipt({ amount: null }), 5_000_000)).toEqual({
      amount_matches: false,
      expected_amount_cents: 5_000_000,
      extracted_amount_cents: null,
      delta_cents: null,
    });
    expect(buildReceiptMatchFromCents(5_000_000, 5_000_000).amount_matches).toBe(
      true,
    );
  });
});

describe("payments/receipts — syncReceiptReviewState", () => {
  it("updates the linked receipt with status/extracted/match", async () => {
    const db = createFakeDb({
      manual_payment_receipts: [
        {
          id: "r-1",
          account_id: "acc-1",
          parser_document_id: "doc-1",
          status: "processing",
        },
        {
          id: "r-other",
          account_id: "acc-2",
          parser_document_id: "doc-1",
          status: "processing",
        },
      ],
    }) as unknown as SupabaseClient;
    const match = buildReceiptMatch(receipt(), 5_000_000);
    const res = await syncReceiptReviewState({
      db,
      accountId: "acc-1",
      parserDocumentId: "doc-1",
      status: "needs_review",
      extracted: receipt(),
      match,
      now: new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(res).toEqual({ ok: true });
    const own = db.from("manual_payment_receipts");
    expect(own).toBeTruthy();
    // Inspect through a fresh select on the fake table.
    const rows = await (
      db.from("manual_payment_receipts") as unknown as {
        select: () => Promise<{ data: Array<Record<string, unknown>> }>;
      }
    ).select();
    const r1 = rows.data.find((row) => row.id === "r-1")!;
    expect(r1).toMatchObject({
      status: "needs_review",
      updated_at: "2026-12-15T12:00:00.000Z",
      extracted: receipt(),
      match,
    });
    const foreign = rows.data.find((row) => row.id === "r-other")!;
    expect(foreign.status).toBe("processing");
  });

  it("returns ok:false on db error without throwing", async () => {
    const db = createFakeDb(
      { manual_payment_receipts: [] },
      new Set(["manual_payment_receipts"]),
    ) as unknown as SupabaseClient;
    const res = await syncReceiptReviewState({
      db,
      accountId: "acc-1",
      parserDocumentId: "doc-1",
      status: "failed",
    });
    expect(res).toEqual({ ok: false, code: "sync_failed" });
    expect(console.error).toHaveBeenCalled();
  });
});
