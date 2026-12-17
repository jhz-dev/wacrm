import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import { schedulingGoogleSyncEnabled } from "@/lib/scheduling/gate";
import { watchTokenMatches } from "@/lib/scheduling/calendar/watch";

export const dynamic = "force-dynamic";

const t = getT("Api.scheduling");

function webhookError(status: number, code: string): NextResponse {
  return NextResponse.json(
    { error: t("calendar.webhookInvalid"), code },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function safeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function POST(request: Request) {
  // Webhook requests have no session/account context until the channel
  // lookup below, so the flag is evaluated globally here (user/account
  // targeting is not available on this unauthenticated endpoint).
  if (!(await schedulingGoogleSyncEnabled())) {
    return webhookError(503, "google_sync_disabled");
  }

  const channelId = request.headers.get("x-goog-channel-id")?.trim() ?? "";
  const channelToken = request.headers.get("x-goog-channel-token") ?? "";
  const resourceId = request.headers.get("x-goog-resource-id")?.trim() ?? "";
  const resourceState =
    request.headers.get("x-goog-resource-state")?.trim().toLowerCase() ?? "";
  if (!channelId || !channelToken) {
    return webhookError(400, "invalid_notification");
  }

  try {
    const db = supabaseAdmin();
    const { data, error } = await db
      .from("calendar_integrations")
      .select("id, account_id, watch_resource_id, watch_token_hash, status")
      .eq("provider", "google")
      .eq("watch_channel_id", channelId)
      .maybeSingle();
    if (error) {
      console.error(
        "[scheduling calendar] webhook lookup failed:",
        JSON.stringify({ code: error.code ?? "error" }),
      );
      return webhookError(500, "webhook_lookup_failed");
    }
    if (!data || typeof data !== "object") {
      return webhookError(404, "unknown_channel");
    }
    const row = data as {
      id: string;
      account_id: string;
      watch_resource_id: string | null;
      watch_token_hash: string | null;
      status: string;
    };
    if (row.status !== "connected") {
      return webhookError(404, "unknown_channel");
    }
    if (!watchTokenMatches(channelToken, row.watch_token_hash)) {
      return webhookError(401, "invalid_token");
    }
    if (
      resourceId &&
      row.watch_resource_id &&
      !safeEquals(resourceId, row.watch_resource_id)
    ) {
      return webhookError(401, "invalid_channel");
    }

    const nowIso = new Date().toISOString();
    const { error: updateError } = await db
      .from("calendar_integrations")
      .update({ sync_requested_at: nowIso, updated_at: nowIso })
      .eq("id", row.id)
      .eq("account_id", row.account_id)
      .eq("status", "connected");
    if (updateError) {
      console.error(
        "[scheduling calendar] webhook flag failed:",
        JSON.stringify({
          accountId: row.account_id,
          integrationId: row.id,
          code: updateError.code ?? "error",
        }),
      );
      return webhookError(500, "webhook_update_failed");
    }

    // Push notifications are a signal only; the cron worker performs the
    // incremental sync. `sync` state is the initial channel handshake.
    console.info(
      "[scheduling calendar] webhook received:",
      JSON.stringify({
        accountId: row.account_id,
        integrationId: row.id,
        state: resourceState === "sync" ? "sync" : "change",
      }),
    );
    return NextResponse.json(
      { ok: true },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error(
      "[scheduling calendar] webhook failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return webhookError(500, "webhook_failed");
  }
}
