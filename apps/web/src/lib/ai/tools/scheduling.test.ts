import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

const h = vi.hoisted(() => ({
  hasModule: vi.fn(),
  incrementUsage: vi.fn(),
  createHold: vi.fn(),
  bookAppointment: vi.fn(),
  rescheduleAppointment: vi.fn(),
  cancelAppointment: vi.fn(),
  getAvailability: vi.fn(),
  listMyAppointments: vi.fn(),
  listSchedulingServices: vi.fn(),
  getSchedulingService: vi.fn(),
  listSchedulingStaff: vi.fn(),
  getSchedulingStaff: vi.fn(),
  getSchedulingSettings: vi.fn(),
  sendMessageToConversation: vi.fn(),
}));

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: h.hasModule,
}));
vi.mock("@/lib/billing/usage", () => ({
  incrementUsage: h.incrementUsage,
}));
vi.mock("@/lib/scheduling/booking", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/booking")>();
  return {
    ...actual,
    createHold: h.createHold,
    bookAppointment: h.bookAppointment,
    rescheduleAppointment: h.rescheduleAppointment,
    cancelAppointment: h.cancelAppointment,
    getAvailability: h.getAvailability,
    listMyAppointments: h.listMyAppointments,
  };
});
vi.mock("@/lib/scheduling/services", () => ({
  listSchedulingServices: h.listSchedulingServices,
  getSchedulingService: h.getSchedulingService,
}));
vi.mock("@/lib/scheduling/staff", () => ({
  listSchedulingStaff: h.listSchedulingStaff,
  getSchedulingStaff: h.getSchedulingStaff,
}));
vi.mock("@/lib/scheduling/settings", () => ({
  getSchedulingSettings: h.getSchedulingSettings,
}));
vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: h.sendMessageToConversation,
}));

import {
  SCHEDULING_TOOLS,
  SCHEDULING_TOOL_NAMES,
  executeSchedulingTool,
  loadSchedulingContext,
  type SchedulingToolDeps,
} from "./scheduling";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const SERVICE = "33333333-3333-4333-8333-333333333333";
const SERVICE_2 = "33333333-3333-4333-8333-333333333334";
const STAFF = "44444444-4444-4444-8444-444444444444";
const APPT = "55555555-5555-4555-8555-555555555555";
const CONV = "66666666-6666-4666-8666-666666666666";
const USER = "77777777-7777-4777-8777-777777777777";
const NOW = new Date("2026-12-18T19:30:00.000Z"); // 14:30 Bogota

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
  cancellation_policy_text: "Cancela con al menos 2 horas de anticipación.",
  portal_enabled: true,
  auto_confirm: true,
};

const SERVICE_ROW = {
  id: SERVICE,
  account_id: ACCOUNT,
  name: "Corte de cabello",
  description: null,
  duration_min: 45,
  buffer_before_min: 0,
  buffer_after_min: 0,
  price_cents: 5_000_000,
  active: true,
  location_mode: "in_person",
  location_text: "Calle 10 # 20-30",
  color: null,
  sort_order: 0,
  capacity: 1,
  deposit_required: false,
  deposit_type: "fixed" as const,
  deposit_value: null,
  created_by: null,
};

const STAFF_ROW = {
  id: STAFF,
  account_id: ACCOUNT,
  user_id: null,
  name: "Ana Gómez",
  title: null,
  timezone: "America/Bogota",
  color: null,
  active: true,
  sort_order: 0,
};

function makeDb(state: {
  serviceStaffRows?: unknown[];
  serviceStaffError?: { code?: string } | null;
  appointment?: Record<string, unknown> | null;
  appointmentError?: { code?: string } | null;
} = {}): SupabaseClient {
  return {
    from: (table: string) => {
      if (table === "scheduling_service_staff") {
        return {
          select: () => ({
            eq: async () => ({
              data: state.serviceStaffRows ?? [
                { service_id: SERVICE, staff_id: STAFF },
                { service_id: SERVICE_2, staff_id: STAFF },
              ],
              error: state.serviceStaffError ?? null,
            }),
          }),
        };
      }
      if (table === "appointments") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({
            data: state.appointment ?? null,
            error: state.appointmentError ?? null,
          }),
        };
        return chain;
      }
      throw new Error(`unexpected table ${table}`);
    },
  } as unknown as SupabaseClient;
}

function makeDeps(
  overrides: Partial<SchedulingToolDeps> = {},
  state: Parameters<typeof makeDb>[0] = {},
): SchedulingToolDeps {
  return {
    db: makeDb(state),
    accountId: ACCOUNT,
    conversationId: CONV,
    contactId: CONTACT,
    senderUserId: USER,
    inboundMessageId: "wamid.inbound-1",
    now: NOW,
    ...overrides,
  };
}

const BOOK_OK = {
  ok: true as const,
  appointmentId: APPT,
  status: "confirmed" as const,
  expiresAt: null,
  startsAt: "2026-12-19T14:00:00.000Z", // 09:00 Bogota
  endsAt: "2026-12-19T14:45:00.000Z",
  timezone: "America/Bogota",
  serviceId: SERVICE,
  staffId: STAFF,
  priceCents: 5_000_000,
  depositAmountCents: null,
  depositPaymentLinkId: null,
};

const OWNED_APPT = {
  id: APPT,
  account_id: ACCOUNT,
  contact_id: CONTACT,
  service_id: SERVICE,
  staff_id: STAFF,
  starts_at: "2026-12-19T14:00:00.000Z",
  ends_at: "2026-12-19T14:45:00.000Z",
  timezone: "America/Bogota",
  status: "confirmed",
  price_cents: 5_000_000,
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  __setFeatureFlagForTests("scheduling_enabled", true);
  h.hasModule.mockResolvedValue(true);
  h.incrementUsage.mockResolvedValue(undefined);
  h.listSchedulingServices.mockResolvedValue([
    SERVICE_ROW,
    { ...SERVICE_ROW, id: SERVICE_2, name: "Inactivo", active: false },
  ]);
  h.getSchedulingService.mockResolvedValue(SERVICE_ROW);
  h.listSchedulingStaff.mockResolvedValue([STAFF_ROW]);
  h.getSchedulingStaff.mockResolvedValue(STAFF_ROW);
  h.getSchedulingSettings.mockResolvedValue(SETTINGS);
  h.createHold.mockResolvedValue({
    ok: true,
    appointmentId: APPT,
    expiresAt: "2026-12-18T19:40:00.000Z",
  });
  h.bookAppointment.mockResolvedValue(BOOK_OK);
  h.rescheduleAppointment.mockResolvedValue({
    ok: true,
    appointmentId: APPT,
    startsAt: "2026-12-20T15:00:00.000Z",
    endsAt: "2026-12-20T15:45:00.000Z",
    staffId: STAFF,
    timezone: "America/Bogota",
    rescheduleCount: 1,
  });
  h.cancelAppointment.mockResolvedValue({
    ok: true,
    appointmentId: APPT,
    status: "cancelled",
    alreadyCancelled: false,
    cancelledAt: "2026-12-18T19:30:00.000Z",
  });
  h.getAvailability.mockResolvedValue({
    ok: true,
    timezone: "America/Bogota",
    truncated: false,
    total: 1,
    slots: [
      {
        starts_at: "2026-12-19T14:00:00.000Z",
        ends_at: "2026-12-19T14:45:00.000Z",
        start_local: "2026-12-19 09:00",
        local_date: "2026-12-19",
        local_time: "09:00",
        timezone: "America/Bogota",
        staff_id: STAFF,
        staff_name: "Ana Gómez",
      },
    ],
  });
  h.listMyAppointments.mockResolvedValue({
    ok: true,
    appointments: [
      {
        appointment_id: APPT,
        servicio: "Corte de cabello",
        staff_name: "Ana Gómez",
        starts_at: "2026-12-19T14:00:00.000Z",
        ends_at: "2026-12-19T14:45:00.000Z",
        inicio_local: "2026-12-19 09:00",
        timezone: "America/Bogota",
        status: "confirmed",
        duracion_min: 45,
        price_cents: 5_000_000,
        puede_cancelar: true,
        puede_reagendar: true,
      },
    ],
  });
  h.sendMessageToConversation.mockResolvedValue({
    messageId: "msg-1",
    whatsappMessageId: "wamid.out-1",
  });
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("SCHEDULING_TOOLS — definiciones", () => {
  it("expone exactamente las 7 tools con sus schemas y required", () => {
    expect(SCHEDULING_TOOLS.map((t) => t.name)).toEqual([
      ...SCHEDULING_TOOL_NAMES,
    ]);
    expect(SCHEDULING_TOOL_NAMES).toEqual([
      "list_services",
      "get_availability",
      "create_appointment_hold",
      "book_appointment",
      "reschedule_appointment",
      "cancel_appointment",
      "list_my_appointments",
    ]);
    const byName = Object.fromEntries(
      SCHEDULING_TOOLS.map((t) => [t.name, t]),
    );
    expect(byName.list_services.parameters).toMatchObject({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    expect(byName.get_availability.parameters.required).toEqual([
      "service_id",
      "date",
    ]);
    expect(byName.get_availability.parameters.additionalProperties).toBe(false);
    expect(byName.create_appointment_hold.parameters.required).toEqual([
      "service_id",
      "staff_id",
      "starts_at",
    ]);
    expect(byName.book_appointment.parameters.required).toEqual([
      "service_id",
      "staff_id",
      "starts_at",
      "confirmed",
    ]);
    expect(
      byName.book_appointment.parameters.properties.notes.maxLength,
    ).toBe(500);
    expect(byName.reschedule_appointment.parameters.required).toEqual([
      "appointment_id",
      "new_starts_at",
      "confirmed",
    ]);
    expect(byName.cancel_appointment.parameters.required).toEqual([
      "appointment_id",
    ]);
    expect(
      byName.cancel_appointment.parameters.properties.reason.maxLength,
    ).toBe(200);
    expect(byName.list_my_appointments.parameters).toMatchObject({
      properties: {},
      additionalProperties: false,
    });
  });
});

describe("executeSchedulingTool — gating fail-closed + turno obsoleto", () => {
  it("rechaza tool desconocida sin tocar DB/módulo", async () => {
    const res = await executeSchedulingTool(makeDeps(), "delete_everything", {});
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/no existe/i);
    expect(h.hasModule).not.toHaveBeenCalled();
  });

  it("sin módulo scheduling → error ES y cero llamadas de dominio", async () => {
    h.hasModule.mockResolvedValue(false);
    const res = await executeSchedulingTool(makeDeps(), "list_services", {});
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/no está habilitada/i);
    expect(h.hasModule).toHaveBeenCalledWith(ACCOUNT, "scheduling");
    expect(h.listSchedulingServices).not.toHaveBeenCalled();
    expect(h.bookAppointment).not.toHaveBeenCalled();
  });

  it("hasModule que lanza → fail-closed", async () => {
    h.hasModule.mockRejectedValue(new Error("billing down"));
    const res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "2026-12-19T14:00:00.000Z",
      confirmed: true,
    });
    expect(res).toMatchObject({ ok: false });
    expect(h.bookAppointment).not.toHaveBeenCalled();
  });

  it("kill switch global scheduling_enabled=false → error ES sin consultar hasModule", async () => {
    __setFeatureFlagForTests("scheduling_enabled", false);
    const res = await executeSchedulingTool(makeDeps(), "list_services", {});
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/no está habilitada/i);
    expect(h.hasModule).not.toHaveBeenCalled();
    expect(h.listSchedulingServices).not.toHaveBeenCalled();
  });

  it("re-valida el módulo en CADA ejecución", async () => {
    const deps = makeDeps();
    await executeSchedulingTool(deps, "list_services", {});
    await executeSchedulingTool(deps, "list_my_appointments", {});
    expect(h.hasModule).toHaveBeenCalledTimes(2);
  });

  it("turno obsoleto → error ES sin lecturas/escrituras/envíos", async () => {
    for (const [name, args] of [
      ["list_services", {}],
      ["get_availability", { service_id: SERVICE, date: "2026-12-19" }],
      [
        "create_appointment_hold",
        { service_id: SERVICE, staff_id: STAFF, starts_at: "2026-12-19T14:00:00.000Z" },
      ],
      [
        "book_appointment",
        {
          service_id: SERVICE,
          staff_id: STAFF,
          starts_at: "2026-12-19T14:00:00.000Z",
          confirmed: true,
        },
      ],
      [
        "reschedule_appointment",
        { appointment_id: APPT, new_starts_at: "2026-12-20T15:00:00.000Z", confirmed: true },
      ],
      ["cancel_appointment", { appointment_id: APPT }],
      ["list_my_appointments", {}],
    ] as const) {
      h.getAvailability.mockClear();
      h.createHold.mockClear();
      h.bookAppointment.mockClear();
      h.rescheduleAppointment.mockClear();
      h.cancelAppointment.mockClear();
      h.listMyAppointments.mockClear();
      h.sendMessageToConversation.mockClear();
      const res = await executeSchedulingTool(
        makeDeps({ hasNewerInbound: async () => true }),
        name,
        args as Record<string, unknown>,
      );
      expect(res).toMatchObject({ ok: false });
      expect(String((res as { error: string }).error)).toMatch(/obsoleto/i);
      expect(h.getAvailability).not.toHaveBeenCalled();
      expect(h.createHold).not.toHaveBeenCalled();
      expect(h.bookAppointment).not.toHaveBeenCalled();
      expect(h.rescheduleAppointment).not.toHaveBeenCalled();
      expect(h.cancelAppointment).not.toHaveBeenCalled();
      expect(h.listMyAppointments).not.toHaveBeenCalled();
      expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    }
  });

  it("hasNewerInbound que lanza → fail-open con warn (no bloquea la acción)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await executeSchedulingTool(
      makeDeps({
        hasNewerInbound: async () => {
          throw new Error("db down");
        },
      }),
      "list_services",
      {},
    );
    expect(res).toMatchObject({ ok: true });
    expect(warn).toHaveBeenCalled();
  });
});

describe("loadSchedulingContext — chequeo barato de configuración", () => {
  it("devuelve timezone + fecha/hora local cuando hay servicio activo y settings", async () => {
    const ctx = await loadSchedulingContext(
      makeDb(),
      ACCOUNT,
      NOW,
    );
    expect(ctx).toEqual({
      timezone: "America/Bogota",
      nowContext:
        "Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)",
      configured: true,
    });
  });

  it("sin servicios activos → null", async () => {
    h.listSchedulingServices.mockResolvedValue([]);
    await expect(loadSchedulingContext(makeDb(), ACCOUNT, NOW)).resolves.toBeNull();
  });

  it("error de DB al listar servicios/settings → null fail-closed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.listSchedulingServices.mockRejectedValue(new Error("db down"));
    await expect(loadSchedulingContext(makeDb(), ACCOUNT, NOW)).resolves.toBeNull();
    expect(log).toHaveBeenCalled();
  });
});

describe("list_services", () => {
  it("devuelve solo activos con staff activo asignado, con formato COP y modalidad", async () => {
    const deps = makeDeps();
    expect(deps.hasNewerInbound).toBeUndefined();
    const res = await executeSchedulingTool(deps, "list_services", {});
    expect(res).toEqual({
      ok: true,
      servicios: [
        {
          id: SERVICE,
          nombre: "Corte de cabello",
          duracion_min: 45,
          precio_cop: 50_000,
          precio_label: expect.stringMatching(/50[.,]?000/),
          modalidad: "presencial",
          ubicacion: "Calle 10 # 20-30",
          requiere_abono: false,
        },
      ],
    });
    expect(h.listSchedulingServices).toHaveBeenCalledWith(deps.db, ACCOUNT, {
      activeOnly: true,
    });
  });

  it("servicio sin staff activo asignado se excluye y precio null omite label", async () => {
    h.listSchedulingServices.mockResolvedValue([
      { ...SERVICE_ROW, price_cents: null, location_text: null },
      { ...SERVICE_ROW, id: SERVICE_2, name: "Sin equipo" },
    ]);
    const res = await executeSchedulingTool(
      makeDeps({}, { serviceStaffRows: [{ service_id: SERVICE, staff_id: STAFF }] }),
      "list_services",
      {},
    );
    expect(res).toMatchObject({ ok: true });
    const servicios = (res as unknown as { servicios: Array<Record<string, unknown>> }).servicios;
    expect(servicios).toHaveLength(1);
    expect(servicios[0]).toMatchObject({
      id: SERVICE,
      precio_cop: null,
      requiere_abono: false,
    });
    expect(servicios[0].precio_label).toBeUndefined();
    expect(servicios[0].ubicacion).toBeUndefined();
  });

  it("marca requiere_abono cuando el servicio exige depósito", async () => {
    h.listSchedulingServices.mockResolvedValue([
      {
        ...SERVICE_ROW,
        deposit_required: true,
        deposit_type: "percent",
        deposit_value: 20,
      },
    ]);
    const res = await executeSchedulingTool(makeDeps(), "list_services", {});
    const servicios = (
      res as unknown as { servicios: Array<Record<string, unknown>> }
    ).servicios;
    expect(servicios[0]?.requiere_abono).toBe(true);
  });

  it("error de DB en assignments → {ok:false} ES sin throw", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await executeSchedulingTool(
      makeDeps({}, { serviceStaffError: { code: "08006" } }),
      "list_services",
      {},
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/No se pudieron cargar/i);
    log.mockRestore();
  });
});

describe("get_availability", () => {
  it("happy path: valida UUID/fecha, limita 20 slots/7 días y devuelve shape del design", async () => {
    const deps = makeDeps();
    const res = await executeSchedulingTool(deps, "get_availability", {
      service_id: SERVICE,
      date: "2026-12-19",
      to_date: "2026-12-25",
    });
    expect(h.getAvailability).toHaveBeenCalledWith(deps.db, {
      accountId: ACCOUNT,
      serviceId: SERVICE,
      date: "2026-12-19",
      toDate: "2026-12-25",
      now: NOW,
      maxRangeDays: 7,
      maxSlots: 20,
    });
    expect(res).toEqual({
      ok: true,
      timezone: "America/Bogota",
      fecha_actual: "2026-12-18 14:30 viernes",
      slots: [
        {
          starts_at: "2026-12-19T14:00:00.000Z",
          start_local: "2026-12-19 09:00",
          local_date: "2026-12-19",
          local_time: "09:00",
          staff_id: STAFF,
          staff_name: "Ana Gómez",
        },
      ],
      truncated: false,
      total_mostrados: 1,
    });
  });

  it.each([
    ["service_id inválido", { service_id: "nope", date: "2026-12-19" }, /service_id/i],
    ["fecha inválida", { service_id: SERVICE, date: "2026-13-40" }, /fecha/i],
    ["to_date inválida", { service_id: SERVICE, date: "2026-12-19", to_date: "x" }, /to_date/i],
    [
      "rango > 7 días",
      { service_id: SERVICE, date: "2026-12-19", to_date: "2026-12-26" },
      /7 días/i,
    ],
    [
      "rango invertido",
      { service_id: SERVICE, date: "2026-12-19", to_date: "2026-12-18" },
      /rango/i,
    ],
    [
      "staff_id inválido",
      { service_id: SERVICE, date: "2026-12-19", staff_id: "nope" },
      /staff_id/i,
    ],
  ])("args inválidos (%s) → {ok:false} ES sin consultar disponibilidad", async (_l, args, pattern) => {
    const res = await executeSchedulingTool(
      makeDeps(),
      "get_availability",
      args as Record<string, unknown>,
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(pattern);
    expect(h.getAvailability).not.toHaveBeenCalled();
  });

  it("errores del motor (service_not_found/date_in_past/calendar_unavailable) → ES accionable", async () => {
    h.getAvailability.mockResolvedValue({
      ok: false,
      error_code: "service_not_found",
      error: "El servicio no existe o no está disponible.",
    });
    let res = await executeSchedulingTool(makeDeps(), "get_availability", {
      service_id: SERVICE,
      date: "2026-12-19",
    });
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/list_services/i);

    h.getAvailability.mockResolvedValue({
      ok: false,
      error_code: "date_in_past",
      error: "No se puede consultar disponibilidad en fechas pasadas.",
    });
    res = await executeSchedulingTool(makeDeps(), "get_availability", {
      service_id: SERVICE,
      date: "2026-12-01",
    });
    expect(String((res as { error: string }).error)).toMatch(/pasadas/i);

    h.getAvailability.mockResolvedValue({
      ok: false,
      error_code: "calendar_unavailable",
      error: "La agenda externa no está disponible.",
    });
    res = await executeSchedulingTool(makeDeps(), "get_availability", {
      service_id: SERVICE,
      date: "2026-12-19",
    });
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/agenda externa/i);
  });

  it("sin slots devuelve ok:true con slots vacío (el modelo no inventa)", async () => {
    h.getAvailability.mockResolvedValue({
      ok: true,
      timezone: "America/Bogota",
      truncated: false,
      total: 0,
      slots: [],
    });
    const res = await executeSchedulingTool(makeDeps(), "get_availability", {
      service_id: SERVICE,
      date: "2026-12-19",
    });
    expect(res).toMatchObject({
      ok: true,
      slots: [],
      truncated: false,
      total_mostrados: 0,
    });
  });
});

describe("create_appointment_hold", () => {
  it("happy path: naive timestamp se interpreta en tz del negocio, idempotencia determinística y shape", async () => {
    const deps = makeDeps();
    const res = await executeSchedulingTool(deps, "create_appointment_hold", {
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "2026-12-19 09:00",
    });
    expect(h.createHold).toHaveBeenCalledWith(deps.db, {
      accountId: ACCOUNT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-19T14:00:00.000Z",
      contactId: CONTACT,
      conversationId: CONV,
      source: "ai",
      idempotencyKey: expect.stringMatching(UUID_RE),
      now: NOW,
    });
    expect(res).toEqual({
      ok: true,
      hold_id: APPT,
      expires_at: "2026-12-18T19:40:00.000Z",
      expires_at_local: "2026-12-18 14:40",
      duracion_min: 45,
      servicio: "Corte de cabello",
      staff_name: "Ana Gómez",
      inicio_local: "2026-12-19 09:00",
      timezone: "America/Bogota",
    });
  });

  it("mismo wamid+args → mismo idempotencyKey; args/wamid distintos → distinto", async () => {
    const deps = makeDeps();
    const args = {
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "2026-12-19T14:00:00.000Z",
    };
    await executeSchedulingTool(deps, "create_appointment_hold", args);
    await executeSchedulingTool(deps, "create_appointment_hold", args);
    const keys = h.createHold.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(UUID_RE);

    await executeSchedulingTool({ ...deps, inboundMessageId: "wamid.2" }, "create_appointment_hold", args);
    await executeSchedulingTool(deps, "create_appointment_hold", {
      ...args,
      starts_at: "2026-12-19T15:00:00.000Z",
    });
    const allKeys = h.createHold.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(new Set(allKeys.slice(2)).size).toBe(2);
    expect(allKeys.slice(2)).not.toContain(keys[0]);
  });

  it("error slot_taken → {ok:false} ES accionable y sin llamar confirmación", async () => {
    h.createHold.mockResolvedValue({
      ok: false,
      errorCode: "slot_taken",
      error: "Ese horario acaba de ocuparse; consulta otras opciones disponibles.",
    });
    const res = await executeSchedulingTool(makeDeps(), "create_appointment_hold", {
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "2026-12-19T14:00:00.000Z",
    });
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/acaba de ocuparse/i);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("args inválidos (UUID/hora) → {ok:false} ES sin llamar core", async () => {
    let res = await executeSchedulingTool(makeDeps(), "create_appointment_hold", {
      service_id: "bad",
      staff_id: STAFF,
      starts_at: "2026-12-19T14:00:00.000Z",
    });
    expect(res).toMatchObject({ ok: false });
    res = await executeSchedulingTool(makeDeps(), "create_appointment_hold", {
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "not-a-date",
    });
    expect(res).toMatchObject({ ok: false });
    expect(h.createHold).not.toHaveBeenCalled();
  });
});

describe("book_appointment", () => {
  const validArgs = {
    service_id: SERVICE,
    staff_id: STAFF,
    starts_at: "2026-12-19T14:00:00.000Z",
    confirmed: true,
  };

  it.each([
    ["ausente", { service_id: SERVICE, staff_id: STAFF, starts_at: "2026-12-19T14:00:00.000Z" }],
    ["false", { ...{ service_id: SERVICE, staff_id: STAFF, starts_at: "2026-12-19T14:00:00.000Z" }, confirmed: false }],
    ["string", { ...{ service_id: SERVICE, staff_id: STAFF, starts_at: "2026-12-19T14:00:00.000Z" }, confirmed: "true" }],
  ])("confirmed %s → error ES exacto y NO crea cita", async (_l, args) => {
    const res = await executeSchedulingTool(
      makeDeps(),
      "book_appointment",
      args as Record<string, unknown>,
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toContain(
      "Antes de agendar debes mostrar al cliente el resumen (servicio, fecha, hora y valor) y obtener su confirmación; luego llama de nuevo con confirmed:true.",
    );
    expect(h.bookAppointment).not.toHaveBeenCalled();
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("happy path: crea cita source ai con contactId del turno, envía confirmación canónica y devuelve resumen", async () => {
    const deps = makeDeps();
    const res = await executeSchedulingTool(deps, "book_appointment", {
      ...validArgs,
      notes: "  Llega 5 min antes  ",
      hold_id: APPT,
    });
    expect(h.bookAppointment).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        accountId: ACCOUNT,
        contactId: CONTACT,
        conversationId: CONV,
        serviceId: SERVICE,
        staffId: STAFF,
        startsAt: "2026-12-19T14:00:00.000Z",
        holdId: APPT,
        source: "ai",
        notes: "Llega 5 min antes",
        idempotencyKey: expect.stringMatching(UUID_RE),
        now: NOW,
      }),
    );
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    const sendArgs = h.sendMessageToConversation.mock.calls[0][2] as {
      conversationId: string;
      messageType: string;
      contentText: string;
      senderId: string;
      bypassConversationQuota?: boolean;
    };
    expect(sendArgs).toMatchObject({
      conversationId: CONV,
      messageType: "text",
      senderId: USER,
      bypassConversationQuota: false,
    });
    expect(sendArgs.contentText).toContain("Corte de cabello");
    expect(sendArgs.contentText).toContain("Ana Gómez");
    expect(sendArgs.contentText).toContain("2026-12-19 09:00");
    expect(sendArgs.contentText).toContain("America/Bogota");
    expect(sendArgs.contentText).toContain("Cancela con al menos 2 horas");
    expect(sendArgs.contentText).toContain("50");
    expect(res).toMatchObject({
      ok: true,
      appointment_id: APPT,
      status: "confirmed",
      servicio: "Corte de cabello",
      staff_name: "Ana Gómez",
      starts_at: "2026-12-19T14:00:00.000Z",
      inicio_local: "2026-12-19 09:00",
      timezone: "America/Bogota",
      duracion_min: 45,
      confirmation_sent: true,
    });
    expect(String((res as unknown as { resumen: string }).resumen)).toBe(sendArgs.contentText);
    expect(h.incrementUsage).toHaveBeenCalledWith(deps.db, ACCOUNT, "appointments");
  });

  it("incluye link firmado al portal en la confirmación cuando está habilitado y configurado", async () => {
    const deps = makeDeps({
      env: {
        SCHEDULING_PORTAL_SECRET:
          "test-portal-secret-0123456789abcdef0123456789abcdef",
        NEXT_PUBLIC_SITE_URL: "https://chatteo.test",
      } as unknown as NodeJS.ProcessEnv,
    });
    const res = await executeSchedulingTool(deps, "book_appointment", {
      ...validArgs,
    });
    expect(res).toMatchObject({ ok: true });
    const sendArgs = h.sendMessageToConversation.mock.calls[0][2] as {
      contentText: string;
    };
    expect(sendArgs.contentText).toMatch(
      /Gestiona tu cita: https:\/\/chatteo\.test\/b\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
    );
    expect((res as unknown as { portal_url?: string }).portal_url).toBe(
      sendArgs.contentText
        .split("Gestiona tu cita: ")[1]
        ?.split("\n")[0],
    );
  });

  it("no incluye link al portal si falta el secret (fail-closed)", async () => {
    const deps = makeDeps({
      env: {
        NEXT_PUBLIC_SITE_URL: "https://chatteo.test",
      } as unknown as NodeJS.ProcessEnv,
    });
    const res = await executeSchedulingTool(deps, "book_appointment", {
      ...validArgs,
    });
    const sendArgs = h.sendMessageToConversation.mock.calls[0][2] as {
      contentText: string;
    };
    expect(sendArgs.contentText).not.toContain("Gestiona tu cita");
    expect((res as unknown as { portal_url?: string }).portal_url).toBeUndefined();
  });

  it("PHI: notas nunca salen en resultado, confirmación ni logs", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const secretNote = "Paciente diabético con alergia a penicilina";
    const res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      notes: secretNote,
    });
    expect(JSON.stringify(res)).not.toContain(secretNote);
    expect(JSON.stringify(h.sendMessageToConversation.mock.calls)).not.toContain(
      secretNote,
    );
    const allLogs = [...errorLog.mock.calls, ...warnLog.mock.calls, ...logSpy.mock.calls]
      .map((c) => c.map(String).join(" "))
      .join("\n");
    expect(allLogs).not.toContain(secretNote);
    expect(h.bookAppointment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ notes: secretNote }),
    );
  });

  it("notas > 500 o no-string → error ES sin crear cita", async () => {
    let res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      notes: "x".repeat(501),
    });
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/500 caracteres/i);
    res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      notes: 123,
    });
    expect(res).toMatchObject({ ok: false });
    expect(h.bookAppointment).not.toHaveBeenCalled();
  });

  it("fallo de envío Meta no revierte la cita: ok:true + confirmation_sent:false", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.sendMessageToConversation.mockRejectedValue(
      Object.assign(new Error("meta down"), { code: "meta_error" }),
    );
    const res = await executeSchedulingTool(makeDeps(), "book_appointment", validArgs);
    expect(res).toMatchObject({
      ok: true,
      appointment_id: APPT,
      confirmation_sent: false,
    });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("replay mismo wamid+args: misma idempotencyKey, no reenvía WhatsApp ni duplica metering", async () => {
    const deps = makeDeps();
    await executeSchedulingTool(deps, "book_appointment", validArgs);
    await executeSchedulingTool(deps, "book_appointment", validArgs);
    const calls = h.bookAppointment.mock.calls.map(
      (c) => c[1] as { idempotencyKey: string },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].idempotencyKey).toBe(calls[1].idempotencyKey);
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    expect(h.incrementUsage).toHaveBeenCalledTimes(1);
  });

  it("pending_payment: devuelve payment_required/expiración, envía confirmación de abono y no mide appointments", async () => {
    h.bookAppointment.mockResolvedValue({
      ...BOOK_OK,
      status: "pending_payment",
      expiresAt: "2026-12-18T20:00:00.000Z",
      depositAmountCents: 2_000_000,
      depositPaymentLinkId: "99999999-9999-4999-8999-999999999999",
    });
    const deps = makeDeps();
    const res = await executeSchedulingTool(deps, "book_appointment", validArgs);
    expect(res).toMatchObject({
      ok: true,
      appointment_id: APPT,
      status: "pending_payment",
      payment_required: true,
      expira_pago_en: "2026-12-18T20:00:00.000Z",
      confirmation_sent: true,
    });
    const sendArgs = h.sendMessageToConversation.mock.calls[0][2] as {
      contentText: string;
    };
    expect(sendArgs.contentText).toContain("pendiente de pago");
    expect(sendArgs.contentText).toContain("Para confirmar tu cita paga el abono.");
    expect(sendArgs.contentText).toContain("20.000");
    expect(h.incrementUsage).not.toHaveBeenCalled();
  });

  it("deposit_unavailable / deposit_link_failed → error ES sin afirmar cita", async () => {
    for (const code of ["deposit_unavailable", "deposit_link_failed"] as const) {
      h.bookAppointment.mockResolvedValue({
        ok: false,
        errorCode: code,
        error: "x",
      });
      const res = await executeSchedulingTool(
        makeDeps(),
        "book_appointment",
        validArgs,
      );
      expect(res).toMatchObject({ ok: false });
      expect(String((res as { error: string }).error)).toMatch(
        /No afirmes que la cita quedó agendada/,
      );
    }
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("error del RPC hold_expired/slot_taken → ES accionable sin confirmación", async () => {
    h.bookAppointment.mockResolvedValue({
      ok: false,
      errorCode: "hold_expired",
      error: "El bloqueo temporal expiró; consulta nuevamente la disponibilidad.",
    });
    let res = await executeSchedulingTool(makeDeps(), "book_appointment", validArgs);
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/expiró/i);
    expect(String((res as { error: string }).error)).toMatch(/get_availability/);
    h.bookAppointment.mockResolvedValue({
      ok: false,
      errorCode: "slot_taken",
      error: "Ese horario acaba de ocuparse; consulta otras opciones disponibles.",
    });
    res = await executeSchedulingTool(makeDeps(), "book_appointment", validArgs);
    expect(String((res as { error: string }).error)).toMatch(/acaba de ocuparse/i);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("validación de hold_id/args inválidos → {ok:false} ES sin tocar el RPC", async () => {
    let res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      hold_id: "nope",
    });
    expect(res).toMatchObject({ ok: false });
    res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      service_id: "nope",
    });
    expect(res).toMatchObject({ ok: false });
    res = await executeSchedulingTool(makeDeps(), "book_appointment", {
      ...validArgs,
      starts_at: "basura",
    });
    expect(res).toMatchObject({ ok: false });
    expect(h.bookAppointment).not.toHaveBeenCalled();
  });
});

describe("reschedule_appointment", () => {
  const validArgs = {
    appointment_id: APPT,
    new_starts_at: "2026-12-20 10:00",
    confirmed: true,
  };

  it("confirmed !== true → error ES sin RPC", async () => {
    const res = await executeSchedulingTool(makeDeps(), "reschedule_appointment", {
      ...validArgs,
      confirmed: false,
    });
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(
      /Antes de reagendar debes mostrar al cliente/i,
    );
    expect(h.rescheduleAppointment).not.toHaveBeenCalled();
  });

  it("cita de otro contacto/cuenta → error genérico ES sin fuga y sin RPC", async () => {
    let res = await executeSchedulingTool(
      makeDeps({}, { appointment: { ...OWNED_APPT, contact_id: "99999999-9999-4999-8999-999999999999" } }),
      "reschedule_appointment",
      validArgs,
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(
      /no existe o no pertenece a este contacto/i,
    );
    expect(h.rescheduleAppointment).not.toHaveBeenCalled();

    res = await executeSchedulingTool(
      makeDeps({}, { appointment: null }),
      "reschedule_appointment",
      validArgs,
    );
    expect(res).toMatchObject({ ok: false });
    expect(h.rescheduleAppointment).not.toHaveBeenCalled();
  });

  it("happy path: valida pertenencia, reagenda como ai, envía confirmación y devuelve shape", async () => {
    const deps = makeDeps({}, { appointment: OWNED_APPT });
    const res = await executeSchedulingTool(deps, "reschedule_appointment", validArgs);
    expect(h.rescheduleAppointment).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: "2026-12-20T15:00:00.000Z",
        actorType: "ai",
        actorId: USER,
        idempotencyKey: expect.stringMatching(UUID_RE),
        now: NOW,
      }),
    );
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    const text = (h.sendMessageToConversation.mock.calls[0][2] as { contentText: string })
      .contentText;
    expect(text).toContain("reagendada");
    expect(text).toContain("2026-12-20 10:00");
    expect(text).toContain("2026-12-19 09:00");
    expect(res).toMatchObject({
      ok: true,
      appointment_id: APPT,
      servicio: "Corte de cabello",
      staff_name: "Ana Gómez",
      inicio_anterior_local: "2026-12-19 09:00",
      inicio_nuevo_local: "2026-12-20 10:00",
      starts_at: "2026-12-20T15:00:00.000Z",
      timezone: "America/Bogota",
      confirmation_sent: true,
    });
    expect(String((res as unknown as { resumen: string }).resumen)).toBe(text);
  });

  it("policy_window → ES explica política y sugiere negocio/handoff", async () => {
    h.rescheduleAppointment.mockResolvedValue({
      ok: false,
      errorCode: "policy_window",
      error: "La cita está dentro de la ventana de política y ya no se puede modificar por este canal; comunícate con el negocio.",
    });
    const res = await executeSchedulingTool(
      makeDeps({}, { appointment: OWNED_APPT }),
      "reschedule_appointment",
      validArgs,
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/política/i);
    expect(String((res as { error: string }).error)).toMatch(/equipo|negocio/i);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("replay mismo wamid+args no reenvía WhatsApp", async () => {
    const deps = makeDeps({}, { appointment: OWNED_APPT });
    await executeSchedulingTool(deps, "reschedule_appointment", validArgs);
    await executeSchedulingTool(deps, "reschedule_appointment", validArgs);
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    const keys = h.rescheduleAppointment.mock.calls.map(
      (c) => (c[1] as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys[0]).toBe(keys[1]);
  });
});

describe("cancel_appointment", () => {
  it("happy path: valida pertenencia, cancela como ai, envía confirmación y devuelve política", async () => {
    const deps = makeDeps({}, { appointment: OWNED_APPT });
    const res = await executeSchedulingTool(deps, "cancel_appointment", {
      appointment_id: APPT,
      reason: "Viaje",
    });
    expect(h.cancelAppointment).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({
        accountId: ACCOUNT,
        appointmentId: APPT,
        actorType: "ai",
        actorId: USER,
        reason: "Viaje",
        idempotencyKey: expect.stringMatching(UUID_RE),
        now: NOW,
      }),
    );
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(1);
    const text = (h.sendMessageToConversation.mock.calls[0][2] as { contentText: string })
      .contentText;
    expect(text).toContain("cancelada");
    expect(text).toContain("Corte de cabello");
    expect(text).not.toContain("Viaje");
    expect(res).toMatchObject({
      ok: true,
      appointment_id: APPT,
      status: "cancelled",
      servicio: "Corte de cabello",
      inicio_local: "2026-12-19 09:00",
      politica_aplicada: "Cancela con al menos 2 horas de anticipación.",
      politiza_aplicada: "Cancela con al menos 2 horas de anticipación.",
      confirmation_sent: true,
    });
  });

  it("alreadyCancelled → ok:true sin reenviar confirmación", async () => {
    h.cancelAppointment.mockResolvedValue({
      ok: true,
      appointmentId: APPT,
      status: "cancelled",
      alreadyCancelled: true,
      cancelledAt: "2026-12-18T19:00:00.000Z",
    });
    const res = await executeSchedulingTool(
      makeDeps({}, { appointment: OWNED_APPT }),
      "cancel_appointment",
      { appointment_id: APPT },
    );
    expect(res).toMatchObject({
      ok: true,
      status: "cancelled",
      confirmation_sent: false,
    });
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("cita de otro contacto → error genérico ES sin RPC", async () => {
    const res = await executeSchedulingTool(
      makeDeps({}, { appointment: { ...OWNED_APPT, contact_id: "99999999-9999-4999-8999-999999999999" } }),
      "cancel_appointment",
      { appointment_id: APPT },
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(
      /no existe o no pertenece a este contacto/i,
    );
    expect(h.cancelAppointment).not.toHaveBeenCalled();
  });

  it("policy_window y reason > 200 → error ES", async () => {
    let res = await executeSchedulingTool(
      makeDeps({}, { appointment: OWNED_APPT }),
      "cancel_appointment",
      { appointment_id: APPT, reason: "x".repeat(201) },
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/200 caracteres/i);
    expect(h.cancelAppointment).not.toHaveBeenCalled();

    h.cancelAppointment.mockResolvedValue({
      ok: false,
      errorCode: "policy_window",
      error: "La cita está dentro de la ventana de política.",
    });
    res = await executeSchedulingTool(
      makeDeps({}, { appointment: OWNED_APPT }),
      "cancel_appointment",
      { appointment_id: APPT },
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/política/i);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });
});

describe("list_my_appointments", () => {
  it("consulta con el contactId del turno y devuelve el shape del design", async () => {
    const deps = makeDeps();
    const res = await executeSchedulingTool(deps, "list_my_appointments", {});
    expect(h.listMyAppointments).toHaveBeenCalledWith(deps.db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      now: NOW,
      actorType: "ai",
      settings: SETTINGS,
    });
    expect(res).toEqual({
      ok: true,
      citas: [
        {
          appointment_id: APPT,
          servicio: "Corte de cabello",
          staff_name: "Ana Gómez",
          starts_at: "2026-12-19T14:00:00.000Z",
          inicio_local: "2026-12-19 09:00",
          timezone: "America/Bogota",
          status: "confirmed",
          duracion_min: 45,
          puede_cancelar: true,
          puede_reagendar: true,
        },
      ],
    });
  });

  it("error del core → {ok:false} ES", async () => {
    h.listMyAppointments.mockResolvedValue({
      ok: false,
      errorCode: "conflict",
      error: "No se pudo completar la operación; intenta de nuevo.",
    });
    const res = await executeSchedulingTool(makeDeps(), "list_my_appointments", {});
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/No se pudo/i);
  });
});
