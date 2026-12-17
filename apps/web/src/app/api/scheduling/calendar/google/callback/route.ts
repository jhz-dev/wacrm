import { NextResponse } from "next/server";

import {
  ForbiddenError,
  toErrorResponse,
  UnauthorizedError,
} from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  requireSchedulingContext,
} from "@/lib/scheduling/api";
import { schedulingGoogleSyncEnabled } from "@/lib/scheduling/gate";
import {
  buildPkceClearCookie,
  exchangeCodeForTokens,
  getGoogleOAuthConfig,
  GOOGLE_OAUTH_SCOPES,
  GOOGLE_OAUTH_STATE_COOKIE,
  parseCookieValue,
  verifyOAuthState,
} from "@/lib/scheduling/calendar/oauth";
import {
  createWatchForIntegration,
  syncIntegrationBusyEvents,
  upsertGoogleIntegration,
} from "@/lib/scheduling/calendar/sync";

export const dynamic = "force-dynamic";

const t = getT("Api.scheduling");
const SETTINGS_PATH = "/settings/scheduling";

function redirectWithCookie(
  location: string,
  cookie: string | null,
): Response {
  const headers: Record<string, string> = {
    Location: location,
    "Cache-Control": "no-store",
  };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(null, { status: 303, headers });
}

function safeReason(errorParam: string | null): string {
  if (!errorParam) return "connect_failed";
  if (errorParam === "access_denied") return "access_denied";
  return "oauth_error";
}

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
  const url = new URL(request.url);
  let ctx;
  try {
    ctx = await requireSchedulingContext("admin");
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      return redirectWithCookie(
        `/login?next=${encodeURIComponent(SETTINGS_PATH)}`,
        null,
      );
    }
    if (err instanceof ForbiddenError) {
      return jsonError(403, "disabled", "forbidden");
    }
    return toErrorResponse(err);
  }

  const limited = enforceSchedulingRateLimit("google-callback", ctx.userId);
  if (limited) return limited;

  if (
    !(await schedulingGoogleSyncEnabled({
      userId: ctx.userId,
      accountId: ctx.accountId,
    }))
  ) {
    return jsonError(403, "disabled", "google_sync_disabled");
  }

  const clearCookie = buildPkceClearCookie({
    secure:
      process.env.NODE_ENV === "production" ||
      resolveIsHttps(request),
  });

  const providerError = url.searchParams.get("error");
  if (providerError) {
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=${encodeURIComponent(safeReason(providerError))}`,
      clearCookie,
    );
  }

  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";

  const verified = verifyOAuthState(state);
  if (!verified.ok) {
    return jsonError(400, "invalidState", "invalid_state");
  }
  const payload = verified.payload;
  if (payload.aid !== ctx.accountId || payload.uid !== ctx.userId) {
    return jsonError(403, "invalidState", "state_mismatch");
  }

  const db = supabaseAdmin();
  const { data: staffRow, error: staffError } = await db
    .from("scheduling_staff")
    .select("id")
    .eq("id", payload.sid)
    .eq("account_id", ctx.accountId)
    .maybeSingle();
  if (staffError) {
    console.error(
      "[scheduling calendar] callback staff lookup failed:",
      JSON.stringify({ accountId: ctx.accountId, code: staffError.code ?? "error" }),
    );
    return jsonError(500, "staffLookupFailed", "staff_lookup_failed");
  }
  if (!staffRow) {
    return jsonError(400, "invalidState", "invalid_state");
  }

  if (!code) {
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=missing_code`,
      clearCookie,
    );
  }
  const verifier = parseCookieValue(
    request.headers.get("cookie"),
    GOOGLE_OAUTH_STATE_COOKIE,
  );
  if (!verifier) {
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=missing_verifier`,
      clearCookie,
    );
  }

  const configResult = getGoogleOAuthConfig();
  if (!configResult.ok) {
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=not_configured`,
      clearCookie,
    );
  }

  const exchanged = await exchangeCodeForTokens({
    code,
    codeVerifier: verifier,
    redirectUri: configResult.config.redirectUri,
    config: configResult.config,
  });
  if (!exchanged.ok) {
    console.warn(
      "[scheduling calendar] token exchange failed:",
      JSON.stringify({ accountId: ctx.accountId, code: exchanged.code }),
    );
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=exchange_failed`,
      clearCookie,
    );
  }

  const tokens = exchanged.tokens;
  const upserted = await upsertGoogleIntegration(db, {
    accountId: ctx.accountId,
    staffId: payload.sid,
    providerAccountEmail: tokens.email,
    calendarId: payload.cal ?? "primary",
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresInSec: tokens.expiresInSec,
    scopes:
      tokens.scopes.length > 0 ? tokens.scopes : [...GOOGLE_OAUTH_SCOPES],
    connectedBy: ctx.userId,
  });
  if (!upserted.ok) {
    console.warn(
      "[scheduling calendar] integration save failed:",
      JSON.stringify({ accountId: ctx.accountId, code: upserted.code }),
    );
    const reason =
      upserted.code === "missing_refresh_token"
        ? "missing_refresh_token"
        : "connect_failed";
    return redirectWithCookie(
      `${SETTINGS_PATH}?calendar=error&reason=${reason}`,
      clearCookie,
    );
  }

  // Initial sync + watch creation are best-effort; failures surface via
  // last_error/needs_reauth and the cron retries. Connection itself
  // stays fail-closed until last_synced_at is fresh.
  const now = new Date();
  try {
    await syncIntegrationBusyEvents(db, upserted.integration, { now });
  } catch (err) {
    console.error(
      "[scheduling calendar] initial busy sync failed:",
      JSON.stringify({
        accountId: ctx.accountId,
        integrationId: upserted.integration.id,
        code: err instanceof Error ? err.name : "unknown",
      }),
    );
  }
  try {
    await createWatchForIntegration(db, upserted.integration, { now });
  } catch (err) {
    console.error(
      "[scheduling calendar] initial watch failed:",
      JSON.stringify({
        accountId: ctx.accountId,
        integrationId: upserted.integration.id,
        code: err instanceof Error ? err.name : "unknown",
      }),
    );
  }

  return redirectWithCookie(`${SETTINGS_PATH}?calendar=connected`, clearCookie);
}

function resolveIsHttps(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}
