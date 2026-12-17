import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseJsonBody,
  parseSettingsInput,
  requireSchedulingContext,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  getSchedulingSettings,
  upsertSchedulingSettings,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

export async function GET() {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("settings-get", ctx.userId);
    if (limited) return limited;

    const settings = await getSchedulingSettings(
      supabaseAdmin(),
      ctx.accountId,
    );
    return NextResponse.json({ settings });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("settings-update", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const parsedInput = parseSettingsInput(parsedBody.value);
    if (!parsedInput.ok) return validationErrorResponse(t);
    if (Object.keys(parsedInput.value).length === 0) {
      return validationErrorResponse(t);
    }

    const result = await upsertSchedulingSettings(
      supabaseAdmin(),
      ctx.accountId,
      parsedInput.value,
    );
    if (!result.ok) return validationErrorResponse(t);
    return NextResponse.json({ settings: result.settings });
  } catch (err) {
    return toErrorResponse(err);
  }
}
