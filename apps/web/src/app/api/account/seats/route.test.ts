import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  throwUnauthorized: false,
  rpcRow: null as Record<string, unknown> | null,
  rpcError: null as { message: string } | null,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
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

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.throwUnauthorized) throw new actual.UnauthorizedError();
      return {
        supabase: {
          rpc: async (name: string, args: Record<string, unknown>) => {
            h.rpcCalls.push({ name, args });
            return { data: h.rpcRow ? [h.rpcRow] : null, error: h.rpcError };
          },
        },
        userId: "user-1",
        accountId: "acc-1",
        role: "viewer",
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { GET } from "./route";

type Res = { status: number; body: Record<string, unknown> };

const ROW = {
  plan_id: "business",
  plan_name: "Business",
  status: "active",
  per_seat: true,
  seats_purchased: 3,
  seat_limit: 3,
  members: 2,
  pending_invitations: 1,
  seats_used: 3,
  included_seats: 2,
  extra_seat_price_cop_monthly: 69000,
  extra_seat_price_cop_yearly: 759000,
  trial_ends_at: null,
  pending_plan_id: null,
  pending_plan_at: null,
  is_free: false,
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.throwUnauthorized = false;
  h.rpcRow = ROW;
  h.rpcError = null;
  h.rpcCalls = [];
});

describe("GET /api/account/seats", () => {
  it("mapea el estado de asientos de la RPC account_seat_state", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      seatLimit: 3,
      seatsUsed: 3,
      members: 2,
      pendingInvitations: 1,
      seatsPurchased: 3,
      includedSeats: 2,
      planId: "business",
      planName: "Business",
      perSeat: true,
      status: "active",
      extraSeatPriceCopMonthly: 69000,
      extraSeatPriceCopYearly: 759000,
    });
    expect(h.rpcCalls[0]).toEqual({
      name: "account_seat_state",
      args: { target_account_id: "acc-1" },
    });
  });

  it("cuenta legacy: seatLimit null y perSeat false", async () => {
    h.rpcRow = {
      ...ROW,
      plan_id: null,
      plan_name: null,
      status: null,
      per_seat: null,
      seats_purchased: null,
      seat_limit: null,
      members: 1,
      pending_invitations: 0,
      seats_used: 1,
      included_seats: 1,
      extra_seat_price_cop_monthly: null,
      extra_seat_price_cop_yearly: null,
      is_free: null,
    };
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      seatLimit: null,
      seatsUsed: 1,
      perSeat: false,
      planId: null,
    });
  });

  it("sin sesión → 401", async () => {
    h.throwUnauthorized = true;
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
  });

  it("error de RPC → 500", async () => {
    h.rpcError = { message: "boom" };
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(500);
  });
});
