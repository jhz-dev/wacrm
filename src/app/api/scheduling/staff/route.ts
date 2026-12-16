import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parseStaffInput,
  requireSchedulingContext,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { createSchedulingStaff, listSchedulingStaff } from "@/lib/scheduling";

const t = getT("Api.scheduling");

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("staff-list", ctx.userId);
    if (limited) return limited;

    const activeOnly =
      new URL(request.url).searchParams.get("active") === "true";
    const staff = await listSchedulingStaff(supabaseAdmin(), ctx.accountId, {
      activeOnly,
    });
    return NextResponse.json({ staff });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("staff-create", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const parsedInput = parseStaffInput(parsedBody.value);
    if (!parsedInput.ok) return validationErrorResponse(t);

    const result = await createSchedulingStaff(supabaseAdmin(), {
      accountId: ctx.accountId,
      input: parsedInput.value,
    });
    if (!result.ok) {
      if (result.code === "validation") return validationErrorResponse(t);
      if (result.errors.some((message) => /misma cuenta/i.test(message))) {
        return validationErrorResponse(t);
      }
      return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
    }
    return NextResponse.json({ staff: result.staff }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
