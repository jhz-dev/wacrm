// ============================================================
// dian/outbox.ts — outbox queue wrappers + failure classification.
//
// Claim/reap go through SECURITY DEFINER RPCs (service_role only).
// Failure handling stores only safe codes/messages and applies bounded
// exponential backoff. Payloads are validated to never carry secrets.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  BACKOFF_MS,
  dianLeaseSeconds,
  dianMaxAttempts,
} from "./limits";
import {
  DIAN_OUTBOX_JOB_TYPES,
  DianError,
  type DianOutboxJobType,
  type DianOutboxRow,
} from "./types";

const JOB_TYPE_SET: ReadonlySet<string> = new Set(DIAN_OUTBOX_JOB_TYPES);
const SENSITIVE_PAYLOAD_KEY_RE =
  /(token|secret|password|passwd|pin|certificate|cert|authorization|api[_-]?key|p12)/i;

export interface EnqueueOutboxJobInput {
  accountId: string;
  invoiceId?: string | null;
  jobType: DianOutboxJobType;
  dedupeKey?: string | null;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  nextAttemptAt?: string | null;
}

export interface OutboxFailureInfo {
  code: string;
  transient: boolean;
  message?: string;
}

export interface OutboxPatch {
  [key: string]: unknown;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function assertSafePayloadValue(value: unknown, depth: number): void {
  if (depth > 6) {
    throw new DianError("unsafe_job_payload", "Outbox payload is too deep");
  }
  if (value === null || value === undefined) return;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertSafePayloadValue(entry, depth + 1);
    return;
  }
  if (typeof value === "object") {
    if (value instanceof Date) return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_PAYLOAD_KEY_RE.test(key)) {
        throw new DianError(
          "unsafe_job_payload",
          "Outbox payload must not contain secrets",
        );
      }
      assertSafePayloadValue(entry, depth + 1);
    }
    return;
  }
  throw new DianError("unsafe_job_payload", "Outbox payload must be JSON-safe");
}

export function assertSafeOutboxPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  assertSafePayloadValue(payload, 0);
  return payload;
}

export function computeOutboxBackoffMs(
  attempts: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  void env;
  const attempt = Number.isFinite(attempts) ? Math.max(1, Math.floor(attempts)) : 1;
  const index = Math.min(attempt - 1, BACKOFF_MS.length - 1);
  return BACKOFF_MS[index];
}

export async function enqueueOutboxJob(
  db: SupabaseClient,
  input: EnqueueOutboxJobInput,
): Promise<DianOutboxRow> {
  if (!input.accountId) {
    throw new DianError("invalid_account", "Account is required");
  }
  if (!JOB_TYPE_SET.has(input.jobType)) {
    throw new DianError("invalid_job_type", "Unsupported outbox job type");
  }
  const maxAttempts = input.maxAttempts ?? dianMaxAttempts();
  if (
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 10
  ) {
    throw new DianError("invalid_max_attempts", "maxAttempts must be 1..10");
  }
  const payload = assertSafeOutboxPayload(input.payload ?? {});
  const dedupeKey = input.dedupeKey?.trim() || null;
  if (dedupeKey && dedupeKey.length > 160) {
    throw new DianError("invalid_dedupe_key", "Dedupe key is too long");
  }
  const nowIso = new Date().toISOString();
  const row = {
    account_id: input.accountId,
    invoice_id: input.invoiceId ?? null,
    job_type: input.jobType,
    dedupe_key: dedupeKey,
    payload,
    status: "pending",
    attempts: 0,
    max_attempts: maxAttempts,
    next_attempt_at: input.nextAttemptAt ?? nowIso,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const { data, error } = await db
    .from("dian_outbox")
    .insert(row)
    .select("*")
    .single();
  if (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (code === "23505" && dedupeKey) {
      const existing = await db
        .from("dian_outbox")
        .select("*")
        .eq("account_id", input.accountId)
        .eq("dedupe_key", dedupeKey)
        .maybeSingle();
      if (existing.error) {
        throw new DianError("outbox_enqueue_failed", "Could not enqueue job", {
          transient: true,
        });
      }
      if (existing.data) return existing.data as DianOutboxRow;
    }
    throw new DianError("outbox_enqueue_failed", "Could not enqueue job", {
      transient: true,
    });
  }
  return data as DianOutboxRow;
}

export async function claimNextOutboxJob(
  db: SupabaseClient,
  workerId: string,
  leaseSeconds: number = dianLeaseSeconds(),
): Promise<DianOutboxRow | null> {
  const { data, error } = await db.rpc("dian_claim_outbox_job", {
    p_worker: workerId,
    p_lease_seconds: leaseSeconds,
  });
  if (error) {
    throw new DianError("outbox_claim_failed", "Queue claim failed", {
      transient: true,
    });
  }
  if (Array.isArray(data)) {
    return (data[0] as DianOutboxRow | undefined) ?? null;
  }
  return data ? (data as DianOutboxRow) : null;
}

export async function reapExpiredOutbox(
  db: SupabaseClient,
  maxAttempts: number = dianMaxAttempts(),
): Promise<number> {
  const { data, error } = await db.rpc("dian_reap_expired_outbox", {
    p_max_attempts: maxAttempts,
  });
  if (error) {
    throw new DianError("outbox_reap_failed", "Queue reap failed", {
      transient: true,
    });
  }
  if (Array.isArray(data)) return Number(data[0]) || 0;
  return Number(data) || 0;
}

async function patchOutboxJob(
  db: SupabaseClient,
  job: Pick<DianOutboxRow, "id" | "account_id">,
  patch: OutboxPatch,
): Promise<void> {
  const { error } = await db
    .from("dian_outbox")
    .update(patch)
    .eq("id", job.id)
    .eq("account_id", job.account_id);
  if (error) {
    throw new DianError("outbox_write_failed", "Could not update job", {
      transient: true,
    });
  }
}

export async function completeOutboxJob(
  db: SupabaseClient,
  job: Pick<DianOutboxRow, "id" | "account_id">,
  options: { now?: Date } = {},
): Promise<void> {
  const nowIso = (options.now ?? new Date()).toISOString();
  await patchOutboxJob(db, job, {
    status: "done",
    completed_at: nowIso,
    locked_at: null,
    locked_by: null,
    lease_until: null,
    last_error_code: null,
    last_error_message: null,
    updated_at: nowIso,
  });
}

export async function failOutboxJob(
  db: SupabaseClient,
  job: Pick<
    DianOutboxRow,
    "id" | "account_id" | "attempts" | "max_attempts"
  >,
  failure: OutboxFailureInfo,
  options: { now?: Date; maxAttempts?: number } = {},
): Promise<"pending" | "failed"> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const maxAttempts = options.maxAttempts ?? job.max_attempts ?? dianMaxAttempts();
  const attempts = Number.isFinite(job.attempts) ? job.attempts : 0;
  const shouldRetry = failure.transient && attempts < maxAttempts;
  const code = truncate(failure.code || "job_failed", 80);
  const message = truncate(
    failure.message ? `${code}: ${failure.message}` : code,
    500,
  );

  const patch: OutboxPatch = shouldRetry
    ? {
        status: "pending",
        next_attempt_at: new Date(
          now.getTime() + computeOutboxBackoffMs(attempts),
        ).toISOString(),
        locked_at: null,
        locked_by: null,
        lease_until: null,
        last_error_code: code,
        last_error_message: message,
        completed_at: null,
        updated_at: nowIso,
      }
    : {
        status: "failed",
        locked_at: null,
        locked_by: null,
        lease_until: null,
        last_error_code: failure.transient ? "max_attempts" : code,
        last_error_message: message,
        completed_at: null,
        updated_at: nowIso,
      };

  await patchOutboxJob(db, job, patch);
  return shouldRetry ? "pending" : "failed";
}

export async function resetOutboxJobForRetry(
  db: SupabaseClient,
  job: Pick<DianOutboxRow, "id" | "account_id">,
  options: {
    now?: Date;
    dedupeKey?: string | null;
    payload?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const nowIso = (options.now ?? new Date()).toISOString();
  const patch: OutboxPatch = {
    status: "pending",
    attempts: 0,
    next_attempt_at: nowIso,
    locked_at: null,
    locked_by: null,
    lease_until: null,
    last_error_code: null,
    last_error_message: null,
    completed_at: null,
    updated_at: nowIso,
  };
  if (options.dedupeKey !== undefined) {
    patch.dedupe_key = options.dedupeKey?.trim() || null;
  }
  if (options.payload !== undefined) {
    patch.payload = assertSafeOutboxPayload(options.payload);
  }
  await patchOutboxJob(db, job, patch);
}

export async function getOutboxJobByDedupe(
  db: SupabaseClient,
  accountId: string,
  dedupeKey: string,
): Promise<DianOutboxRow | null> {
  if (!accountId || !dedupeKey) return null;
  const { data, error } = await db
    .from("dian_outbox")
    .select("*")
    .eq("account_id", accountId)
    .eq("dedupe_key", dedupeKey)
    .maybeSingle();
  if (error) {
    throw new DianError("outbox_read_failed", "Could not read outbox job", {
      transient: true,
    });
  }
  return (data as DianOutboxRow | null) ?? null;
}

/**
 * Requeue an existing dedupe-keyed job (resetting attempts/lease) or
 * create it when absent. Keeps the unique dedupe key honoured across
 * retries (e.g. `issue:<invoiceId>` created by the confirm RPC).
 */
export async function enqueueOrResetOutboxJob(
  db: SupabaseClient,
  input: EnqueueOutboxJobInput & { dedupeKey: string },
): Promise<DianOutboxRow> {
  if (!input.accountId) {
    throw new DianError("invalid_account", "Account is required");
  }
  if (!JOB_TYPE_SET.has(input.jobType)) {
    throw new DianError("invalid_job_type", "Unsupported outbox job type");
  }
  const dedupeKey = input.dedupeKey.trim();
  if (!dedupeKey || dedupeKey.length > 160) {
    throw new DianError("invalid_dedupe_key", "Invalid dedupe key");
  }
  const existing = await getOutboxJobByDedupe(db, input.accountId, dedupeKey);
  if (existing) {
    await resetOutboxJobForRetry(db, existing, {
      now: input.nextAttemptAt ? new Date(input.nextAttemptAt) : undefined,
      payload: input.payload ?? {},
    });
    const refreshed = await getOutboxJobByDedupe(
      db,
      input.accountId,
      dedupeKey,
    );
    return (
      refreshed ?? {
        ...existing,
        status: "pending",
        attempts: 0,
        next_attempt_at: input.nextAttemptAt ?? new Date().toISOString(),
        locked_at: null,
        locked_by: null,
        lease_until: null,
        last_error_code: null,
        last_error_message: null,
        completed_at: null,
        payload: input.payload ?? {},
      }
    );
  }
  return enqueueOutboxJob(db, { ...input, dedupeKey });
}

/** Release a claimed job back to pending without consuming an attempt. */
export async function deferOutboxJob(
  db: SupabaseClient,
  job: Pick<DianOutboxRow, "id" | "account_id" | "attempts">,
  options: { now?: Date; delayMs?: number } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  const delayMs = options.delayMs ?? 60_000;
  const attempts = Number.isFinite(job.attempts)
    ? Math.max(0, job.attempts - 1)
    : 0;
  await patchOutboxJob(db, job, {
    status: "pending",
    attempts,
    next_attempt_at: new Date(now.getTime() + delayMs).toISOString(),
    locked_at: null,
    locked_by: null,
    lease_until: null,
    updated_at: now.toISOString(),
  });
}
