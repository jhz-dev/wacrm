// ============================================================
// GET /api/scheduling/cron — scheduling background drain.
//
// Protected by the shared `x-cron-secret` header compared timing-safe
// against SCHEDULING_CRON_SECRET (falling back to AUTOMATION_CRON_SECRET
// for deployments that already run one pinger). No user session.
//
// Each run:
//   1. expires stale held/pending_payment appointments and cancels
//      their pending reminders,
//   2. drains due appointment reminders in bounded batches (claim →
//      send/freeform-or-template → sent/skipped/failed/retry),
//   3. S5 Google Calendar sync when SCHEDULING_GOOGLE_SYNC_ENABLED=true:
//      outbox push (booked/rescheduled/cancelled), incremental busy pull
//      for due integrations, watch channel renewal.
//
// Counters returned are safe to log (ids/codes only, never PII/tokens).
// S6 hooks (deposits) report zero until that slice lands.
// ============================================================

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  expireStaleHoldsForCron,
  processDueReminders,
} from "@/lib/scheduling/reminders";
import { processCalendarSyncCron } from "@/lib/scheduling/calendar/sync";

export const maxDuration = 60;

function safeSecretEquals(supplied: string, expected: string): boolean {
  const suppliedBuf = Buffer.from(supplied);
  const expectedBuf = Buffer.from(expected);
  if (suppliedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(suppliedBuf, expectedBuf);
}

function configuredCronSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const dedicated = env.SCHEDULING_CRON_SECRET?.trim();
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
    const now = new Date();
    const expired_holds = await expireStaleHoldsForCron(db, { now });
    const reminders = await processDueReminders(db, { now, batchSize: 50 });
    const calendar = await processCalendarSyncCron(db, { now });
    return NextResponse.json({
      expired_holds,
      reminders_sent: reminders.sent,
      reminders_skipped: reminders.skipped,
      reminders_failed: reminders.failed,
      reminders_retried: reminders.retried,
      reminders_requeued: reminders.requeued,
      calendar_synced: calendar.synced,
      calendar_failed: calendar.failed,
      watch_renewed: calendar.watch_renewed,
      // Forward-compatible counter for S6 (deposits).
      deposits_expired: 0,
    });
  } catch (err) {
    console.error(
      "[scheduling cron] run failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return NextResponse.json({ error: "internal error" }, { status: 500 });
  }
}
