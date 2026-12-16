import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforcePortalRateLimit,
  portalErrorResponse,
  portalJson,
  portalValidationError,
} from "@/lib/scheduling/portal-api";
import {
  field,
  isValidInstant,
  parseIdempotencyKey,
  parseJsonBody,
} from "@/lib/scheduling/api";
import { portalRescheduleAppointment } from "@/lib/scheduling/portal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

export async function POST(request: Request, { params }: Params) {
  const { token } = await params;
  const limited = enforcePortalRateLimit(request, token, "action");
  if (limited) return limited;
  try {
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return portalValidationError();
    const body = parsedBody.value;

    const startsAt = field(body, "starts_at", "startsAt");
    if (!isValidInstant(startsAt)) return portalValidationError();

    const rawStaff = field(body, "staff_id", "staffId");
    let staffId: string | null = null;
    if (rawStaff !== undefined && rawStaff !== null && rawStaff !== "") {
      if (typeof rawStaff !== "string" || !isUuid(rawStaff)) {
        return portalValidationError();
      }
      staffId = rawStaff;
    }

    const parsedKey = parseIdempotencyKey(body);
    if (!parsedKey.ok) return portalValidationError();

    const result = await portalRescheduleAppointment(
      supabaseAdmin(),
      token,
      {
        startsAt: startsAt.trim(),
        staffId,
        requestId: parsedKey.value,
      },
    );
    if (!result.ok) return portalErrorResponse(result.errorCode);

    return portalJson({
      appointment: {
        id: result.result.appointmentId,
        status: "confirmed",
        starts_at: result.result.startsAt,
        ends_at: result.result.endsAt,
        staff_id: result.result.staffId,
        timezone: result.result.timezone,
        reschedule_count: result.result.rescheduleCount,
      },
    });
  } catch (err) {
    console.error(
      "[portal] reschedule failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return portalErrorResponse("query_failed");
  }
}
