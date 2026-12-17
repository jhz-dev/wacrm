import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  getPortalAppointment: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers ?? {},
    }),
  },
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/scheduling/portal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduling/portal")>();
  return { ...actual, getPortalAppointment: h.getPortalAppointment };
});

import { GET } from "./route";

const TOKEN = "payload.signature";
const SUMMARY = {
  id: "22222222-2222-4222-8222-222222222222",
  status: "confirmed",
  starts_at: "2026-12-19T14:00:00.000Z",
  ends_at: "2026-12-19T15:00:00.000Z",
  start_local: "2026-12-19 09:00",
  timezone: "America/Bogota",
  business_name: "Clínica Bella",
  service_name: "Corte",
  service_description: null,
  staff_name: "Ana",
  staff_title: null,
  location_mode: "in_person",
  location_text: null,
  price_cents: 5000000,
  policy_text: null,
  can_cancel: true,
  can_reschedule: true,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
};

type Res = {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, string>;
};

function call(headers: Record<string, string> = {}) {
  return GET(
    new Request("http://t/api/portal/appointments/x", {
      headers: { "x-real-ip": "1.2.3.4", ...headers },
    }),
    { params: Promise.resolve({ token: TOKEN }) },
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  h.getPortalAppointment.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/portal/appointments/[token]", () => {
  it("returns the appointment summary with no-store/noindex headers", async () => {
    h.getPortalAppointment.mockResolvedValue({ ok: true, appointment: SUMMARY });
    const res = await call();
    expect(res.status).toBe(200);
    expect(h.getPortalAppointment).toHaveBeenCalledWith(h.db, TOKEN);
    expect(res.body).toEqual({ appointment: SUMMARY });
    expect(res.headers["Cache-Control"]).toContain("no-store");
    expect(res.headers["X-Robots-Tag"]).toContain("noindex");
    expect(res.headers["Referrer-Policy"]).toBe("no-referrer");
  });

  it("maps token/policy errors to localized generic statuses", async () => {
    h.getPortalAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "invalid_token",
    });
    const invalid = await call({ "x-real-ip": "1.2.3.5" });
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe("invalid_token");
    expect(invalid.headers["Cache-Control"]).toContain("no-store");

    h.getPortalAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "token_expired",
    });
    const expired = await call({ "x-real-ip": "1.2.3.6" });
    expect(expired.status).toBe(410);

    h.getPortalAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "not_found",
    });
    const missing = await call({ "x-real-ip": "1.2.3.7" });
    expect(missing.status).toBe(404);

    h.getPortalAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "portal_not_configured",
    });
    const unconfigured = await call({ "x-real-ip": "1.2.3.8" });
    expect(unconfigured.status).toBe(503);
  });

  it("rate limits per IP+token", async () => {
    h.getPortalAppointment.mockResolvedValue({ ok: true, appointment: SUMMARY });
    for (let i = 0; i < RATE_LIMITS.portalView.limit; i += 1) {
      const res = await call({ "x-real-ip": "2.2.2.2" });
      expect(res.status, `request ${i + 1}`).not.toBe(429);
    }
    const blocked = await call({ "x-real-ip": "2.2.2.2" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["Cache-Control"]).toContain("no-store");
  });
});
