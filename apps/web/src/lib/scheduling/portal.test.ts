import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const h = vi.hoisted(() => ({
  getAvailability: vi.fn(),
  rescheduleAppointment: vi.fn(),
  cancelAppointment: vi.fn(),
  sendSchedulingMessage: vi.fn(),
}));

vi.mock("./booking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./booking")>();
  return {
    ...actual,
    getAvailability: h.getAvailability,
    rescheduleAppointment: h.rescheduleAppointment,
    cancelAppointment: h.cancelAppointment,
  };
});

vi.mock("./notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./notifications")>();
  return {
    ...actual,
    sendSchedulingMessage: h.sendSchedulingMessage,
  };
});

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import {
  getPortalAppointment,
  getPortalAvailability,
  portalCancelAppointment,
  portalRescheduleAppointment,
  portalErrorStatus,
} from "./portal";
import { createPortalToken } from "./portal-token";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_B = "99999999-9999-4999-8999-999999999999";
const APPT = "22222222-2222-4222-8222-222222222222";
const CONTACT = "33333333-3333-4333-8333-333333333333";
const SERVICE = "44444444-4444-4444-8444-444444444444";
const STAFF = "55555555-5555-4555-8555-555555555555";
const CONV = "66666666-6666-4666-8666-666666666666";
const SECRET = "test-portal-secret-0123456789abcdef0123456789abcdef";
const ENV = { SCHEDULING_PORTAL_SECRET: SECRET } as unknown as NodeJS.ProcessEnv;
const NOW = new Date("2026-12-18T12:00:00.000Z");
const STARTS = "2026-12-19T14:00:00.000Z";

const SETTINGS = {
  account_id: ACCOUNT,
  timezone: "America/Bogota",
  slot_interval_min: 15,
  min_notice_min: 60,
  max_future_days: 60,
  hold_ttl_min: 10,
  deposit_hold_minutes: 30,
  reminders_enabled: true,
  reminder_offsets_min: [1440, 120],
  reminder_template_name: null,
  reminder_template_language: null,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
  cancellation_policy_text: "Cancela con 2 horas de anticipación.",
  portal_enabled: true,
  auto_confirm: true,
};

function tables(overrides: Partial<FakeTables> = {}): FakeTables {
  return {
    appointments: [
      {
        id: APPT,
        account_id: ACCOUNT,
        contact_id: CONTACT,
        conversation_id: CONV,
        service_id: SERVICE,
        staff_id: STAFF,
        starts_at: STARTS,
        ends_at: "2026-12-19T15:00:00.000Z",
        timezone: "America/Bogota",
        status: "confirmed",
        price_cents: 5_000_000,
        notes: "PHI_SECRET_NOTE",
      },
    ],
    scheduling_settings: [{ ...SETTINGS }],
    accounts: [{ id: ACCOUNT, name: "Clínica Bella" }],
    scheduling_services: [
      {
        id: SERVICE,
        account_id: ACCOUNT,
        name: "Corte de cabello",
        description: "Con lavado",
        location_mode: "in_person",
        location_text: "Calle 10 #20-30",
      },
    ],
    scheduling_staff: [
      {
        id: STAFF,
        account_id: ACCOUNT,
        name: "Ana Gómez",
        title: "Estilista",
      },
    ],
    ...overrides,
  };
}

function tokenFor(
  options: {
    accountId?: string;
    appointmentId?: string;
    startsAt?: string;
    now?: Date;
    secret?: string;
  } = {},
): string {
  const created = createPortalToken({
    accountId: options.accountId ?? ACCOUNT,
    appointmentId: options.appointmentId ?? APPT,
    startsAt: options.startsAt ?? STARTS,
    now: options.now ?? NOW,
    env: {
      SCHEDULING_PORTAL_SECRET: options.secret ?? SECRET,
    } as unknown as NodeJS.ProcessEnv,
  });
  if (!created.ok) throw new Error("token creation failed");
  return created.token;
}

function dbFrom(data: FakeTables): SupabaseClient {
  return createFakeDb(data) as unknown as SupabaseClient;
}

beforeEach(() => {
  h.getAvailability.mockReset();
  h.rescheduleAppointment.mockReset();
  h.cancelAppointment.mockReset();
  h.sendSchedulingMessage.mockReset();
  h.sendSchedulingMessage.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("portal token/status failure mapping", () => {
  it("maps generic/expired/invalid/missing secret statuses", () => {
    expect(portalErrorStatus("invalid_token")).toBe(401);
    expect(portalErrorStatus("token_expired")).toBe(410);
    expect(portalErrorStatus("not_found")).toBe(404);
    expect(portalErrorStatus("portal_not_configured")).toBe(503);
    expect(portalErrorStatus("module_inactive")).toBe(403);
    expect(portalErrorStatus("policy_window")).toBe(409);
  });
});

describe("getPortalAppointment — safe summary and flags", () => {
  it("returns minimal appointment summary (no notes/contact/phone)", async () => {
    const result = await getPortalAppointment(dbFrom(tables()), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.appointment;
    expect(summary).toMatchObject({
      id: APPT,
      status: "confirmed",
      start_local: "2026-12-19 09:00",
      timezone: "America/Bogota",
      business_name: "Clínica Bella",
      service_name: "Corte de cabello",
      staff_name: "Ana Gómez",
      policy_text: "Cancela con 2 horas de anticipación.",
      can_cancel: true,
      can_reschedule: true,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("PHI_SECRET_NOTE");
    expect(serialized).not.toContain(CONTACT);
    expect(summary).not.toHaveProperty("notes");
    expect(summary).not.toHaveProperty("contact_id");
    expect(summary).not.toHaveProperty("contact_phone");
    expect(summary).not.toHaveProperty("account_id");
  });

  it("exposes deposit amount/paid flag and lets pending_payment cancel but not reschedule", async () => {
    const data = tables();
    Object.assign(data.appointments[0] as Record<string, unknown>, {
      status: "pending_payment",
      deposit_amount_cents: 2_000_000,
      deposit_paid_at: null,
    });
    const result = await getPortalAppointment(dbFrom(data), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appointment).toMatchObject({
      status: "pending_payment",
      deposit_amount_cents: 2_000_000,
      deposit_paid: false,
      can_cancel: true,
      can_reschedule: false,
    });
  });

  it("enforces cancellation/reschedule policy windows by status and start time", async () => {
    const soonStart = new Date(NOW.getTime() + 60 * 60 * 1000).toISOString();
    const soonToken = tokenFor({ startsAt: soonStart });
    const soonData = tables();
    (soonData.appointments[0] as Record<string, unknown>).starts_at = soonStart;
    (soonData.appointments[0] as Record<string, unknown>).ends_at = new Date(
      NOW.getTime() + 2 * 60 * 60 * 1000,
    ).toISOString();
    const soon = await getPortalAppointment(dbFrom(soonData), soonToken, {
      now: NOW,
      env: ENV,
    });
    expect(soon.ok).toBe(true);
    if (soon.ok) {
      expect(soon.appointment.can_cancel).toBe(false);
      expect(soon.appointment.can_reschedule).toBe(false);
    }

    const cancelledData = tables();
    (cancelledData.appointments[0] as Record<string, unknown>).status = "cancelled";
    const cancelled = await getPortalAppointment(dbFrom(cancelledData), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) {
      expect(cancelled.appointment.can_cancel).toBe(false);
      expect(cancelled.appointment.can_reschedule).toBe(false);
    }
  });

  it("rejects tampered, expired, missing-secret tokens and cross-tenant appointments", async () => {
    const tampered = `${tokenFor()}x`;
    expect(
      await getPortalAppointment(dbFrom(tables()), tampered, { now: NOW, env: ENV }),
    ).toEqual({ ok: false, errorCode: "invalid_token" });

    const expired = await getPortalAppointment(dbFrom(tables()), tokenFor(), {
      now: new Date(NOW.getTime() + 100 * 86_400_000),
      env: ENV,
    });
    expect(expired).toEqual({ ok: false, errorCode: "token_expired" });

    expect(
      await getPortalAppointment(dbFrom(tables()), tokenFor(), {
        now: NOW,
        env: {} as NodeJS.ProcessEnv,
      }),
    ).toEqual({ ok: false, errorCode: "portal_not_configured" });

    // Token claims account A but appointment belongs to account B (or does not exist for A).
    const cross = await getPortalAppointment(
      dbFrom(tables()),
      tokenFor({ accountId: ACCOUNT_B }),
      { now: NOW, env: ENV },
    );
    expect(cross).toEqual({ ok: false, errorCode: "not_found" });

    const otherAppt = await getPortalAppointment(
      dbFrom(tables()),
      tokenFor({ appointmentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      { now: NOW, env: ENV },
    );
    expect(otherAppt).toEqual({ ok: false, errorCode: "not_found" });
  });

  it("fails closed when portal is disabled for the account", async () => {
    const data = tables();
    (data.scheduling_settings[0] as Record<string, unknown>).portal_enabled = false;
    const result = await getPortalAppointment(dbFrom(data), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(result).toEqual({ ok: false, errorCode: "portal_disabled" });
  });
});

describe("getPortalAvailability", () => {
  it("loads the same service/staff for a 14-day horizon", async () => {
    h.getAvailability.mockResolvedValue({
      ok: true,
      timezone: "America/Bogota",
      slots: [
        {
          starts_at: "2026-12-20T14:00:00.000Z",
          ends_at: "2026-12-20T14:45:00.000Z",
          start_local: "2026-12-20 09:00",
          local_date: "2026-12-20",
          local_time: "09:00",
          timezone: "America/Bogota",
          staff_id: STAFF,
          staff_name: "Ana Gómez",
        },
      ],
      truncated: false,
      total: 1,
    });
    const result = await getPortalAvailability(dbFrom(tables()), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.availability.slots).toHaveLength(1);
    expect(h.getAvailability).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: ACCOUNT,
        serviceId: SERVICE,
        staffId: STAFF,
        date: "2026-12-18",
        toDate: "2026-12-31",
        maxRangeDays: 14,
      }),
    );
  });

  it("rejects non-confirmed appointments", async () => {
    const data = tables();
    (data.appointments[0] as Record<string, unknown>).status = "cancelled";
    const result = await getPortalAvailability(dbFrom(data), tokenFor(), {
      now: NOW,
      env: ENV,
    });
    expect(result).toEqual({ ok: false, errorCode: "invalid_status" });
  });
});

describe("portal writes reuse booking core with actor portal", () => {
  it("reschedules with actorType portal and sends confirmation", async () => {
    h.rescheduleAppointment.mockResolvedValue({
      ok: true,
      appointmentId: APPT,
      startsAt: "2026-12-20T15:00:00.000Z",
      endsAt: "2026-12-20T15:45:00.000Z",
      staffId: STAFF,
      timezone: "America/Bogota",
      rescheduleCount: 1,
    });
    const result = await portalRescheduleAppointment(
      dbFrom(tables()),
      tokenFor(),
      {
        startsAt: "2026-12-20T15:00:00.000Z",
        requestId: "88888888-8888-4888-8888-888888888888",
      },
      { now: NOW, env: ENV, hasModule: async () => true },
    );
    expect(result.ok).toBe(true);
    expect(h.rescheduleAppointment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: "2026-12-20T15:00:00.000Z",
        actorType: "portal",
        actorId: null,
        idempotencyKey: "88888888-8888-4888-8888-888888888888",
      }),
    );
    expect(h.sendSchedulingMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        conversationId: CONV,
        senderUserId: null,
      }),
    );
  });

  it("maps slot_taken/policy_window from core and enforces module active", async () => {
    h.rescheduleAppointment.mockResolvedValue({
      ok: false,
      errorCode: "slot_taken",
      error: "x",
    });
    const conflict = await portalRescheduleAppointment(
      dbFrom(tables()),
      tokenFor(),
      { startsAt: "2026-12-20T15:00:00.000Z" },
      { now: NOW, env: ENV, hasModule: async () => true },
    );
    expect(conflict).toEqual({ ok: false, errorCode: "slot_taken" });

    h.cancelAppointment.mockClear();
    const moduleOff = await portalCancelAppointment(
      dbFrom(tables()),
      tokenFor(),
      {},
      { now: NOW, env: ENV, hasModule: async () => false },
    );
    expect(moduleOff).toEqual({ ok: false, errorCode: "module_inactive" });
    expect(h.cancelAppointment).not.toHaveBeenCalled();
  });

  it("cancels with actorType portal, records reason, cancels reminders via core and notifies", async () => {
    h.cancelAppointment.mockResolvedValue({
      ok: true,
      appointmentId: APPT,
      status: "cancelled",
      alreadyCancelled: false,
      cancelledAt: NOW.toISOString(),
    });
    const result = await portalCancelAppointment(
      dbFrom(tables()),
      tokenFor(),
      { reason: "Me enfermé", requestId: "77777777-7777-4777-8777-777777777777" },
      { now: NOW, env: ENV, hasModule: async () => true },
    );
    expect(result.ok).toBe(true);
    expect(h.cancelAppointment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountId: ACCOUNT,
        appointmentId: APPT,
        actorType: "portal",
        actorId: null,
        reason: "Me enfermé",
        idempotencyKey: "77777777-7777-4777-8777-777777777777",
      }),
    );
    expect(h.sendSchedulingMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONV, senderUserId: null }),
    );
  });

  it("does not resend confirmation for an already-cancelled replay", async () => {
    h.cancelAppointment.mockResolvedValue({
      ok: true,
      appointmentId: APPT,
      status: "cancelled",
      alreadyCancelled: true,
      cancelledAt: NOW.toISOString(),
    });
    const result = await portalCancelAppointment(
      dbFrom(tables()),
      tokenFor(),
      {},
      { now: NOW, env: ENV, hasModule: async () => true },
    );
    expect(result.ok).toBe(true);
    expect(h.sendSchedulingMessage).not.toHaveBeenCalled();
  });
});
