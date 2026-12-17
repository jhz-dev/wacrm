import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  role: "admin",
  rpcData: 3 as unknown,
  rpcError: null as {
    code?: string;
    message?: string;
    details?: string;
  } | null,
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
    requireRole: vi.fn(async (min: string) => {
      if (min === "admin" && h.role !== "admin" && h.role !== "owner") {
        throw new actual.ForbiddenError();
      }
      return {
        supabase: {
          rpc: async (name: string, args: Record<string, unknown>) => {
            h.rpcCalls.push({ name, args });
            return { data: h.rpcData, error: h.rpcError };
          },
        },
        userId: "user-1",
        accountId: "acc-1",
        role: h.role,
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { PATCH } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function patch(body: unknown) {
  return PATCH(
    new Request("http://t/api/billing/seats", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.role = "admin";
  h.rpcData = 3;
  h.rpcError = null;
  h.rpcCalls = [];
});

describe("PATCH /api/billing/seats", () => {
  it("admin cambia asientos vía RPC set_business_seats", async () => {
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, seats: 3 });
    expect(h.rpcCalls[0]).toEqual({
      name: "set_business_seats",
      args: { p_seats: 3 },
    });
  });

  it("valida asientos inválidos sin llamar la RPC", async () => {
    for (const body of [
      { seats: 0 },
      { seats: 101 },
      { seats: 2.5 },
      { seats: "3" },
      {},
    ]) {
      const res = await patch(body);
      expect(res.status).toBe(400);
    }
    expect(h.rpcCalls).toHaveLength(0);
  });

  it("rol inferior a admin → 403", async () => {
    h.role = "agent";
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(403);
  });

  it("no Business → 400", async () => {
    h.rpcError = { code: "P0001", message: "not_per_seat_plan" };
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it("reducir bajo ocupación → 400 con copy (used del detail)", async () => {
    h.rpcError = {
      code: "P0001",
      message: "seats_below_usage",
      details: JSON.stringify({ used: 4 }),
    };
    const res = await patch({ seats: 2 });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain("4");
  });

  it("bajo asientos incluidos → 400", async () => {
    h.rpcError = {
      code: "P0001",
      message: "seats_below_included",
      details: JSON.stringify({ included: 2 }),
    };
    const res = await patch({ seats: 1 });
    expect(res.status).toBe(400);
  });

  it("estado no permitido (past_due/trial vencido) → 409", async () => {
    h.rpcError = { code: "P0001", message: "seat_change_not_allowed" };
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(409);
  });

  it("RPC forbidden → 403", async () => {
    h.rpcError = { code: "42501", message: "Forbidden" };
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(403);
  });

  it("error inesperado → 500", async () => {
    h.rpcError = { code: "XX000", message: "boom" };
    const res = await patch({ seats: 3 });
    expect(res.status).toBe(500);
  });
});
