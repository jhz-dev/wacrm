import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  isValidInstant,
  parseJsonBody,
  parseTimeOffInput,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  createTimeOff,
  getSchedulingStaff,
  listTimeOff,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("time-off-list", ctx.userId);
    if (limited) return limited;

    const params = new URL(request.url).searchParams;
    const staffId = params.get("staff_id") ?? params.get("staffId") ?? undefined;
    const from = params.get("from") ?? undefined;
    const to = params.get("to") ?? undefined;

    if (staffId !== undefined && !isUuid(staffId)) {
      return validationErrorResponse(t);
    }
    if (
      (from !== undefined && !isValidInstant(from)) ||
      (to !== undefined && !isValidInstant(to))
    ) {
      return validationErrorResponse(t);
    }

    const timeOff = await listTimeOff(supabaseAdmin(), ctx.accountId, {
      staffId,
      from,
      to,
    });
    return NextResponse.json({ timeOff });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("time-off-create", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const parsedInput = parseTimeOffInput(parsedBody.value);
    if (!parsedInput.ok) return validationErrorResponse(t);

    const db = supabaseAdmin();
    const staff = await getSchedulingStaff(
      db,
      ctx.accountId,
      parsedInput.value.staff_id,
    );
    if (!staff) return schedulingErrorResponse(t, "staff_not_found");

    const result = await createTimeOff(db, {
      accountId: ctx.accountId,
      input: parsedInput.value,
    });
    if (!result.ok) {
      if (result.code === "validation") return validationErrorResponse(t);
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }
    return NextResponse.json({ timeOff: result.timeOff }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
