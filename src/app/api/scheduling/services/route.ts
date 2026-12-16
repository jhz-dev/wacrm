import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parseServiceInput,
  parseStaffIds,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  createSchedulingService,
  listSchedulingServices,
  listSchedulingStaff,
  setServiceStaff,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("services-list", ctx.userId);
    if (limited) return limited;

    const activeOnly =
      new URL(request.url).searchParams.get("active") === "true";
    const services = await listSchedulingServices(
      supabaseAdmin(),
      ctx.accountId,
      { activeOnly },
    );
    return NextResponse.json({ services });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("services-create", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const body = parsedBody.value;

    const parsedInput = parseServiceInput(body);
    if (!parsedInput.ok) return validationErrorResponse(t);
    const parsedStaffIds = parseStaffIds(body);
    if (!parsedStaffIds.ok) return validationErrorResponse(t);
    const staffIds = parsedStaffIds.value;

    const db = supabaseAdmin();
    if (staffIds && staffIds.length > 0) {
      const staff = await listSchedulingStaff(db, ctx.accountId);
      const known = new Set(staff.map((member) => member.id));
      if (staffIds.some((id) => !known.has(id))) {
        return schedulingErrorResponse(t, "staff_not_found");
      }
    }

    const result = await createSchedulingService(db, {
      accountId: ctx.accountId,
      input: parsedInput.value,
      createdBy: ctx.userId,
    });
    if (!result.ok) {
      if (result.code === "validation") return validationErrorResponse(t);
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "service_not_found");
      }
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }

    if (staffIds && staffIds.length > 0) {
      const assign = await setServiceStaff(db, {
        accountId: ctx.accountId,
        serviceId: result.service.id,
        staffIds,
      });
      if (!assign.ok) {
        if (assign.code === "not_found") {
          return schedulingErrorResponse(t, "staff_not_found");
        }
        return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
      }
    }

    return NextResponse.json(
      {
        service: result.service,
        ...(staffIds !== undefined
          ? { staff_ids: [...new Set(staffIds)] }
          : {}),
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
