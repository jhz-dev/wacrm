import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  portalRescheduleAppointment: vi.fn(),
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
  return { ...actual, portalRescheduleAppointment: h.portalRescheduleAppointment };
});

import { POST } from "./route";

const TOKEN = "payload.signature";
const STAFF = "55555555-5555-4555-8555-555555555555";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";

function post(body: unknown, ip = "4.4.4.4") {
  return POST(
    new Request("http://t/api/portal/appointments/x/reschedule", {
      method: "POST",
      headers: { "x-real-ip": ip },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ token: TOKEN }) },
  ) as unknown as Promise<{
    status: number;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  }>;
}

const OK_RESULT = {
  ok: true,
  result: {
    appointmentId: "22222222-2222-4222-8222-222222222222",
    startsAt: "2026-12-20T15:00:00.000Z",
    endsAt: "2026-12-20T15:45:00.000Z",
    staffId: STAFF,
    timezone: "America/Bogota",
    rescheduleCount: 1,
  },
};

beforeEach(() => {
  __resetRateLimitForTests();
  h.portalRescheduleAppointment.mockReset();
  h.portalRescheduleAppointment.mockResolvedValue(OK_RESULT);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /api/portal/appointments/[token]/reschedule", () => {
  it("reschedules via portal core with staff and requestId", async () => {
    const res = await post({
      starts_at: "2026-12-20T15:00:00Z",
      staff_id: STAFF,
      request_id: REQUEST_ID,
    });
    expect(res.status).toBe(200);
    expect(h.portalRescheduleAppointment).toHaveBeenCalledWith(
      h.db,
      TOKEN,
      {
        startsAt: "2026-12-20T15:00:00Z",
        staffId: STAFF,
        requestId: REQUEST_ID,
      },
    );
    expect(res.body.appointment).toMatchObject({
      id: OK_RESULT.result.appointmentId,
      status: "confirmed",
      reschedule_count: 1,
    });
    expect(res.headers["Cache-Control"]).toContain("no-store");
    expect(res.headers["X-Robots-Tag"]).toContain("noindex");
  });

  it("rejects invalid bodies without calling core", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ starts_at: "2026-12-20" })).status).toBe(400);
    expect(
      (await post({ starts_at: "2026-12-20T15:00:00Z", staff_id: "bad" })).status,
    ).toBe(400);
    expect(
      (await post({ starts_at: "2026-12-20T15:00:00Z", request_id: "bad" })).status,
    ).toBe(400);
    expect((await post("not-json")).status).toBe(400);
    expect(h.portalRescheduleAppointment).not.toHaveBeenCalled();
  });

  it("maps conflicts to 409 and module/policy errors", async () => {
    h.portalRescheduleAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "slot_taken",
    });
    expect((await post({ starts_at: "2026-12-20T15:00:00Z" })).status).toBe(409);
    h.portalRescheduleAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "policy_window",
    });
    expect((await post({ starts_at: "2026-12-20T15:00:00Z" })).status).toBe(409);
    h.portalRescheduleAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "module_inactive",
    });
    expect((await post({ starts_at: "2026-12-20T15:00:00Z" })).status).toBe(403);
  });

  it("rate limits portal actions per IP+token", async () => {
    for (let i = 0; i < RATE_LIMITS.portalAction.limit; i += 1) {
      const res = await post(
        { starts_at: "2026-12-20T15:00:00Z" },
        "5.5.5.5",
      );
      expect(res.status, `request ${i + 1}`).not.toBe(429);
    }
    const blocked = await post({ starts_at: "2026-12-20T15:00:00Z" }, "5.5.5.5");
    expect(blocked.status).toBe(429);
    expect(blocked.headers["Cache-Control"]).toContain("no-store");
  });
});
