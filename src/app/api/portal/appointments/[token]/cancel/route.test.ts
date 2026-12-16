import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  db: { tag: "admin-db" },
  portalCancelAppointment: vi.fn(),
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
  return { ...actual, portalCancelAppointment: h.portalCancelAppointment };
});

import { POST } from "./route";

const TOKEN = "payload.signature";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";

function post(body: unknown, ip = "6.6.6.6") {
  return POST(
    new Request("http://t/api/portal/appointments/x/cancel", {
      method: "POST",
      headers: { "x-real-ip": ip },
      body:
        body === undefined
          ? undefined
          : typeof body === "string"
            ? body
            : JSON.stringify(body),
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
  h.portalCancelAppointment.mockReset();
  h.portalCancelAppointment.mockResolvedValue({
    ok: true,
    result: {
      appointmentId: "22222222-2222-4222-8222-222222222222",
      status: "cancelled",
      alreadyCancelled: false,
      cancelledAt: "2026-12-18T12:00:00.000Z",
    },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("POST /api/portal/appointments/[token]/cancel", () => {
  it("cancels with reason and idempotency key, accepting empty body", async () => {
    const res = await post({ reason: "  Me enfermé  ", request_id: REQUEST_ID });
    expect(res.status).toBe(200);
    expect(h.portalCancelAppointment).toHaveBeenCalledWith(h.db, TOKEN, {
      reason: "Me enfermé",
      requestId: REQUEST_ID,
    });
    expect(res.body.appointment).toMatchObject({
      status: "cancelled",
      already_cancelled: false,
    });

    h.portalCancelAppointment.mockClear();
    const empty = await post(undefined);
    expect(empty.status).toBe(200);
    expect(h.portalCancelAppointment).toHaveBeenCalledWith(h.db, TOKEN, {
      reason: null,
      requestId: null,
    });
  });

  it("rejects invalid reason/key/body", async () => {
    expect((await post({ reason: "x".repeat(201) })).status).toBe(400);
    expect((await post({ request_id: "bad" })).status).toBe(400);
    expect((await post("bad-json")).status).toBe(400);
    expect(h.portalCancelAppointment).not.toHaveBeenCalled();
  });

  it("maps policy conflict and token errors", async () => {
    h.portalCancelAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "policy_window",
    });
    expect((await post({})).status).toBe(409);
    h.portalCancelAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "token_expired",
    });
    expect((await post({})).status).toBe(410);
    h.portalCancelAppointment.mockResolvedValueOnce({
      ok: false,
      errorCode: "portal_not_configured",
    });
    expect((await post({})).status).toBe(503);
  });

  it("rate limits portal cancel actions", async () => {
    for (let i = 0; i < RATE_LIMITS.portalAction.limit; i += 1) {
      const res = await post({}, "7.7.7.7");
      expect(res.status, `request ${i + 1}`).not.toBe(429);
    }
    const blocked = await post({}, "7.7.7.7");
    expect(blocked.status).toBe(429);
  });
});
