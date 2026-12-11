/**
 * /api/wompi/config — vista segura (GET, viewer+) y guardado BYOA
 * (POST, admin+).
 *
 * La ruta delega en byoa-config (testeado aparte con DB fake): acá se
 * mockea esa capa y se fija el contrato HTTP — 401/403, accountId SIEMPRE
 * de la sesión (nunca de input), y la semántica de `webhookSecret`:
 * ausente → undefined (preserva el guardado), null/"" → limpieza.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";

const h = vi.hoisted(() => ({
  authError: "none" as "none" | "unauthorized",
  role: "viewer" as "viewer" | "agent" | "admin" | "owner",
  accountId: "acc-sesion",
  client: null as unknown,
  view: {
    status: "connected",
    publicKeyMasked: "pub_test_••••••••cdef",
    hasPrivateKey: true,
    hasWebhookSecret: true,
  },
  getConfigCalls: [] as string[],
  setCalls: [] as {
    accountId: string;
    input: Record<string, unknown>;
  }[],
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
  createClient: async () => h.client,
}));

// Integración con el guard REAL: requireRole/getCurrentAccount/
// toErrorResponse/hasMinRole corren de verdad contra un cliente
// Supabase SSR falso. El spy solo registra — una regresión DENTRO de
// src/lib/auth/account.ts (p.ej. hasMinRole invertido) rompe estos
// tests en vez de pasar de largo por un mock que reimplementa la
// política.
vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    requireRole: vi.fn(actual.requireRole),
  };
});

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiConfig: vi.fn(async (accountId: string) => {
    h.getConfigCalls.push(accountId);
    return h.view;
  }),
  setWompiConfig: vi.fn(
    async (accountId: string, input: Record<string, unknown>) => {
      h.setCalls.push({ accountId, input });
      return h.view;
    },
  ),
}));

import { GET, POST } from "./route";
import { requireRole } from "@/lib/auth/account";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
};

/** Cliente SSR falso para el getCurrentAccount REAL: auth.getUser +
 *  perfiles + accounts, mismo encadenado select().eq().maybeSingle(). */
function makeFakeSupabase() {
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
          maybeSingle: async () => {
            if (table === "profiles") {
              return {
                data: {
                  account_id: h.accountId,
                  account_role: h.role,
                },
                error: null,
              };
            }
            return {
              data: { id: h.accountId, name: "Test" },
              error: null,
            };
          },
        }),
      }),
    }),
  };
}

function post(body: unknown, raw = false) {
  return POST(
    new Request("http://t/api/wompi/config", {
      method: "POST",
      body: raw ? (body as string) : JSON.stringify(body),
    }),
  ) as unknown as Promise<Res>;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.authError = "none";
  h.role = "viewer";
  h.accountId = "acc-sesion";
  h.client = makeFakeSupabase();
  h.getConfigCalls = [];
  h.setCalls = [];
});

describe("GET /api/wompi/config", () => {
  it("sin sesión → 401", async () => {
    h.authError = "unauthorized";
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(401);
    expect(h.getConfigCalls).toEqual([]);
  });

  it("viewer → 200 con la vista segura", async () => {
    const res = (await GET()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body.config).toEqual({
      status: "connected",
      publicKeyMasked: "pub_test_••••••••cdef",
      hasPrivateKey: true,
      hasWebhookSecret: true,
    });
  });

  it("usa el accountId de la sesión, nunca de input", async () => {
    h.accountId = "acc-de-la-sesion";
    await GET();
    expect(h.getConfigCalls).toEqual(["acc-de-la-sesion"]);
  });
});

describe("POST /api/wompi/config", () => {
  const fullBody = {
    privateKey: "prv_test_1234567890",
    publicKey: "pub_test_abcdefgh",
    webhookSecret: "evt_test_secret",
  };

  it("sin sesión → 401", async () => {
    h.authError = "unauthorized";
    const res = await post(fullBody);
    expect(res.status).toBe(401);
    expect(h.setCalls).toEqual([]);
  });

  it("rol insuficiente (agent) → 403 sin guardar", async () => {
    h.role = "agent";
    const res = await post(fullBody);
    expect(res.status).toBe(403);
    expect(h.setCalls).toEqual([]);
  });

  it("admin → 200 y guarda con el accountId de la sesión", async () => {
    h.role = "admin";
    const res = await post(fullBody);
    expect(res.status).toBe(200);
    expect(h.setCalls).toHaveLength(1);
    expect(h.setCalls[0].accountId).toBe("acc-sesion");
    expect(h.setCalls[0].input).toEqual({
      privateKey: "prv_test_1234567890",
      publicKey: "pub_test_abcdefgh",
      webhookSecret: "evt_test_secret",
      status: undefined,
    });
    expect(res.body.config).toMatchObject({ status: "connected" });
  });

  it("accountId hostil en el body → se ignora, manda el de la sesión", async () => {
    h.role = "admin";
    const res = await post({ ...fullBody, accountId: "acc-atacante" });
    expect(res.status).toBe(200);
    expect(h.setCalls).toHaveLength(1);
    // Si la ruta hiciera `body.accountId ?? accountId`, un admin
    // escribiría las claves de OTRA cuenta (cross-tenant).
    expect(h.setCalls[0].accountId).toBe("acc-sesion");
  });

  it("webhookSecret ausente → undefined (preserva el guardado)", async () => {
    h.role = "admin";
    const res = await post({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
    });
    expect(res.status).toBe(200);
    expect(h.setCalls[0].input.webhookSecret).toBeUndefined();
  });

  it("webhookSecret null → limpieza explícita", async () => {
    h.role = "admin";
    await post({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
      webhookSecret: null,
    });
    expect(h.setCalls[0].input.webhookSecret).toBeNull();
  });

  it("webhookSecret vacío → limpieza explícita", async () => {
    h.role = "admin";
    await post({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
      webhookSecret: "   ",
    });
    expect(h.setCalls[0].input.webhookSecret).toBeNull();
  });

  it.each([123, true, {}, ["x"]])(
    "webhookSecret de tipo inválido (%o) → 400 y el secret guardado sobrevive",
    async (webhookSecret) => {
      h.role = "admin";
      const res = await post({
        privateKey: "prv_test_1",
        publicKey: "pub_test_1",
        webhookSecret,
      });
      expect(res.status).toBe(400);
      // setWompiConfig no se llama → la columna no se toca (preservada).
      expect(h.setCalls).toEqual([]);
    },
  );

  it("status disconnected aceptado; inválido → 400", async () => {
    h.role = "admin";
    await post({ ...fullBody, status: "disconnected" });
    expect(h.setCalls[0].input.status).toBe("disconnected");

    const res = await post({ ...fullBody, status: "roto" });
    expect(res.status).toBe(400);
    expect(h.setCalls).toHaveLength(1);
  });

  it("sin privateKey → 400, sin tocar byoa-config", async () => {
    h.role = "admin";
    const res = await post({ publicKey: "pub_test_1" });
    expect(res.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("sin publicKey → 400", async () => {
    h.role = "admin";
    const res = await post({ privateKey: "prv_test_1" });
    expect(res.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("privateKey sin prefijo conocido → 400", async () => {
    h.role = "admin";
    const res = await post({
      privateKey: "sk-otra-cosa",
      publicKey: "pub_test_1",
    });
    expect(res.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("publicKey sin prefijo conocido → 400", async () => {
    h.role = "admin";
    const res = await post({
      privateKey: "prv_test_1",
      publicKey: "pk-otra-cosa",
    });
    expect(res.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("claves de más de 512 caracteres → 400", async () => {
    h.role = "admin";
    const tooLong = "prv_test_" + "a".repeat(1024);
    const res = await post({
      privateKey: tooLong,
      publicKey: "pub_test_1",
    });
    expect(res.status).toBe(400);

    const resPub = await post({
      privateKey: "prv_test_1",
      publicKey: "pub_prod_" + "b".repeat(1024),
    });
    expect(resPub.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("prefijos de producción (prv_prod_/pub_prod_) aceptados", async () => {
    h.role = "admin";
    const res = await post({
      privateKey: "prv_prod_1234567890",
      publicKey: "pub_prod_abcdefgh",
    });
    expect(res.status).toBe(200);
    expect(h.setCalls).toHaveLength(1);
  });

  it("body inválido → 400", async () => {
    h.role = "admin";
    const res = await post("no-es-json", true);
    expect(res.status).toBe(400);
    expect(h.setCalls).toEqual([]);
  });

  it("la respuesta nunca serializa las claves en plaintext", async () => {
    h.role = "admin";
    const res = await post(fullBody);
    const wire = JSON.stringify(res.body);
    expect(wire).not.toContain("prv_test_1234567890");
    expect(wire).not.toContain("evt_test_secret");
  });
});

describe("integración con el guard real (requireRole)", () => {
  it("GET exige mínimo viewer — exacto", async () => {
    await GET();
    expect(requireRole).toHaveBeenCalledWith("viewer");
  });

  it("POST exige mínimo admin — exacto", async () => {
    h.role = "admin";
    await post({ privateKey: "prv_test_1", publicKey: "pub_test_1" });
    expect(requireRole).toHaveBeenCalledWith("admin");
  });

  it("agent en POST → el guard real lo rechaza con 403", async () => {
    h.role = "agent";
    const res = await post({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
    });
    expect(res.status).toBe(403);
    expect(h.setCalls).toEqual([]);
  });
});

describe("/api/wompi/config — rate limit de ruta de dinero (T6.2)", () => {
  it("GET: presupuesto de lecturas agotado → 429 con Retry-After", async () => {
    for (let i = 0; i < RATE_LIMITS.billingRead.limit; i++) {
      const res = (await GET()) as unknown as Res;
      expect(res.status).toBe(200);
    }
    const limited = (await GET()) as unknown as Res;
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
    // El 429 sale antes de tocar byoa-config de nuevo.
    expect(h.getConfigCalls).toHaveLength(RATE_LIMITS.billingRead.limit);
  });

  it("POST: presupuesto de mutación admin agotado → 429 sin guardar", async () => {
    h.role = "admin";
    const body = { privateKey: "prv_test_1", publicKey: "pub_test_1" };
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) {
      const res = await post(body);
      expect(res.status).toBe(200);
    }
    expect(h.setCalls).toHaveLength(RATE_LIMITS.adminAction.limit);

    const limited = await post(body);
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
    expect(h.setCalls).toHaveLength(RATE_LIMITS.adminAction.limit);
  });
});
