import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  requireSchedulingContext,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { schedulingGoogleSyncEnabled } from "@/lib/scheduling/gate";
import {
  buildGoogleAuthUrl,
  buildPkceCookie,
  createOAuthState,
  generatePkcePair,
  getGoogleOAuthConfig,
} from "@/lib/scheduling/calendar/oauth";

export const dynamic = "force-dynamic";

const t = getT("Api.scheduling");

function jsonError(
  status: number,
  key: string,
  code: string,
): NextResponse {
  return NextResponse.json(
    { error: t(`calendar.${key}`), code },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("google-connect", ctx.userId);
    if (limited) return limited;

    if (
      !(await schedulingGoogleSyncEnabled({
        userId: ctx.userId,
        accountId: ctx.accountId,
      }))
    ) {
      return jsonError(403, "disabled", "google_sync_disabled");
    }
    const configResult = getGoogleOAuthConfig();
    if (!configResult.ok) {
      return jsonError(503, "notConfigured", "google_not_configured");
    }

    const params = new URL(request.url).searchParams;
    const staffId = params.get("staff_id") ?? params.get("staffId") ?? "";
    if (!isUuid(staffId)) return validationErrorResponse(t);

    const calendarIdRaw =
      params.get("calendar_id") ?? params.get("calendarId") ?? "primary";
    const calendarId = calendarIdRaw.trim();
    if (
      calendarId.length === 0 ||
      calendarId.length > 256 ||
      /[\u0000-\u001f]/.test(calendarId)
    ) {
      return jsonError(400, "invalidCalendar", "invalid_calendar");
    }

    const db = supabaseAdmin();
    const { data: staffRow, error: staffError } = await db
      .from("scheduling_staff")
      .select("id")
      .eq("id", staffId)
      .eq("account_id", ctx.accountId)
      .maybeSingle();
    if (staffError) {
      console.error(
        "[scheduling calendar] connect staff lookup failed:",
        JSON.stringify({
          accountId: ctx.accountId,
          code: staffError.code ?? "error",
        }),
      );
      return jsonError(500, "staffLookupFailed", "staff_lookup_failed");
    }
    if (!staffRow) {
      return jsonError(404, "invalidStaff", "staff_not_found");
    }

    const stateResult = createOAuthState({
      accountId: ctx.accountId,
      staffId,
      userId: ctx.userId,
      calendarId: calendarId === "primary" ? undefined : calendarId,
    });
    if (!stateResult.ok) {
      return jsonError(503, "notConfigured", "state_unavailable");
    }
    const pkce = generatePkcePair();
    const authUrl = buildGoogleAuthUrl({
      config: configResult.config,
      state: stateResult.state,
      codeChallenge: pkce.challenge,
    });
    const secure =
      configResult.config.redirectUri.startsWith("https://") ||
      process.env.NODE_ENV === "production";
    const cookie = buildPkceCookie(pkce.verifier, { secure });

    return new Response(null, {
      status: 302,
      headers: {
        Location: authUrl,
        "Set-Cookie": cookie,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
