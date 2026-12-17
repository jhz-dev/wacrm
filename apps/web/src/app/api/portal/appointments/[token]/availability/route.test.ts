import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetRateLimitForTests } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  getPortalAvailability: vi.fn(),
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
  return { ...actual, getPortalAvailability: h.getPortalAvailability };
});

import { GET } from "./route";

const TOKEN = "payload.signature";

function call() {
  return GET(
    new Request("http://t/api/portal/appointments/x/availability", {
      headers: { "x-real-ip": "3.3.3.3" },
    }),
    { params: Promise.resolve({ token: TOKEN }) },
  ) as unknown as Promise<{
    status: number;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  }>;
}

beforeEach(() => {
  __resetRateLimitForTests();
  h.getPortalAvailability.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("GET /api/portal/appointments/[token]/availability", () => {
  it("returns slots for the same service/staff", async () => {
    h.getPortalAvailability.mockResolvedValue({
      ok: true,
      availability: {
        ok: true,
        timezone: "America/Bogota",
        truncated: false,
        total: 1,
        slots: [
          {
            starts_at: "2026-12-20T14:00:00.000Z",
            ends_at: "2026-12-20T14:45:00.000Z",
            start_local: "2026-12-20 09:00",
            local_date: "2026-12-20",
            local_time: "09:00",
            timezone: "America/Bogota",
            staff_id: "55555555-5555-4555-8555-555555555555",
            staff_name: "Ana",
          },
        ],
      },
    });
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      timezone: "America/Bogota",
      truncated: false,
      total: 1,
    });
    expect((res.body.slots as unknown[]).length).toBe(1);
    expect(res.headers["Cache-Control"]).toContain("no-store");
  });

  it("maps expired/invalid status errors without leaking", async () => {
    h.getPortalAvailability.mockResolvedValueOnce({
      ok: false,
      errorCode: "token_expired",
    });
    expect((await call()).status).toBe(410);
    h.getPortalAvailability.mockResolvedValueOnce({
      ok: false,
      errorCode: "invalid_status",
    });
    expect((await call()).status).toBe(409);
  });
});
