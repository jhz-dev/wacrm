import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/auth/account";
import { isUuid } from "@/lib/api/v1/pagination";
import { supabaseAdmin } from "@/lib/automations/admin-client";
import { getT } from "@/lib/i18n/translate";
import {
  enforceSchedulingRateLimit,
  field,
  invalidBodyResponse,
  isValidInstant,
  parseIdempotencyKey,
  parseJsonBody,
  requireSchedulingContext,
  schedulingErrorResponse,
  validationErrorResponse,
} from "@/lib/scheduling/api";
import { bookAppointment } from "@/lib/scheduling/booking";
import { APPOINTMENT_STATUSES } from "@/lib/scheduling/types";

const t = getT("Api.scheduling");

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

export async function GET(request: Request) {
  try {
    const ctx = await requireSchedulingContext("viewer");
    const limited = enforceSchedulingRateLimit("appointments-list", ctx.userId);
    if (limited) return limited;

    const params = new URL(request.url).searchParams;
    const from = params.get("from");
    const to = params.get("to");
    if ((from !== null && !isValidInstant(from)) || (to !== null && !isValidInstant(to))) {
      return validationErrorResponse(t);
    }
    const staffId = params.get("staff_id") ?? params.get("staffId");
    const serviceId = params.get("service_id") ?? params.get("serviceId");
    const contactId = params.get("contact_id") ?? params.get("contactId");
    if ((staffId && !isUuid(staffId)) || (serviceId && !isUuid(serviceId)) || (contactId && !isUuid(contactId))) {
      return validationErrorResponse(t);
    }

    const rawStatuses = params
      .getAll("status")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    const statuses = [...new Set(rawStatuses)];
    if (statuses.some((status) => !(APPOINTMENT_STATUSES as readonly string[]).includes(status))) {
      return validationErrorResponse(t);
    }

    const rawLimit = Number.parseInt(params.get("limit") ?? "", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, MAX_LIMIT))
      : DEFAULT_LIMIT;

    let query = supabaseAdmin()
      .from("appointments")
      .select("*")
      .eq("account_id", ctx.accountId);
    if (from) query = query.gte("starts_at", from);
    if (to) query = query.lte("starts_at", to);
    if (staffId) query = query.eq("staff_id", staffId);
    if (serviceId) query = query.eq("service_id", serviceId);
    if (contactId) query = query.eq("contact_id", contactId);
    if (statuses.length > 0) query = query.in("status", statuses);

    const { data, error } = await query
      .order("starts_at", { ascending: true })
      .limit(limit);
    if (error) {
      console.error("[scheduling/appointments GET] error:", error.code);
      return NextResponse.json({ error: t("loadFailed") }, { status: 500 });
    }
    return NextResponse.json({ appointments: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireSchedulingContext("agent");
    const limited = enforceSchedulingRateLimit("appointments-create", ctx.userId);
    if (limited) return limited;

    const parsedBody = await parseJsonBody(request);
    if (!parsedBody.ok) return invalidBodyResponse(t);
    const body = parsedBody.value;

    const contactId = field(body, "contact_id", "contactId");
    const serviceId = field(body, "service_id", "serviceId");
    const staffId = field(body, "staff_id", "staffId");
    const startsAt = field(body, "starts_at", "startsAt");
    if (
      typeof contactId !== "string" ||
      !isUuid(contactId) ||
      typeof serviceId !== "string" ||
      !isUuid(serviceId) ||
      typeof staffId !== "string" ||
      !isUuid(staffId) ||
      !isValidInstant(startsAt)
    ) {
      return validationErrorResponse(t);
    }

    const rawConversation = field(body, "conversation_id", "conversationId");
    let conversationId: string | null = null;
    if (rawConversation !== undefined && rawConversation !== null && rawConversation !== "") {
      if (typeof rawConversation !== "string" || !isUuid(rawConversation)) {
        return validationErrorResponse(t);
      }
      conversationId = rawConversation;
    }

    const rawHold = field(body, "hold_id", "holdId");
    let holdId: string | null = null;
    if (rawHold !== undefined && rawHold !== null && rawHold !== "") {
      if (typeof rawHold !== "string" || !isUuid(rawHold)) {
        return validationErrorResponse(t);
      }
      holdId = rawHold;
    }

    const rawNotes = field(body, "notes");
    let notes: string | null = null;
    if (rawNotes !== undefined && rawNotes !== null) {
      if (typeof rawNotes !== "string" || rawNotes.length > 1000) {
        return validationErrorResponse(t);
      }
      notes = rawNotes.trim() || null;
    }

    const parsedKey = parseIdempotencyKey(body);
    if (!parsedKey.ok) return validationErrorResponse(t);

    const result = await bookAppointment(supabaseAdmin(), {
      accountId: ctx.accountId,
      contactId,
      conversationId,
      serviceId,
      staffId,
      startsAt: startsAt.trim(),
      holdId,
      source: "human",
      notes,
      idempotencyKey: parsedKey.value,
    });
    if (!result.ok) return schedulingErrorResponse(t, result.errorCode);

    return NextResponse.json(
      {
        appointment: {
          id: result.appointmentId,
          status: result.status,
          expires_at: result.expiresAt,
          starts_at: result.startsAt,
          ends_at: result.endsAt,
          timezone: result.timezone,
          service_id: result.serviceId,
          staff_id: result.staffId,
          price_cents: result.priceCents,
        },
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
