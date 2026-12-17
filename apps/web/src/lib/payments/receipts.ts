// ============================================================
// payments/receipts — pure receipt matching helpers + parser-sync.
//
// Amounts are parsed from decimal strings to integer COP cents via
// parser/money (BigInt-backed, never JS float arithmetic). The sync
// helper updates the linked manual_payment_receipts row from the
// parser worker and logs only ids/codes (never receipt contents/PII).
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { parseDecimalToMinorUnits } from "@/lib/parser/money";
import type { CanonicalReceipt } from "@/lib/parser/types";

export interface ReceiptMatch {
  amount_matches: boolean;
  expected_amount_cents: number;
  extracted_amount_cents: number | null;
  /** extracted_amount_cents - expected_amount_cents (null if no amount). */
  delta_cents: number | null;
}

export function receiptAmountCents(receipt: CanonicalReceipt): number | null {
  if (receipt.amount === null || receipt.amount === undefined) return null;
  return parseDecimalToMinorUnits(receipt.amount, 2);
}

export function buildReceiptMatch(
  receipt: CanonicalReceipt,
  expectedAmountCents: number,
): ReceiptMatch {
  const extracted = receiptAmountCents(receipt);
  return buildReceiptMatchFromCents(extracted, expectedAmountCents);
}

export function buildReceiptMatchFromCents(
  extractedAmountCents: number | null,
  expectedAmountCents: number,
): ReceiptMatch {
  return {
    amount_matches:
      extractedAmountCents !== null &&
      extractedAmountCents === expectedAmountCents,
    expected_amount_cents: expectedAmountCents,
    extracted_amount_cents: extractedAmountCents,
    delta_cents:
      extractedAmountCents === null
        ? null
        : extractedAmountCents - expectedAmountCents,
  };
}

function logSafe(payload: Record<string, string | undefined>): void {
  console.error("[payments receipts]", JSON.stringify(payload));
}

export interface SyncReceiptReviewStateArgs {
  db: SupabaseClient;
  accountId: string;
  parserDocumentId: string;
  status: "needs_review" | "failed";
  extracted?: CanonicalReceipt | null;
  match?: ReceiptMatch | null;
  now?: Date;
}

/**
 * Mirrors the parser outcome onto the linked manual_payment_receipts
 * row (always human review; never auto-confirm). Receipts stay
 * reviewable/confirmable manually even when extraction failed.
 */
export async function syncReceiptReviewState(
  args: SyncReceiptReviewStateArgs,
): Promise<{ ok: boolean; code?: string }> {
  const {
    db,
    accountId,
    parserDocumentId,
    status,
    extracted,
    match,
  } = args;
  const nowIso = (args.now ?? new Date()).toISOString();
  const patch: Record<string, unknown> = {
    status,
    updated_at: nowIso,
  };
  if (extracted !== undefined) patch.extracted = extracted;
  if (match !== undefined) patch.match = match;

  try {
    const { error } = await db
      .from("manual_payment_receipts")
      .update(patch)
      .eq("account_id", accountId)
      .eq("parser_document_id", parserDocumentId);
    if (error) {
      logSafe({
        accountId,
        documentId: parserDocumentId,
        code: "sync_failed",
      });
      return { ok: false, code: "sync_failed" };
    }
    return { ok: true };
  } catch {
    logSafe({
      accountId,
      documentId: parserDocumentId,
      code: "sync_error",
    });
    return { ok: false, code: "sync_failed" };
  }
}
