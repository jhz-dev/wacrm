// ============================================================
// GET/POST /api/dian/cron — DIAN outbox drain + reconciliation.
//
// Protected by x-cron-secret compared timing-safe against
// DIAN_CRON_SECRET (fallback AUTOMATION_CRON_SECRET). 503 when no
// secret is configured, 401 on mismatch. Runs reap → bounded drain →
// reconcile and returns only safe counters (ids/codes only).
// ============================================================

import { randomUUID, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  dianBatchSize,
  dianLeaseSeconds,
  dianMaxAttempts,
} from "@/lib/dian/limits";
import { reapExpiredOutbox } from "@/lib/dian/outbox";
import { reconcileDianOutbox } from "@/lib/dian/reconcile";
import { drainDianOutbox } from "@/lib/dian/worker";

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
  const dedicated = env.DIAN_CRON_SECRET?.trim();
  if (dedicated) return dedicated;
  const fallback = env.AUTOMATION_CRON_SECRET?.trim();
  return fallback || null;
}

async function runCron(request: Request) {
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
    const env = process.env;
    const maxAttempts = dianMaxAttempts(env);
    const leaseSeconds = dianLeaseSeconds(env);
    const batchSize = dianBatchSize(env);
    const reaped = await reapExpiredOutbox(db, maxAttempts);
    const drained = await drainDianOutbox({
      db,
      workerId: `cron-${randomUUID()}`,
      batchSize,
      maxAttempts,
      leaseSeconds,
      env,
    });
    const reconciled = await reconcileDianOutbox(db, {
      now: () => new Date(),
    });
    return NextResponse.json({
      processed: drained.processed,
      jobs_ok: drained.jobs_ok,
      jobs_retried: drained.jobs_retried,
      jobs_failed: drained.jobs_failed,
      reaped,
      reconciled: drained.reconciled + reconciled.reconciled,
      events_processed: reconciled.events_processed,
    });
  } catch (err) {
    console.error(
      "[dian cron] run failed:",
      JSON.stringify({
        code:
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code)
            : err instanceof Error
              ? err.name
              : "unknown",
      }),
    );
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return runCron(request);
}

export async function POST(request: Request) {
  return runCron(request);
}
