// ============================================================
// parser/queue.ts — queue RPC wrappers + failure classification.
//
// Claim/reap go through the Postgres SECURITY DEFINER RPCs. Failure
// handling stores only safe codes/messages (never document content,
// PII, CUFE or provider payloads) and applies bounded backoff.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { AiError } from "@/lib/ai/types";

import { BACKOFF_MS, parserLeaseSeconds, parserMaxAttempts } from "./limits";
import { ParserError, type ParserDocumentRow } from "./types";

export interface ParserFailureInfo {
  code: string;
  transient: boolean;
  message: string;
}

export interface ParserDocumentPatch {
  [key: string]: unknown;
}

const TRANSIENT_PARSER_CODES = new Set<string>([
  "llm_invalid_json",
  "storage_error",
  "processing_error",
]);

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

export function classifyParserFailure(error: unknown): ParserFailureInfo {
  if (error instanceof ParserError) {
    const transient =
      error.transient || TRANSIENT_PARSER_CODES.has(error.code);
    return {
      code: error.code,
      transient,
      message: truncate(`${error.code}: ${error.message}`, 500),
    };
  }
  if (error instanceof AiError) {
    const upstream = error.upstreamStatus ?? error.status;
    const transient =
      error.code === "timeout" ||
      error.code === "network_error" ||
      error.code === "rate_limited" ||
      error.code === "providers_unavailable" ||
      upstream === 402 ||
      upstream === 429 ||
      upstream >= 500;
    if (transient) {
      return {
        code: error.code || "ai_error",
        transient: true,
        message: truncate(`ai provider transient error (${error.code})`, 500),
      };
    }
    return {
      code: "ai_unavailable",
      transient: false,
      message: "AI provider is not available",
    };
  }
  return {
    code: "processing_error",
    transient: true,
    message: "Unexpected processing error",
  };
}

export async function updateParserDocument(
  db: SupabaseClient,
  doc: Pick<ParserDocumentRow, "id" | "account_id">,
  patch: ParserDocumentPatch,
): Promise<{ error: unknown }> {
  const result = await db
    .from("parser_documents")
    .update(patch)
    .eq("id", doc.id)
    .eq("account_id", doc.account_id);
  return { error: (result as { error?: unknown } | null)?.error ?? null };
}

export async function claimNextDocument(
  db: SupabaseClient,
  workerId: string,
  leaseSeconds: number = parserLeaseSeconds(),
): Promise<ParserDocumentRow | null> {
  const { data, error } = await db.rpc("parser_claim_document", {
    p_worker: workerId,
    p_lease_seconds: leaseSeconds,
  });
  if (error) {
    throw new ParserError("storage_error", "Queue claim failed", {
      transient: true,
    });
  }
  if (Array.isArray(data)) {
    return (data[0] as ParserDocumentRow | undefined) ?? null;
  }
  return data ? (data as ParserDocumentRow) : null;
}

export async function reapExpiredLeases(
  db: SupabaseClient,
  maxAttempts: number = parserMaxAttempts(),
): Promise<number> {
  const { data, error } = await db.rpc("parser_reap_expired_leases", {
    p_max_attempts: maxAttempts,
  });
  if (error) {
    throw new ParserError("storage_error", "Queue reap failed", {
      transient: true,
    });
  }
  if (Array.isArray(data)) return Number(data[0]) || 0;
  return Number(data) || 0;
}

export async function markFailure(
  db: SupabaseClient,
  doc: ParserDocumentRow,
  failure: ParserFailureInfo,
  options: { maxAttempts?: number; now?: Date } = {},
): Promise<"queued" | "failed"> {
  const maxAttempts = options.maxAttempts ?? parserMaxAttempts();
  const now = options.now ?? new Date();
  const attempts = Number.isFinite(doc.attempts) ? doc.attempts : 0;
  const shouldRetry = failure.transient && attempts < maxAttempts;
  const updatedAt = now.toISOString();

  let patch: ParserDocumentPatch;
  if (shouldRetry) {
    const backoffIndex = Math.min(
      Math.max(attempts - 1, 0),
      BACKOFF_MS.length - 1,
    );
    const nextAttempt = new Date(
      now.getTime() + BACKOFF_MS[backoffIndex],
    ).toISOString();
    patch = {
      status: "queued",
      next_attempt_at: nextAttempt,
      error_code: truncate(failure.code, 80),
      error_message: truncate(failure.message, 500),
      locked_at: null,
      locked_by: null,
      lease_until: null,
      updated_at: updatedAt,
    };
  } else {
    const finalCode = failure.transient ? "extraction_failed" : failure.code;
    patch = {
      status: "failed",
      error_code: truncate(finalCode, 80),
      error_message: truncate(failure.message, 500),
      locked_at: null,
      locked_by: null,
      lease_until: null,
      updated_at: updatedAt,
    };
  }

  const { error } = await updateParserDocument(db, doc, patch);
  if (error) {
    throw new ParserError("storage_error", "Could not persist failure", {
      transient: true,
    });
  }
  return shouldRetry ? "queued" : "failed";
}
