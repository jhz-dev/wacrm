import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  field,
  invalidBodyResponse,
  parseIdempotencyKey,
  parseJsonBody,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { cancelAppointment } from "@/lib/scheduling/booking";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("agent");
    const limited = enforceSchedulingRateLimit(
      "appointments-cancel",
      ctx.userId,
    );
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request, { allowEmpty: true });
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const body = parsedBody.value;

    const rawReason = field(body, "reason");
    let reason: string | null = null;
    if (rawReason !== undefined && rawReason !== null) {
      if (typeof rawReason !== "string" || rawReason.length > 200) {
        return validationErrorResponse(t);
      }
      reason = rawReason.trim() || null;
    }

    const parsedKey = parseIdempotencyKey(body);
    if (!parsedKey.ok) return validationErrorResponse(t);

    const result = await cancelAppointment(supabaseAdmin(), {
      accountId: ctx.accountId,
      appointmentId: id,
      actorType: "human",
      actorId: ctx.userId,
      reason,
      idempotencyKey: parsedKey.value,
    });
    if (!result.ok) return schedulingErrorResponse(t, result.errorCode);

    return NextResponse.json({
      appointment: {
        id: result.appointmentId,
        status: result.status,
        already_cancelled: result.alreadyCancelled,
        cancelled_at: result.cancelledAt,
      },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
