import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  requireSchedulingContext,
  schedulingErrorResponse,
} from "@/lib/scheduling/api";
import { deleteTimeOff } from "@/lib/scheduling";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("time-off-delete", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const result = await deleteTimeOff(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "time_off_not_found");
      }
      return NextResponse.json({ error: t("deleteFailed") }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
