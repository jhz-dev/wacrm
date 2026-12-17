import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  user: { id: "user-1" } as { id: string } | null,
  rpcData: "acc-1" as unknown,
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

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: h.user }, error: null }),
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args });
      return { data: h.rpcData, error: h.rpcError };
    },
  }),
}));

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { hashInviteToken } from "@/lib/auth/invitations";
import { POST } from "./route";

type Res = { status: number; body: Record<string, unknown> };

function post(token = "tok-1") {
  return POST(
    new Request(`http://t/api/invitations/${token}/redeem`, { method: "POST" }),
    { params: Promise.resolve({ token }) },
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.user = { id: "user-1" };
  h.rpcData = "acc-1";
  h.rpcError = null;
  h.rpcCalls = [];
});

describe("POST /api/invitations/[token]/redeem", () => {
  it("seat_limit_reached (P0001) → 403 con copy localizado y sin aceptar", async () => {
    h.rpcError = { code: "P0001", message: "seat_limit_reached" };
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body.error).toBeTruthy();
    expect(h.rpcCalls[0].args.p_token_hash).toBe(hashInviteToken("tok-1"));
  });

  it("canje exitoso → 200 con accountId", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, accountId: "acc-1" });
  });

  it("sin sesión → 401", async () => {
    h.user = null;
    const res = await post();
    expect(res.status).toBe(401);
  });

  it("errores existentes de invitación se mantienen (400/409)", async () => {
    h.rpcError = { code: "22023", message: "Invitation has expired" };
    expect((await post()).status).toBe(400);
    h.rpcError = { code: "23505", message: "Your account already contains data" };
    expect((await post()).status).toBe(409);
  });
});
