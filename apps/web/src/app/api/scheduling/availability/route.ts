import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { getAvailability } from "@/lib/scheduling";
import { parseLocalDateString } from "@/lib/scheduling/time";

const t = getT("Api.scheduling");

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("availability", ctx.userId);
    if (limited) return limited;

    const params = new URL(request.url).searchParams;
    const serviceId = params.get("service_id") ?? params.get("serviceId");
    if (!serviceId || !isUuid(serviceId)) {
      return validationErrorResponse(t);
    }
    const date = params.get("date") ?? undefined;
    const toDate =
      params.get("to_date") ?? params.get("toDate") ?? undefined;
    const staffId = params.get("staff_id") ?? params.get("staffId") ?? undefined;

    if (date !== undefined && !parseLocalDateString(date)) {
      return validationErrorResponse(t);
    }
    if (toDate !== undefined && !parseLocalDateString(toDate)) {
      return validationErrorResponse(t);
    }
    if (staffId !== undefined && !isUuid(staffId)) {
      return validationErrorResponse(t);
    }

    const result = await getAvailability(supabaseAdmin(), {
      accountId: ctx.accountId,
      serviceId,
      date,
      toDate,
      staffId,
      maxSlots: 200,
    });
    if (!result.ok) {
      return schedulingErrorResponse(t, result.error_code);
    }
    return NextResponse.json({
      timezone: result.timezone,
      slots: result.slots,
      truncated: result.truncated,
      total: result.total,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
