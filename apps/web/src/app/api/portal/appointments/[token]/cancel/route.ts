import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforcePortalRateLimit,
  portalErrorResponse,
  portalJson,
  portalValidationError,
} from "@/lib/scheduling/portal-api";
import {
  field,
  parseIdempotencyKey,
  parseJsonBody,
} from "@/lib/scheduling/api";
import { portalCancelAppointment } from "@/lib/scheduling/portal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

export async function POST(request: Request, { params }: Params) {
  const { token } = await params;
  const limited = enforcePortalRateLimit(request, token, "action");
  if (limited) return limited;
  try {
    const parsedBody = await parseJsonBody(request, { allowEmpty: true });
    if (!parsedBody.ok) return portalValidationError();
    const body = parsedBody.value;

    const rawReason = field(body, "reason");
    let reason: string | null = null;
    if (rawReason !== undefined && rawReason !== null) {
      if (typeof rawReason !== "string" || rawReason.length > 200) {
        return portalValidationError();
      }
      reason = rawReason.trim() || null;
    }

    const parsedKey = parseIdempotencyKey(body);
    if (!parsedKey.ok) return portalValidationError();

    const result = await portalCancelAppointment(
      supabaseAdmin(),
      token,
      { reason, requestId: parsedKey.value },
    );
    if (!result.ok) return portalErrorResponse(result.errorCode);

    return portalJson({
      appointment: {
        id: result.result.appointmentId,
        status: result.result.status,
        already_cancelled: result.result.alreadyCancelled,
        cancelled_at: result.result.cancelledAt,
      },
    });
  } catch (err) {
    console.error(
      "[portal] cancel failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return portalErrorResponse("query_failed");
  }
}
