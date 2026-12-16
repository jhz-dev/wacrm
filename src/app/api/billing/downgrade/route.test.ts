import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  role: "owner",
  rpcData: "2027-01-10T00:00:00.000Z" as unknown,
  rpcError: null as { code?: string; message?: string } | null,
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
      if (min === "owner" && h.role !== "owner") {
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
import { DELETE, POST } from "./route";

type Res = { status: number; body: Record<string, unknown> };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.role = "owner";
  h.rpcData = "2027-01-10T00:00:00.000Z";
  h.rpcError = null;
  h.rpcCalls = [];
});

describe("/api/billing/downgrade", () => {
  it("owner agenda Free vía schedule_free_downgrade", async () => {
    const res = (await POST()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      pendingPlanId: "free",
      pendingPlanAt: "2027-01-10T00:00:00.000Z",
    });
    expect(h.rpcCalls[0].name).toBe("schedule_free_downgrade");
  });

  it("admin no-owner → 403", async () => {
    h.role = "admin";
    const res = (await POST()) as unknown as Res;
    expect(res.status).toBe(403);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it("no hay suscripción → 400 localizado", async () => {
    h.rpcError = { code: "P0001", message: "no_live_subscription" };
    const res = (await POST()) as unknown as Res;
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
  });

  it("ya está en Free → 400", async () => {
    h.rpcError = { code: "P0001", message: "already_free" };
    const res = (await POST()) as unknown as Res;
    expect(res.status).toBe(400);
  });

  it("error inesperado → 500", async () => {
    h.rpcError = { code: "XX000", message: "boom" };
    const res = (await POST()) as unknown as Res;
    expect(res.status).toBe(500);
  });

  it("owner cancela downgrade programado vía DELETE", async () => {
    h.rpcData = true;
    const res = (await DELETE()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, canceled: true });
    expect(h.rpcCalls[0].name).toBe("cancel_pending_free_downgrade");
  });
});
