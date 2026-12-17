import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  requireSchedulingContext,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { schedulingGoogleSyncEnabled } from "@/lib/scheduling/gate";
import { disconnectGoogleIntegration } from "@/lib/scheduling/calendar/sync";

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

export async function POST(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("google-disconnect", ctx.userId);
    if (limited) return limited;

    if (
      !(await schedulingGoogleSyncEnabled({
        userId: ctx.userId,
        accountId: ctx.accountId,
      }))
    ) {
      return jsonError(403, "disabled", "google_sync_disabled");
    }

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const staffIdRaw =
      parsedBody.value.staff_id ?? parsedBody.value.staffId ?? "";
    if (typeof staffIdRaw !== "string" || !isUuid(staffIdRaw.trim())) {
      return validationErrorResponse(t);
    }

    const result = await disconnectGoogleIntegration(supabaseAdmin(), {
      accountId: ctx.accountId,
      staffId: staffIdRaw.trim(),
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return jsonError(404, "notFound", "not_found");
      }
      console.error(
        "[scheduling calendar] disconnect failed:",
        JSON.stringify({ accountId: ctx.accountId, code: result.code }),
      );
      return jsonError(500, "disconnectFailed", "disconnect_failed");
    }
    return NextResponse.json(
      { ok: true, status: result.status },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
