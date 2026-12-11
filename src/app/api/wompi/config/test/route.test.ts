/**
 * POST /api/wompi/config/test — ping BYOA con las claves GUARDADAS.
 *
 * getWompiSecrets se mockea (la capa cifrada tiene sus propios tests)
 * y fetch se stubbea: el test fija el contrato HTTP (401/403), la
 * elección de baseUrl por prefijo de llave, y sobre todo la regla de
 * no-fuga — el `reason` en español nunca incluye el payload del
 * gateway ni las claves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";
import enMessages from "../../../../../../messages/en.json";

const h = vi.hoisted(() => ({
  authError: "none" as "none" | "unauthorized",
  role: "admin" as "viewer" | "agent" | "admin" | "owner",
  client: null as unknown,
  secrets: null as null | {
    status: string;
    publicKey: string;
    privateKey: string;
    webhookSecret: string | null;
  },
  fetchStatus: 200,
  fetchBody: {} as unknown,
  fetchReject: null as Error | null,
  calls: [] as { url: string; init: RequestInit }[],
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

// Integración con el guard REAL (molde config/route.test.ts): el spy
// delega en requireRole de verdad, que corre getCurrentAccount +
// hasMinRole contra el cliente SSR falso.
vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    requireRole: vi.fn(actual.requireRole),
  };
});

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiSecrets: vi.fn(async (accountId: string) => {
    expect(accountId).toBe("acc-sesion");
    return h.secrets;
  }),
}));

import { byoaBaseUrl, POST } from "./route";
import { requireRole } from "@/lib/auth/account";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
};

/** Cliente SSR falso para el guard real (molde config/route.test.ts). */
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
                data: { account_id: "acc-sesion", account_role: h.role },
                error: null,
              };
            }
            return { data: { id: "acc-sesion", name: "Test" }, error: null };
          },
        }),
      }),
    }),
  };
}

const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
  h.calls.push({ url, init });
  if (h.fetchReject) throw h.fetchReject;
  return {
    ok: h.fetchStatus >= 200 && h.fetchStatus < 300,
    status: h.fetchStatus,
    json: async () => h.fetchBody,
  } as unknown as Response;
});

function post() {
  return POST() as unknown as Promise<Res>;
}

const SECRETS = {
  status: "connected",
  publicKey: "pub_test_abcdefgh",
  privateKey: "prv_test_supersecreta",
  webhookSecret: "evt_test_1",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetchMock);
  __resetRateLimitForTests();
  h.authError = "none";
  h.role = "admin";
  h.client = makeFakeSupabase();
  h.secrets = { ...SECRETS };
  h.fetchStatus = 200;
  h.fetchBody = { data: [], metadata: { total: 0 } };
  h.fetchReject = null;
  h.calls = [];
  delete process.env.WOMPI_BASE_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/wompi/config/test", () => {
  it("sin sesión → 401", async () => {
    h.authError = "unauthorized";
    const res = await post();
    expect(res.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rol insuficiente (agent) → 403 sin llamar al gateway", async () => {
    h.role = "agent";
    const res = await post();
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sin claves guardadas → ok:false con reason, sin tocar la red", async () => {
    h.secrets = null;
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(typeof res.body.reason).toBe("string");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gateway responde → ok:true (ping con llave privada, limit 1)", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.calls[0].url).toBe(
      "https://sandbox.wompi.co/v1/payment_links?limit=1",
    );
    expect(h.calls[0].init.headers).toMatchObject({
      Authorization: `Bearer ${SECRETS.privateKey}`,
    });
  });

  it("gateway rechaza las claves (401) → ok:false sin filtrar el payload", async () => {
    h.fetchStatus = 401;
    h.fetchBody = {
      error: {
        type: "INPUT_VALIDATION_ERROR",
        messages: [
          { code: "WRONG_CREDENTIALS", detail: "invalid private key prv_test_supersecreta" },
        ],
      },
    };
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    const wire = JSON.stringify(res.body);
    expect(wire).not.toContain("WRONG_CREDENTIALS");
    expect(wire).not.toContain("INPUT_VALIDATION_ERROR");
    expect(wire).not.toContain(SECRETS.privateKey);
  });

  it("gateway 403 → mapeado a credenciales inválidas, no al genérico", async () => {
    h.fetchStatus = 403;
    h.fetchBody = { error: { type: "FORBIDDEN" } };
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    // El catálogo activo del suite es en (pin de vitest.config): la
    // aserción fija el MAPEO 403 → testInvalidCredentials contra el
    // catálogo importado, no el idioma.
    expect(res.body.reason).toBe(enMessages.Payments.api.testInvalidCredentials);
    expect(res.body.reason).not.toBe(enMessages.Payments.api.testFailed);
    expect(JSON.stringify(res.body)).not.toContain("FORBIDDEN");
  });

  it("gateway caído (500) → ok:false genérico, sin detalles", async () => {
    h.fetchStatus = 500;
    h.fetchBody = { error: { detail: "internal secret stuff" } };
    const res = await post();
    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("internal secret stuff");
  });

  it("fallo de red → ok:false, no 500", async () => {
    h.fetchReject = new Error("ECONNREFUSED");
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("ECONNREFUSED");
  });
});

describe("byoaBaseUrl", () => {
  it("WOMPI_BASE_URL tiene precedencia (túneles/proxies)", () => {
    expect(byoaBaseUrl("pub_prod_x", { WOMPI_BASE_URL: "https://proxy/v1/" })).toBe(
      "https://proxy/v1",
    );
  });

  it("pub_prod_ → producción; cualquier otra cosa → sandbox", () => {
    expect(byoaBaseUrl("pub_prod_abc", {})).toBe(
      "https://production.wompi.co/v1",
    );
    expect(byoaBaseUrl("pub_test_abc", {})).toBe(
      "https://sandbox.wompi.co/v1",
    );
    expect(byoaBaseUrl("rara", {})).toBe("https://sandbox.wompi.co/v1");
  });
});

describe("integración con el guard real (requireRole)", () => {
  it("POST exige mínimo admin — exacto", async () => {
    await post();
    expect(requireRole).toHaveBeenCalledWith("admin");
  });

  it("agent → el guard real lo rechaza con 403, sin ping", async () => {
    h.role = "agent";
    const res = await post();
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/wompi/config/test — rate limit (T6.2)", () => {
  it("presupuesto de mutación admin agotado → 429 sin ping al gateway", async () => {
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) {
      const res = await post();
      expect(res.status).toBe(200);
    }
    const callsAtLimit = h.calls.length;

    const limited = await post();
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
    // El ping N+1 nunca sale a la red.
    expect(h.calls).toHaveLength(callsAtLimit);
  });
});
