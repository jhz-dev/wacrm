import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  field,
  invalidBodyResponse,
  isValidInstant,
  parseIdempotencyKey,
  parseJsonBody,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { rescheduleAppointment } from "@/lib/scheduling/booking";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("agent");
    const limited = enforceSchedulingRateLimit(
      "appointments-reschedule",
      ctx.userId,
    );
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const body = parsedBody.value;

    const startsAt = field(body, "starts_at", "startsAt");
    if (!isValidInstant(startsAt)) return validationErrorResponse(t);

    const rawStaff = field(body, "staff_id", "staffId");
    let newStaffId: string | null = null;
    if (rawStaff !== undefined && rawStaff !== null && rawStaff !== "") {
      if (typeof rawStaff !== "string" || !isUuid(rawStaff)) {
        return validationErrorResponse(t);
      }
      newStaffId = rawStaff;
    }

    const parsedKey = parseIdempotencyKey(body);
    if (!parsedKey.ok) return validationErrorResponse(t);

    const result = await rescheduleAppointment(supabaseAdmin(), {
      accountId: ctx.accountId,
      appointmentId: id,
      newStaffId,
      startsAt: startsAt.trim(),
      actorType: "human",
      actorId: ctx.userId,
      idempotencyKey: parsedKey.value,
    });
    if (!result.ok) return schedulingErrorResponse(t, result.errorCode);

    return NextResponse.json({
      appointment: {
        id: result.appointmentId,
        starts_at: result.startsAt,
        ends_at: result.endsAt,
        staff_id: result.staffId,
        timezone: result.timezone,
        reschedule_count: result.rescheduleCount,
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
