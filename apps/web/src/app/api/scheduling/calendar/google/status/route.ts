import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  requireSchedulingContext,
} from "@/lib/scheduling/api";
import { schedulingGoogleSyncEnabled } from "@/lib/scheduling/gate";
import { getGoogleOAuthConfig } from "@/lib/scheduling/calendar/oauth";
import { listCalendarIntegrations } from "@/lib/scheduling/calendar/sync";

export const dynamic = "force-dynamic";

const t = getT("Api.scheduling");

export async function GET() {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("google-status", ctx.userId);
    if (limited) return limited;

    const enabled = await schedulingGoogleSyncEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    });
    const configured = getGoogleOAuthConfig().ok;
    let integrations;
    try {
      integrations = await listCalendarIntegrations(
        supabaseAdmin(),
        ctx.accountId,
      );
    } catch {
      return NextResponse.json(
        { error: t("loadFailed"), code: "load_failed" },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { enabled, configured, integrations },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
