/**
 * POST /api/account/invitations — creación vía RPC atómica 107.
 *
 * La ruta ya no cuenta perfiles en TS: delega en
 * `create_account_invitation` (lock de cuenta + reserva de asiento) y
 * mapea `seat_limit_reached` (P0001) a 403 con copy localizado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  throwUnauthorized: false,
  rpcData: null as unknown,
  rpcError: null as {
    code?: string;
    message?: string;
    details?: string;
  } | null,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    requireRole: vi.fn(async () => {
      if (h.throwUnauthorized) throw new actual.UnauthorizedError();
      return {
        supabase: {
          rpc: async (name: string, args: Record<string, unknown>) => {
            h.rpcCalls.push({ name, args });
            return { data: h.rpcData, error: h.rpcError };
          },
        },
        userId: "user-1",
        accountId: "acc-1",
        role: "admin",
        account: { id: "acc-1", name: "Test" },
      };
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

import { POST } from "./route";

type Res = {
  status: number;
  body: { invitation?: { id: string }; token?: string; error?: string };
};

function post(role = "agent") {
  return POST(
    new Request("http://t/api/account/invitations", {
      method: "POST",
      body: JSON.stringify({ role }),
    }),
  ) as unknown as Promise<Res>;
}

const INVITATION = {
  id: "inv-1",
  role: "agent",
  label: null,
  expires_at: "2026-12-23T00:00:00Z",
  created_at: "2026-12-16T00:00:00Z",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.throwUnauthorized = false;
  h.rpcData = [INVITATION];
  h.rpcError = null;
  h.rpcCalls = [];
});

describe("POST /api/account/invitations — seat RPC 107", () => {
  it("rechaza con 403 cuando la RPC devuelve seat_limit_reached (plan/max del detail)", async () => {
    h.rpcError = {
      code: "P0001",
      message: "seat_limit_reached",
      details: JSON.stringify({ limit: 2, used: 2, plan: "Starter" }),
    };
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("Starter");
    expect(res.body.error).toContain("2");
    expect(h.rpcCalls[0].name).toBe("create_account_invitation");
  });

  it("permite invitar cuando la RPC crea la fila (reserva atómica de asiento)", async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.body.invitation?.id).toBe("inv-1");
    expect(res.body.token).toBeTruthy();
    expect(h.rpcCalls[0].name).toBe("create_account_invitation");
    expect(h.rpcCalls[0].args).toMatchObject({
      p_role: "agent",
      p_label: null,
    });
    expect(typeof h.rpcCalls[0].args.p_token_hash).toBe("string");
    expect(typeof h.rpcCalls[0].args.p_expires_at).toBe("string");
  });

  it("propaga 403 de la RPC si el caller no es admin", async () => {
    h.rpcError = { code: "42501", message: "Forbidden" };
    const res = await post();
    expect(res.status).toBe(403);
  });

  it("error inesperado de la RPC → 500 localizado", async () => {
    h.rpcError = { code: "XX000", message: "boom" };
    const res = await post();
    expect(res.status).toBe(500);
    expect(res.body.error).toBeTruthy();
  });

  it("rechaza role owner antes de llamar la RPC", async () => {
    const res = await post("owner");
    expect(res.status).toBe(400);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it("sin sesión → 401", async () => {
    h.throwUnauthorized = true;
    const res = await post();
    expect(res.status).toBe(401);
  });
});
