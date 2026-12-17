import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parseServicePatch,
  parseStaffIds,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  deleteSchedulingService,
  getSchedulingService,
  listSchedulingStaff,
  listServiceStaffIds,
  setServiceStaff,
  updateSchedulingService,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("services-get", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const db = supabaseAdmin();
    const service = await getSchedulingService(db, ctx.accountId, id);
    if (!service) return schedulingErrorResponse(t, "service_not_found");
    const staffIds = await listServiceStaffIds(db, ctx.accountId, id);
    return NextResponse.json({ service, staff_ids: staffIds });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("services-update", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const body = parsedBody.value;

    const parsedPatch = parseServicePatch(body);
    if (!parsedPatch.ok) return validationErrorResponse(t);
    const parsedStaffIds = parseStaffIds(body);
    if (!parsedStaffIds.ok) return validationErrorResponse(t);
    const staffIds = parsedStaffIds.value;
    if (Object.keys(parsedPatch.value).length === 0 && staffIds === undefined) {
      return validationErrorResponse(t);
    }

    const db = supabaseAdmin();
    if (staffIds && staffIds.length > 0) {
      const staff = await listSchedulingStaff(db, ctx.accountId);
      const known = new Set(staff.map((member) => member.id));
      if (staffIds.some((staffId) => !known.has(staffId))) {
        return schedulingErrorResponse(t, "staff_not_found");
      }
    }

    const result = await updateSchedulingService(db, {
      accountId: ctx.accountId,
      id,
      patch: parsedPatch.value,
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "service_not_found");
      }
      if (result.code === "validation") return validationErrorResponse(t);
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }

    if (staffIds !== undefined) {
      const assign = await setServiceStaff(db, {
        accountId: ctx.accountId,
        serviceId: id,
        staffIds,
      });
      if (!assign.ok) {
        if (assign.code === "not_found") {
          return schedulingErrorResponse(t, "staff_not_found");
        }
        return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
      }
    }

    const currentStaffIds = await listServiceStaffIds(db, ctx.accountId, id);
    return NextResponse.json({
      service: result.service,
      staff_ids: currentStaffIds,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("services-delete", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const result = await deleteSchedulingService(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "service_not_found");
      }
      if (result.errors.some((message) => /citas asociadas/i.test(message))) {
        return NextResponse.json(
          { error: t("deleteConflict") },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: t("deleteFailed") }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
