import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  invalidBodyResponse,
  parseAvailabilityRuleInput,
  parseJsonBody,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import {
  createAvailabilityRule,
  deleteAvailabilityRule,
  getSchedulingStaff,
  listAvailabilityRules,
  validateAvailabilityRuleInput,
  type SchedulingAvailabilityRuleInput,
} from "@/lib/scheduling";

const t = getT("Api.scheduling");

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("rules-list", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const db = supabaseAdmin();
    const staff = await getSchedulingStaff(db, ctx.accountId, id);
    if (!staff) return schedulingErrorResponse(t, "staff_not_found");
    const rules = await listAvailabilityRules(db, ctx.accountId, id);
    return NextResponse.json({ rules });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const ctx = await requireSchedulingContext("admin");
    const limited = enforceSchedulingRateLimit("rules-replace", ctx.userId);
    if (limited) return limited;

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: t("invalidId") }, { status: 400 });
    }
    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const rawRules = parsedBody.value.rules;
    if (!Array.isArray(rawRules)) return validationErrorResponse(t);

    const inputs: SchedulingAvailabilityRuleInput[] = [];
    for (const item of rawRules) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return validationErrorResponse(t);
      }
      const parsedRule = parseAvailabilityRuleInput(
        item as Record<string, unknown>,
        id,
      );
      if (!parsedRule.ok) return validationErrorResponse(t);
      const valid = validateAvailabilityRuleInput(parsedRule.value);
      if (!valid.ok) return validationErrorResponse(t);
      inputs.push(parsedRule.value);
    }

    const db = supabaseAdmin();
    const staff = await getSchedulingStaff(db, ctx.accountId, id);
    if (!staff) return schedulingErrorResponse(t, "staff_not_found");

    const existing = await listAvailabilityRules(db, ctx.accountId, id);
    for (const rule of existing) {
      const deleted = await deleteAvailabilityRule(db, {
        accountId: ctx.accountId,
        id: rule.id,
      });
      if (!deleted.ok && deleted.code !== "not_found") {
        return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
      }
    }
    for (const input of inputs) {
      const created = await createAvailabilityRule(db, {
        accountId: ctx.accountId,
        input,
      });
      if (!created.ok) {
        if (created.code === "validation") return validationErrorResponse(t);
        return NextResponse.json({ error: t("saveFailed") }, { status: 500 });
      }
    }
    const rules = await listAvailabilityRules(db, ctx.accountId, id);
    return NextResponse.json({ rules });
  } catch (err) {
    return toErrorResponse(err);
  }
}
