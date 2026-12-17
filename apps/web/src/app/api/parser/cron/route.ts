// ============================================================
// GET /api/parser/cron — parser queue drain.
//
// Protected by the shared `x-cron-secret` header compared timing-safe
// against PARSER_CRON_SECRET (falling back to AUTOMATION_CRON_SECRET).
// No user session. Each run reaps expired leases and drains one
// bounded batch through drainParserQueue. Counters are safe to log
// (no PII, document content or CUFE).
// ============================================================

import { randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  parserBatchSize,
  parserLeaseSeconds,
  parserMaxAttempts,
} from "@/lib/parser/limits";
import { reapExpiredLeases } from "@/lib/parser/queue";
import { drainParserQueue } from "@/lib/parser/worker";

export const maxDuration = 120;

function safeSecretEquals(supplied: string, expected: string): boolean {
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(suppliedBuf, expectedBuf);
}

function configuredCronSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dedicated = env.PARSER_CRON_SECRET?.trim();
  if (dedicated) return dedicated;
  const fallback = env.AUTOMATION_CRON_SECRET?.trim();
  return fallback || null;
}

export async function GET(request: Request) {
  const expected = configuredCronSecret();
  if (!expected) {
    return NextResponse.json({ error: "cron not configured" }, { status: 503 });
  }
  const supplied = request.headers.get("x-cron-secret") ?? "";
  if (!safeSecretEquals(supplied, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const db = supabaseAdmin();
    const maxAttempts = parserMaxAttempts();
    const leaseSeconds = parserLeaseSeconds();
    const batchSize = parserBatchSize();
    const reaped = await reapExpiredLeases(db, maxAttempts);
    const drained = await drainParserQueue({
      db,
      workerId: `cron-${randomUUID()}`,
      batchSize,
      maxAttempts,
      leaseSeconds,
    });
    return NextResponse.json({
      processed: drained.processed,
      parsed: drained.parsed,
      needs_review: drained.needs_review,
      failed: drained.failed,
      requeued: drained.requeued,
      reaped,
    });
  } catch (err) {
    console.error(
      "[parser cron] run failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
