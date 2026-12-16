// ============================================================
// dian/queue.ts — alias entry point for the DIAN outbox helpers.
//
// The canonical implementation lives in ./outbox.ts; this file keeps
// the slice naming (`queue.ts`) without duplicating logic.
// ============================================================

export {
  assertSafeOutboxPayload,
  claimNextOutboxJob,
  completeOutboxJob,
  computeOutboxBackoffMs,
  deferOutboxJob,
  enqueueOrResetOutboxJob,
  enqueueOutboxJob,
  failOutboxJob,
  getOutboxJobByDedupe,
  reapExpiredOutbox,
  resetOutboxJobForRetry,
  type EnqueueOutboxJobInput,
  type OutboxFailureInfo,
  type OutboxPatch,
} from "./outbox";
