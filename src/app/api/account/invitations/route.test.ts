/**
 * POST /api/account/invitations — límite de asientos por plan (T2.6).
 *
 * Starter = 2 miembros (max_agents del seed 061). La ruta pregunta la
 * suscripción viva al núcleo de billing y cuenta los perfiles actuales;
 * si el siguiente invitado excedería el techo → 403 con mensaje claro
 * (plan + máximo). Cuentas legacy SIN suscripción no tienen techo: el
 * gating comercial no puede romper usuarios existentes.
 *
 * Mocks mínimos: requireRole (auth) y getCurrentSubscription (billing);
 * toErrorResponse y los helpers de token siguen siendo los reales.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  throwUnauthorized: false,
  sub: null as Record<string, unknown> | null,
  profileCount: 1 as number | null,
  inserted: null as Record<string, unknown> | null,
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
          from(table: string) {
            if (table === "profiles") {
              return {
                select: () => ({
                  eq: async () => ({ count: h.profileCount, error: null }),
                }),
              };
            }
            // account_invitations
            return {
              insert: (row: Record<string, unknown>) => {
                h.inserted = row;
                return {
                  select: () => ({
                    single: async () => ({
                      data: { id: "inv-1", ...row },
                      error: null,
                    }),
                  }),
                };
              },
            };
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

vi.mock("@/lib/billing/subscription", () => ({
  getCurrentSubscription: vi.fn(async () => h.sub),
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

function starterSub() {
  return {
    id: "sub-1",
    accountId: "acc-1",
    planId: "starter",
    status: "active",
    trialEndsAt: null,
    currentPeriodStart: "2026-12-01T00:00:00Z",
    currentPeriodEnd: "2027-01-01T00:00:00Z",
    cancelAtPeriodEnd: false,
    paymentProvider: "wompi",
    plan: {
      id: "starter",
      name: "Starter",
      priceCopMonthly: 90000,
      priceCopYearly: 900000,
      modules: ["crm_ai", "collections"],
      maxAgents: 2,
      maxConversationsMo: 200,
      aiConversationsMo: 30,
      aiMessagesMo: null,
      aiMaxPerConversation: 10,
      isFree: false,
      allowByok: false,
      allowAiPacks: true,
      includedSeats: 2,
      extraSeatPriceCopMonthly: null,
      extraSeatPriceCopYearly: null,
      trialDays: 15,
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.throwUnauthorized = false;
  h.sub = null;
  h.profileCount = 1;
  h.inserted = null;
});

describe("POST /api/account/invitations — max_agents", () => {
  it("rechaza con 403 cuando el plan ya está lleno (Starter = 2)", async () => {
    h.sub = starterSub();
    h.profileCount = 2;
    const res = await post();
    expect(res.status).toBe(403);
    // Catálogo activo en tests = en: el mensaje nombra plan y máximo.
    expect(res.body.error).toContain("Starter");
    expect(res.body.error).toContain("2");
    expect(h.inserted).toBeNull();
  });

  it("permite invitar mientras haya asientos", async () => {
    h.sub = starterSub();
    h.profileCount = 1;
    const res = await post();
    expect(res.status).toBe(201);
    expect(res.body.invitation?.id).toBe("inv-1");
    expect(res.body.token).toBeTruthy();
  });

  it("plan sin límite de agentes (Pro) → no cuenta perfiles", async () => {
    h.sub = {
      ...starterSub(),
      planId: "pro",
      plan: { ...starterSub().plan, id: "pro", name: "Pro", maxAgents: null },
    };
    h.profileCount = 50;
    const res = await post();
    expect(res.status).toBe(201);
  });

  it("cuenta legacy sin suscripción → sin techo (no rompe existentes)", async () => {
    h.sub = null;
    h.profileCount = 25;
    const res = await post();
    expect(res.status).toBe(201);
  });

  it("sin sesión → 401", async () => {
    h.throwUnauthorized = true;
    const res = await post();
    expect(res.status).toBe(401);
  });
});
