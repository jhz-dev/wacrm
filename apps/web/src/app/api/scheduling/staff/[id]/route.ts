import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parseStaffPatch,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  deleteSchedulingStaff,
  getSchedulingStaff,
  updateSchedulingStaff,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("staff-get", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const staff = await getSchedulingStaff(
      supabaseAdmin(),
      ctx.accountId,
      id,
    );
    if (!staff) return schedulingErrorResponse(t, "staff_not_found");
    return NextResponse.json({ staff });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("staff-update", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const parsedPatch = parseStaffPatch(parsedBody.value);
    if (!parsedPatch.ok) return validationErrorResponse(t);
    if (Object.keys(parsedPatch.value).length === 0) {
      return validationErrorResponse(t);
    }

    const result = await updateSchedulingStaff(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
      patch: parsedPatch.value,
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "staff_not_found");
      }
      if (result.code === "validation") return validationErrorResponse(t);
      if (result.errors.some((message) => /misma cuenta/i.test(message))) {
        return validationErrorResponse(t);
      }
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }
    return NextResponse.json({ staff: result.staff });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("staff-delete", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const result = await deleteSchedulingStaff(supabaseAdmin(), {
      accountId: ctx.accountId,
      id,
    });
    if (!result.ok) {
      if (result.code === "not_found") {
        return schedulingErrorResponse(t, "staff_not_found");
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
