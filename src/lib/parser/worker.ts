// ============================================================
// parser/worker.ts — bounded queue drain loop with per-document
// isolation. Claims through the Postgres RPC, processes one document
// at a time and logs only safe ids/codes/status (never content/PII).
// ============================================================

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  parserBatchSize,
  parserLeaseSeconds,
  parserMaxAttempts,
} from "./limits";
import { processParserDocument, type ProcessDeps } from "./process";
import {
  claimNextDocument,
  classifyParserFailure,
  markFailure,
} from "./queue";

export interface DrainParserQueueOptions {
  db: SupabaseClient;
  workerId?: string;
  batchSize?: number;
  maxAttempts?: number;
  leaseSeconds?: number;
  now?: () => Date;
  processDocument?: typeof processParserDocument;
  processDeps?: ProcessDeps;
  env?: NodeJS.ProcessEnv;
}

export interface DrainParserQueueResult {
  processed: number;
  parsed: number;
  needs_review: number;
  failed: number;
  requeued: number;
}

function logSafe(
  level: "warn" | "error",
  payload: Record<string, string | undefined>,
): void {
  const message = JSON.stringify(payload);
  if (level === "warn") console.warn("[parser worker]", message);
  else console.error("[parser worker]", message);
}

export async function drainParserQueue(
  options: DrainParserQueueOptions,
): Promise<DrainParserQueueResult> {
  const env = options.env ?? process.env;
  const db = options.db;
  const workerId = options.workerId ?? `worker-${randomUUID()}`;
  const batchSize = options.batchSize ?? parserBatchSize(env);
  const maxAttempts = options.maxAttempts ?? parserMaxAttempts(env);
  const leaseSeconds = options.leaseSeconds ?? parserLeaseSeconds(env);
  const now = options.now ?? (() => new Date());
  const processDoc = options.processDocument ?? processParserDocument;

  const result: DrainParserQueueResult = {
    processed: 0,
    parsed: 0,
    needs_review: 0,
    failed: 0,
    requeued: 0,
  };

  for (let i = 0; i < batchSize; i += 1) {
    let doc;
    try {
      doc = await claimNextDocument(db, workerId, leaseSeconds);
    } catch {
      logSafe("warn", { code: "claim_failed", status: "idle" });
      break;
    }
    if (!doc) break;
    result.processed += 1;

    try {
      const outcome = await processDoc(db, doc, {
        ...options.processDeps,
        maxAttempts,
        now,
        env,
      });
      switch (outcome.status) {
        case "parsed":
          result.parsed += 1;
          break;
        case "needs_review":
          result.needs_review += 1;
          break;
        case "requeued":
          result.requeued += 1;
          break;
        case "failed":
          result.failed += 1;
          break;
      }
    } catch (err) {
      const failure = classifyParserFailure(err);
      try {
        const nextStatus = await markFailure(db, doc, failure, {
          maxAttempts,
          now: now(),
        });
        if (nextStatus === "queued") result.requeued += 1;
        else result.failed += 1;
      } catch {
        result.failed += 1;
      }
      logSafe("warn", {
        documentId: doc.id,
        accountId: doc.account_id,
        code: failure.code,
        status: "failed",
      });
    }
  }

  return result;
}
