import { supabaseAdmin } from "@/lib/automations/admin-client";
import {
  enforcePortalRateLimit,
  portalErrorResponse,
  portalJson,
} from "@/lib/scheduling/portal-api";
import { getPortalAppointment } from "@/lib/scheduling/portal";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ token: string }> };

export async function GET(request: Request, { params }: Params) {
  const { token } = await params;
  const limited = enforcePortalRateLimit(request, token, "view");
  if (limited) return limited;
  try {
    const result = await getPortalAppointment(supabaseAdmin(), token);
    if (!result.ok) return portalErrorResponse(result.errorCode);
    return portalJson({ appointment: result.appointment });
  } catch (err) {
    console.error(
      "[portal] summary failed:",
      JSON.stringify({ code: err instanceof Error ? err.name : "unknown" }),
    );
    return portalErrorResponse("query_failed");
  }
}
