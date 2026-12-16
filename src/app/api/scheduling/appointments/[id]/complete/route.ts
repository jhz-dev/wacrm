import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseIdempotencyKey,
  parseJsonBody,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { completeAppointment } from "@/lib/scheduling/booking";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("agent");
    const limited = enforceSchedulingRateLimit(
      "appointments-complete",
      ctx.userId,
    );
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request, { allowEmpty: true });
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const parsedKey = parseIdempotencyKey(parsedBody.value);
    if (!parsedKey.ok) return validationErrorResponse(t);

    const result = await completeAppointment(supabaseAdmin(), {
      accountId: ctx.accountId,
      appointmentId: id,
      actorId: ctx.userId,
      idempotencyKey: parsedKey.value,
    });
    if (!result.ok) return schedulingErrorResponse(t, result.errorCode);

    return NextResponse.json({
      appointment: { id: result.appointmentId, status: result.status },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
