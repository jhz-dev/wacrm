import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cancelAppointment,
  completeAppointment,
  createAppointment,
  createService,
  getSchedulingSettings,
  listAppointments,
  listAvailability,
  SchedulingApiError,
  schedulingErrorMessage,
  updateSchedulingSettings,
  updateService,
} from "./client";

function mockFetch(
  body: unknown,
  init: { status?: number; ok?: boolean } = {},
) {
  const fn = vi.fn(
    async (input: RequestInfo | URL, requestInit?: RequestInit) => {
      void input;
      void requestInit;
      const status = init.status ?? 200;
      const ok = init.ok ?? (status >= 200 && status < 300);
      return {
        ok,
        status,
        json: async () => body,
      } as unknown as Response;
    },
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

function callUrl(
  fn: ReturnType<typeof mockFetch>,
  index = 0,
): string {
  const input = fn.mock.calls[index]?.[0];
  if (input === undefined) throw new Error("missing fetch url");
  return String(input);
}

function callInit(
  fn: ReturnType<typeof mockFetch>,
  index = 0,
): RequestInit {
  const init = fn.mock.calls[index]?.[1];
  if (!init) throw new Error("missing fetch init");
  return init;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("scheduling client helpers", () => {
  it("builds appointment list query params including repeated statuses", async () => {
    const fetchMock = mockFetch({ appointments: [{ id: "a-1" }] });
    const rows = await listAppointments({
      from: "2026-12-16T05:00:00.000Z",
      to: "2026-12-17T04:59:59.999Z",
      staffId: "staff-1",
      contactId: "contact-1",
      statuses: ["confirmed", "held"],
      limit: 50,
    });
    expect(rows).toEqual([{ id: "a-1" }]);
    const url = callUrl(fetchMock);
    expect(url).toContain("/api/scheduling/appointments?");
    expect(url).toContain("from=2026-12-16T05%3A00%3A00.000Z");
    expect(url).toContain("staff_id=staff-1");
    expect(url).toContain("contact_id=contact-1");
    expect(url).toContain("status=confirmed");
    expect(url).toContain("status=held");
    expect(url).toContain("limit=50");
  });

  it("normalizes API errors with status, code and localized message", async () => {
    mockFetch(
      { error: "Ese horario acaba de ocuparse", code: "slot_taken" },
      { status: 409 },
    );
    await expect(
      createAppointment({
        contact_id: "c-1",
        service_id: "s-1",
        staff_id: "st-1",
        starts_at: "2026-12-16T15:00:00.000Z",
      }),
    ).rejects.toMatchObject({
      name: "SchedulingApiError",
      status: 409,
      code: "slot_taken",
      message: "Ese horario acaba de ocuparse",
    });

    mockFetch(
      { error: "Ese horario acaba de ocuparse", code: "slot_taken" },
      { status: 409 },
    );
    try {
      await getSchedulingSettings();
      throw new Error("expected rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(SchedulingApiError);
      expect(schedulingErrorMessage(err, "fallback")).toBe(
        "Ese horario acaba de ocuparse",
      );
    }
  });

  it("falls back when the network fails or the error body has no message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network");
      }),
    );
    await expect(listAppointments()).rejects.toBeInstanceOf(SchedulingApiError);

    mockFetch({}, { status: 500 });
    try {
      await getSchedulingSettings();
      throw new Error("expected rejection");
    } catch (err) {
      expect(schedulingErrorMessage(err, "fallback")).toBe("fallback");
    }
  });

  it("posts JSON payloads for create/update and appointment transitions", async () => {
    const createFetch = mockFetch({
      appointment: { id: "a-new", status: "confirmed" },
    });
    const created = await createAppointment({
      contact_id: "c-1",
      service_id: "s-1",
      staff_id: "st-1",
      starts_at: "2026-12-16T15:00:00.000Z",
      request_id: "req-1",
      notes: "nota",
    });
    expect(created).toEqual({ id: "a-new", status: "confirmed" });
    const init = callInit(createFetch);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toMatchObject({
      contact_id: "c-1",
      request_id: "req-1",
      notes: "nota",
    });

    const transitionFetch = mockFetch({
      appointment: { id: "a-1", status: "cancelled" },
    });
    await cancelAppointment("a-1", {
      reason: "prefiere otro día",
      request_id: "r-2",
    });
    expect(callUrl(transitionFetch)).toContain(
      "/api/scheduling/appointments/a-1/cancel",
    );
    expect(JSON.parse(String(callInit(transitionFetch).body))).toEqual({
      reason: "prefiere otro día",
      request_id: "r-2",
    });

    const completeFetch = mockFetch({
      appointment: { id: "a-1", status: "completed" },
    });
    await completeAppointment("a-1", "r-3");
    expect(callUrl(completeFetch)).toContain("/complete");
    expect(JSON.parse(String(callInit(completeFetch).body))).toEqual({
      request_id: "r-3",
    });
  });

  it("builds availability, settings and service-staff payloads", async () => {
    const availFetch = mockFetch({
      timezone: "America/Bogota",
      slots: [],
      truncated: false,
      total: 0,
    });
    await listAvailability({
      serviceId: "svc-1",
      date: "2026-12-16",
      staffId: "st-1",
    });
    const availUrl = callUrl(availFetch);
    expect(availUrl).toContain("service_id=svc-1");
    expect(availUrl).toContain("date=2026-12-16");
    expect(availUrl).toContain("staff_id=st-1");

    mockFetch({ settings: { timezone: "America/Bogota" } });
    const updated = await updateSchedulingSettings({
      timezone: "America/Bogota",
    });
    expect(updated).toEqual({ timezone: "America/Bogota" });

    const svcFetch = mockFetch({
      service: { id: "svc-1" },
      staff_ids: ["st-1"],
    });
    await updateService("svc-1", { name: "Consulta" }, ["st-1", "st-2"]);
    expect(JSON.parse(String(callInit(svcFetch).body))).toMatchObject({
      name: "Consulta",
      staff_ids: ["st-1", "st-2"],
    });

    const createSvcFetch = mockFetch({
      service: { id: "svc-2" },
      staff_ids: [],
    });
    await createService(
      {
        name: "Corte",
        description: null,
        duration_min: 30,
        buffer_before_min: 0,
        buffer_after_min: 0,
        price_cents: 5000000,
        active: true,
        location_mode: "in_person",
        location_text: null,
        color: null,
        sort_order: 0,
        capacity: 1,
      },
      ["st-1"],
    );
    expect(callUrl(createSvcFetch)).toBe("/api/scheduling/services");
  });
});
