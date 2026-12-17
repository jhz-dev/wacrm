/**
 * /api/onboarding — estado del wizard (GET) + confirmación del paso
 * vertical / skip (POST).
 *
 * La ruta delega en lib/onboarding/state (testeado aparte): acá se
 * mockean las capas de datos y se fija el contrato HTTP —
 * 401/403 por el guard REAL, detección en vivo de WhatsApp/BYOA,
 * seed best-effort (un fallo de seed NO impide marcar el paso) y la
 * persistencia de onboarding_state SIEMPRE con el accountId de la
 * sesión. Mismo patrón de mocks que api/wompi/config/route.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests } from "@/lib/rate-limit";
import {
  __resetFeatureFlagsCacheForTests,
  __setFeatureFlagForTests,
} from "@/lib/feature-flags/server";

const h = vi.hoisted(() => ({
  authError: "none" as "none" | "unauthorized",
  role: "owner" as "viewer" | "agent" | "admin" | "owner",
  accountId: "acc-sesion",
  accountName: "Peluquería Doña Marta",
  whatsappConnected: false,
  wompiStatus: "disconnected" as "disconnected" | "connected",
  onboardingState: {} as unknown,
  seedCalls: [] as Record<string, unknown>[],
  seedResult: {
    seeded: true,
    documents: 4,
    reingested: 0,
    keywordOnly: true,
    errors: [],
  } as unknown,
  seedThrows: false,
  adminUpdates: [] as { id: unknown; patch: Record<string, unknown> }[],
  adminUpdateError: null as { message: string } | null,
  accountSelectError: null as { message: string } | null,
  planQuota: {
    plan_id: "starter" as string | null,
    plan_name: "Starter" as string | null,
    plan_max: 10 as number | null,
    override: null as number | null,
    effective_max: 10 as number | null,
    ai_conversations_mo: 30 as number | null,
    ai_messages_mo: null as number | null,
    can_override: false,
  },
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
  createClient: async () => makeFakeSsr(),
}));

// Guard REAL (requireRole/getCurrentAccount corren de verdad contra el
// cliente SSR falso) — una regresión de política rompe estos tests.
vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return { ...actual, requireRole: vi.fn(actual.requireRole) };
});

// La detección en vivo vive en lib/onboarding/detect (frontera
// server-only de byoa-config); la ruta la consume ya resuelta.
vi.mock("@/lib/onboarding/detect", () => ({
  detectOnboardingSteps: vi.fn(async () => ({
    whatsapp: h.whatsappConnected,
    payments: h.wompiStatus === "connected",
  })),
}));

// isVertical REAL (la validación del body es parte del contrato);
// seedVerticalKnowledge espiado para no tocar chunking/embeddings.
vi.mock("@/lib/ai/vertical-knowledge", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/ai/vertical-knowledge")
  >();
  return {
    ...actual,
    seedVerticalKnowledge: vi.fn(
      async (args: Record<string, unknown>) => {
        h.seedCalls.push({
          accountId: args.accountId,
          vertical: args.vertical,
          nombreNegocio: args.nombreNegocio,
        });
        if (h.seedThrows) throw new Error("embeddings caído");
        return h.seedResult;
      },
    ),
  };
});

vi.mock("@/lib/ai/admin-client", () => ({
  supabaseAdmin: () => makeFakeAdmin(),
}));

vi.mock("@/lib/ai/quota", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/quota")>();
  return {
    ...actual,
    getAiPlanQuota: async () => h.planQuota,
  };
});

/** Cliente SSR falso para el getCurrentAccount REAL + detecciones. */
function makeFakeSsr() {
  return {
    auth: {
      getUser: async () =>
        h.authError === "unauthorized"
          ? { data: { user: null }, error: { message: "sin sesión" } }
          : { data: { user: { id: "user-1" } }, error: null },
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          // whatsapp_config: .eq(account_id).eq(status) → maybeSingle
          eq: () => ({
            maybeSingle: async () => ({
              data: h.whatsappConnected ? { id: "wac-1" } : null,
              error: null,
            }),
          }),
          maybeSingle: async () => {
            if (table === "profiles") {
              return {
                data: { account_id: h.accountId, account_role: h.role },
                error: null,
              };
            }
            // accounts (point lookup de getCurrentAccount y del GET)
            return {
              data: {
                id: h.accountId,
                name: h.accountName,
                onboarding_state: h.onboardingState,
              },
              error: h.accountSelectError,
            };
          },
        }),
      }),
    }),
  };
}

/** Admin falso: lecturas y updates de accounts.onboarding_state. */
function makeFakeAdmin() {
  return {
    from: (table: string) => {
      if (table !== "accounts") throw new Error(`tabla inesperada: ${table}`);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: {
                id: h.accountId,
                name: h.accountName,
                onboarding_state: h.onboardingState,
              },
              error: null,
            }),
          }),
        }),
        update: (patch: Record<string, unknown>) => ({
          eq: (_c: string, id: unknown) => {
            h.adminUpdates.push({ id, patch });
            h.onboardingState = (patch as { onboarding_state?: unknown })
              .onboarding_state;
            return Promise.resolve({ error: h.adminUpdateError });
          },
        }),
      };
    },
  };
}

type Res = {
  status: number;
  body: Record<string, unknown> & {
    state?: Record<string, unknown>;
    detected?: { whatsapp: boolean; payments: boolean };
    finished?: boolean;
    accountName?: string;
    seed?: unknown;
    error?: string;
  };
};

function post(body: unknown, raw = false) {
  return POST(
    new Request("http://t/api/onboarding", {
      method: "POST",
      body: raw ? (body as string) : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

import { GET, POST } from "./route";

beforeEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.authError = "none";
  h.role = "owner";
  h.accountId = "acc-sesion";
  h.accountName = "Peluquería Doña Marta";
  h.whatsappConnected = false;
  h.wompiStatus = "disconnected";
  h.onboardingState = {};
  h.seedCalls = [];
  h.seedThrows = false;
  h.seedResult = {
    seeded: true,
    documents: 4,
    reingested: 0,
    keywordOnly: true,
    errors: [],
  };
  h.adminUpdates = [];
  h.adminUpdateError = null;
  h.accountSelectError = null;
  h.planQuota = {
    plan_id: "starter",
    plan_name: "Starter",
    plan_max: 10,
    override: null,
    effective_max: 10,
    ai_conversations_mo: 30,
    ai_messages_mo: null,
    can_override: false,
  };
});

afterEach(() => {
  __resetFeatureFlagsCacheForTests();
  vi.unstubAllEnvs();
});

describe("GET /api/onboarding", () => {
  it("sin sesión → 401", async () => {
    h.authError = "unauthorized";
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
  });

  it("cuenta fresca → estado vacío, nada detectado, sin terminar", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.state).toEqual({});
    expect(res.body.detected).toEqual({ whatsapp: false, payments: false });
    expect(res.body.finished).toBe(false);
    expect(res.body.accountName).toBe("Peluquería Doña Marta");
  });

  it("detecta WhatsApp conectado y BYOA conectado en vivo", async () => {
    h.whatsappConnected = true;
    h.wompiStatus = "connected";
    const res = (await GET()) as unknown as Res;
    expect(res.body.detected).toEqual({ whatsapp: true, payments: true });
  });

  it("vertical + businessPending persistido → state lo conserva y finished=false", async () => {
    h.whatsappConnected = true;
    h.wompiStatus = "connected";
    h.onboardingState = {
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
      businessPending: true,
    };
    const res = (await GET()) as unknown as Res;
    expect(res.body.state).toMatchObject({
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
      businessPending: true,
    });
    expect(res.body.finished).toBe(false);
  });

  it("JSONB basura → normalizado a estado vacío (no 500)", async () => {
    h.onboardingState = { vertical: "no-existe", skipped: "sí" };
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.state).toEqual({});
  });

  it("vertical + business + templates persistidos + conexiones → finished=true", async () => {
    h.whatsappConnected = true;
    h.wompiStatus = "connected";
    h.onboardingState = {
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
      templatesCompletedAt: "2027-01-03T00:00:00Z",
      kbCapturedAt: "2027-01-02T00:00:00Z",
    };
    const res = (await GET()) as unknown as Res;
    expect(res.body.finished).toBe(true);
    expect(res.body.state).toMatchObject({
      templatesCompletedAt: "2027-01-03T00:00:00Z",
    });
  });

  it("vertical + business sin templatesCompletedAt → finished=false", async () => {
    h.whatsappConnected = true;
    h.wompiStatus = "connected";
    h.onboardingState = {
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
      kbCapturedAt: "2027-01-02T00:00:00Z",
    };
    const res = (await GET()) as unknown as Res;
    expect(res.body.finished).toBe(false);
  });

  it("vertical persistida sin business → finished=false (paso business pendiente)", async () => {
    h.whatsappConnected = true;
    h.wompiStatus = "connected";
    h.onboardingState = { vertical: "gym", completedAt: "2027-01-01T00:00:00Z" };
    const res = (await GET()) as unknown as Res;
    expect(res.body.finished).toBe(false);
  });

  it("skipped → finished=true sin conexiones", async () => {
    h.onboardingState = { skipped: true, completedAt: "2027-01-01T00:00:00Z" };
    const res = (await GET()) as unknown as Res;
    expect(res.body.finished).toBe(true);
  });

  it("expone el plan vivo Business + overlay con enforcement y override", async () => {
    __setFeatureFlagForTests("ai_quota_enforcement", true);
    h.planQuota = {
      plan_id: "business",
      plan_name: "Business",
      plan_max: 10,
      override: 25,
      effective_max: 25,
      ai_conversations_mo: null,
      ai_messages_mo: 10000,
      can_override: true,
    };
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.plan).toEqual({
      id: "business",
      name: "Business",
      is_business: true,
      enforcement_enabled: true,
      plan_max_per_conversation: 10,
      max_per_conversation_override: 25,
      effective_max_per_conversation: 25,
    });
  });

  it("plan null cuando la cuenta no tiene plan vivo; enforcement refleja el flag", async () => {
    h.planQuota = {
      plan_id: null,
      plan_name: null,
      plan_max: null,
      override: null,
      effective_max: null,
      ai_conversations_mo: null,
      ai_messages_mo: null,
      can_override: false,
    };
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.plan).toBeNull();

    h.planQuota = {
      plan_id: "business",
      plan_name: "Business",
      plan_max: 10,
      override: null,
      effective_max: 10,
      ai_conversations_mo: null,
      ai_messages_mo: 10000,
      can_override: true,
    };
    const off = (await GET()) as unknown as Res;
    expect(off.body.plan).toMatchObject({
      id: "business",
      is_business: true,
      enforcement_enabled: false,
      effective_max_per_conversation: 10,
    });
  });
});

describe("POST /api/onboarding — confirmación de vertical", () => {
  it("viewer → 403 (escribir el estado requiere agent+)", async () => {
    h.role = "viewer";
    const res = await post({ vertical: "gym", businessName: "Gym" });
    expect(res.status).toBe(403);
    expect(h.seedCalls).toEqual([]);
  });

  it("vertical válida → seed con accountId de sesión + nombre del body, y persiste el paso", async () => {
    const res = await post({ vertical: "clinic", businessName: "  Consultorio Sur  " });
    expect(res.status).toBe(200);
    expect(h.seedCalls).toEqual([
      {
        accountId: "acc-sesion",
        vertical: "clinic",
        nombreNegocio: "Consultorio Sur",
      },
    ]);
    expect(h.adminUpdates).toHaveLength(1);
    expect(h.adminUpdates[0].id).toBe("acc-sesion");
    expect(res.body.state).toMatchObject({
      vertical: "clinic",
      businessName: "Consultorio Sur",
      businessPending: true,
    });
    expect(typeof (res.body.state as { completedAt?: string }).completedAt).toBe(
      "string",
    );
    expect(res.body.seed).toMatchObject({ seeded: true, documents: 4 });
  });

  it("businessName ausente → usa el nombre de la cuenta para la KB", async () => {
    await post({ vertical: "shop" });
    expect(h.seedCalls[0].nombreNegocio).toBe("Peluquería Doña Marta");
  });

  it("seed best-effort: seed que lanza NO impide marcar el paso completo", async () => {
    h.seedThrows = true;
    const res = await post({ vertical: "gym", businessName: "Gym Norte" });
    expect(res.status).toBe(200);
    expect(res.body.state).toMatchObject({ vertical: "gym" });
    expect(res.body.seed).toBeNull();
    expect(h.adminUpdates).toHaveLength(1);
  });

  it("vertical inválida sin skipped → 400, cero writes", async () => {
    const res = await post({ vertical: "astrologia" });
    expect(res.status).toBe(400);
    expect(h.adminUpdates).toEqual([]);
    expect(h.seedCalls).toEqual([]);
  });

  it("body no-JSON → 400", async () => {
    const res = await post("{roto", true);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/onboarding — templatesCompleted", () => {
  it("templatesCompleted=true → persiste templatesCompletedAt sin seed", async () => {
    h.onboardingState = {
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
    };
    const res = await post({ templatesCompleted: true });
    expect(res.status).toBe(200);
    expect(h.seedCalls).toEqual([]);
    expect(h.adminUpdates).toHaveLength(1);
    expect(h.adminUpdates[0].id).toBe("acc-sesion");
    expect(res.body.state).toMatchObject({
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
    });
    expect(
      typeof (res.body.state as { templatesCompletedAt?: string })
        .templatesCompletedAt,
    ).toBe("string");
  });

  it("templatesCompleted repetido conserva el timestamp original", async () => {
    h.onboardingState = {
      templatesCompletedAt: "2027-01-03T00:00:00Z",
    };
    const res = await post({ templatesCompleted: true });
    expect(res.status).toBe(200);
    expect(res.body.state).toEqual({
      templatesCompletedAt: "2027-01-03T00:00:00Z",
    });
  });

  it("viewer → 403 también para templatesCompleted", async () => {
    h.role = "viewer";
    const res = await post({ templatesCompleted: true });
    expect(res.status).toBe(403);
    expect(h.adminUpdates).toEqual([]);
  });
});

describe("POST /api/onboarding — skip", () => {
  it("skipped=true → persiste skipped+completedAt sin seed", async () => {
    const res = await post({ skipped: true });
    expect(res.status).toBe(200);
    expect(h.seedCalls).toEqual([]);
    expect(res.body.state).toMatchObject({ skipped: true });
    expect(typeof (res.body.state as { completedAt?: string }).completedAt).toBe(
      "string",
    );
  });

  it("skip después de vertical confirmada → no-op (contrato K2c FIX 1a)", async () => {
    h.onboardingState = { vertical: "gym", completedAt: "2027-01-01T00:00:00Z" };
    const res = await post({ skipped: true });
    expect(res.body.state).toEqual({
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
    });
    expect(res.body.state).not.toHaveProperty("skipped");
  });

  it("skip con businessPending → persiste skipped y limpia businessPending", async () => {
    h.onboardingState = {
      vertical: "gym",
      completedAt: "2027-01-01T00:00:00Z",
      businessPending: true,
    };
    const res = await post({ skipped: true });
    expect(res.body.state).toMatchObject({ skipped: true });
    expect(res.body.state).not.toHaveProperty("businessPending");
  });

  it("update de accounts fallido → 500", async () => {
    h.adminUpdateError = { message: "boom" };
    const res = await post({ skipped: true });
    expect(res.status).toBe(500);
  });
});
