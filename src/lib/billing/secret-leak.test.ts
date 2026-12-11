/**
 * Anti-fuga de secretos en las rutas de dinero (T6.2).
 *
 * DOS mitades, como pide la tarea:
 *
 * 1. GREP estático — ningún route handler de /api/wompi/* ni
 *    /api/billing/* puede seleccionar columnas *_enc ni hacer
 *    select("*") sobre las tablas de secretos (wompi_configs y cía).
 *    Los *_enc solo existen para el service role dentro de
 *    byoa-config (cifrados en reposo, 065); una ruta que los
 *    selecciona está a un `NextResponse.json(row)` de filtrarlos.
 *
 * 2. BARRIDO dinámico — se siembran canarios REALMENTE cifrados
 *    (encrypt() con el ENCRYPTION_KEY del vitest config) en
 *    wompi_configs y claves de plataforma en el env, se renderizan
 *    las respuestas de los handlers (GET/POST de billing plans,
 *    subscription, usage, invoices, checkout; GET/POST de wompi
 *    config, config/test y payment-links) y se assertea que ningún
 *    body matchea /prv_|_enc|LEAK_CANARY/ ni contiene los
 *    ciphertext sembrados.
 *
 * Cobertura existente que NO se duplica (se extiende donde faltaba):
 *   - byoa-boundary.test.ts fija quién puede IMPORTAR byoa-config.
 *   - wompi/config/route.test.ts y config/test/route.test.ts ya
 *     assertean no-plaintext con secretos mockeados; acá se corre el
 *     cifrado REAL de punta a punta y se cubre lo que faltaba:
 *     payment-links GET/POST y el barrido del resto de las rutas de
 *     dinero con canarios en DB y env.
 *   - POST /api/billing/checkout serializa el resultado de runCheckout
 *     VERBATIM; el invariante de forma de ese resultado vive en
 *     checkout.test.ts (lib). Acá se barre igual con un result fiel al
 *     real, para fijar que la ruta no le agrega nada del env.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { encrypt } from "@/lib/whatsapp/encryption";

const h = vi.hoisted(() => ({
  ssr: null as unknown,
  admin: null as unknown,
  clientKeysCalls: [] as Record<string, unknown>[],
  gatewayLinkId: "gwlink-leak-1",
  throwGateway: null as Error | null,
  fetchStatus: 200,
  fetchBody: {} as unknown,
  runCheckoutResult: { status: "approved" } as Record<string, unknown>,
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
  createClient: async () => h.ssr,
}));

vi.mock("@/lib/billing/admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

vi.mock("@/lib/wompi/admin-client", () => ({
  supabaseAdmin: () => h.admin,
}));

// Auth falseada con el contexto ya resuelto (molde checkout/route.test):
// la tenancy no es el sujeto de este suite — lo es el contenido del wire.
vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  const ctx = () => ({
    supabase: h.ssr,
    userId: "user-1",
    accountId: "acc-1",
    role: "admin" as const,
    account: { id: "acc-1", name: "Test" },
  });
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ctx()),
    requireRole: vi.fn(async () => ctx()),
  };
});

vi.mock("@/lib/wompi/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wompi/client")>();
  return {
    ...actual,
    createWompiClient: vi.fn((keys: Record<string, unknown>) => {
      h.clientKeysCalls.push(keys);
      return {
        createPaymentLink: vi.fn(async () => {
          if (h.throwGateway) throw h.throwGateway;
          return { id: h.gatewayLinkId };
        }),
      };
    }),
  };
});

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: vi.fn(async () => ({
    messageId: "m-1",
    whatsappMessageId: "wamid-1",
  })),
}));

// Checkout propio (plataforma): gateway + orquestación en el borde.
vi.mock("@/lib/billing/gateway", () => ({
  getPaymentGateway: vi.fn(() => ({
    provider: "wompi",
    getAcceptance: async () => ({
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      termsUrl: "https://wompi.co/terminos.pdf",
      habeasDataUrl: "https://wompi.co/habeas.pdf",
    }),
  })),
}));

vi.mock("@/lib/billing/checkout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/checkout")>();
  return {
    ...actual,
    runCheckout: vi.fn(async () => h.runCheckoutResult),
  };
});

import { GET as getPlans } from "@/app/api/billing/plans/route";
import { GET as getSubscription } from "@/app/api/billing/subscription/route";
import { GET as getUsage } from "@/app/api/billing/usage/route";
import { GET as getInvoices } from "@/app/api/billing/invoices/route";
import {
  GET as getCheckout,
  POST as postCheckout,
} from "@/app/api/billing/checkout/route";
import { GET as getWompiConfig, POST as postWompiConfig } from "@/app/api/wompi/config/route";
import { POST as postConfigTest } from "@/app/api/wompi/config/test/route";
import {
  GET as getPaymentLinks,
  POST as postPaymentLink,
} from "@/app/api/wompi/payment-links/route";
import { currentPeriodKey } from "@/lib/billing/usage";
import { WompiApiError } from "@/lib/wompi/client";

type Res = { status: number; body: Record<string, unknown> };

// ------------------------------------------------------------
// Canarios: secretos reales (cifrados con el encrypt() de producción)
// ------------------------------------------------------------

const PRIVATE_KEY = "prv_test_LEAK_CANARY";
const WEBHOOK_SECRET = "evt_LEAK_CANARY";
const ENV_PRIVATE_KEY = "prv_test_ENV_LEAK_CANARY";
const ENV_INTEGRITY_KEY = "int_LEAK_CANARY";
const PUBLIC_KEY = "pub_test_leakpub1";

/** Ningún body puede matchear esto: ni plaintext de llave privada, ni
 *  nombres de columna cifrados, ni las canarias. */
const SECRET_RE = /prv_|_enc|LEAK_CANARY|int_LEAK/;

let privateKeyEnc: string;
let webhookSecretEnc: string;

let adminTables: FakeTables;

function seed() {
  privateKeyEnc = encrypt(PRIVATE_KEY);
  webhookSecretEnc = encrypt(WEBHOOK_SECRET);
  const period = currentPeriodKey();

  adminTables = {
    subscriptions: [
      {
        id: "sub-1",
        account_id: "acc-1",
        plan_id: "pro",
        status: "active",
        trial_ends_at: null,
        current_period_start: "2026-12-01T00:00:00Z",
        current_period_end: "2027-01-01T00:00:00Z",
        cancel_at_period_end: false,
        payment_provider: "wompi",
      },
    ],
    plans: [
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1500000,
        modules: ["crm_ai", "collections"],
        max_agents: null,
        max_conversations_mo: null,
        is_active: true,
        sort_order: 1,
      },
    ],
    usage_counters: [
      { account_id: "acc-1", period, metric: "ai_messages", used: 7 },
    ],
    wompi_configs: [
      {
        account_id: "acc-1",
        status: "connected",
        public_key: PUBLIC_KEY,
        private_key_enc: privateKeyEnc,
        webhook_secret_enc: webhookSecretEnc,
      },
    ],
  };

  const adminBase = createFakeDb(adminTables);
  // hasModule (requireModule) necesita data:true de la RPC; y
  // setWompiConfig (real, byoa-config) necesita upsert, que el
  // fake-db base no trae — merge mínimo fiel a Postgres.
  h.admin = {
    from: (table: string) => {
      const wrapped: Record<string, unknown> = { ...adminBase.from(table) };
      wrapped.upsert = (
        values: Record<string, unknown>,
        opts?: { onConflict?: string },
      ) => {
        adminTables[table] ??= [];
        const key = opts?.onConflict ?? "id";
        const existing = adminTables[table].find((r) => r[key] === values[key]);
        if (existing) Object.assign(existing, structuredClone(values));
        else adminTables[table].push(structuredClone(values));
        return Promise.resolve({ data: null, error: null });
      };
      return wrapped;
    },
    rpc: async (fn: string) =>
      fn === "account_has_module"
        ? { data: true, error: null }
        : { data: null, error: null },
  };

  h.ssr = createFakeDb({
    profiles: [{ user_id: "user-1", email: "owner@example.com" }],
    plans: [
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1500000,
        modules: ["crm_ai", "collections"],
        max_agents: null,
        max_conversations_mo: null,
        is_active: true,
        sort_order: 1,
      },
    ],
    billing_invoices: [
      {
        id: "inv-1",
        account_id: "acc-1",
        number: "SUB-2026-000001",
        amount_cop: 150000,
        status: "paid",
        period_start: "2026-11-01",
        period_end: "2026-11-30",
        due_date: "2026-12-05",
        paid_at: "2026-12-01T10:00:00Z",
        created_at: "2026-11-01T00:00:00Z",
      },
    ],
    payment_links: [
      {
        id: "link-1",
        account_id: "acc-1",
        contact_id: "c-1",
        deal_id: null,
        gateway_link_id: "gwlink-seed-1",
        name: "Link existente",
        amount_cents: 1000,
        currency: "COP",
        status: "open",
        request_id: null,
        paid_at: null,
        sent_at: null,
        created_at: "2026-12-01T00:00:00Z",
      },
    ],
    contacts: [{ id: "c-1", account_id: "acc-1", name: "Ana" }],
    deals: [{ id: "d-1", account_id: "acc-1", contact_id: "c-1" }],
    conversations: [{ id: "conv-1", account_id: "acc-1", contact_id: "c-1" }],
  });
}

/** El assert central del barrido: ni plaintext, ni ciphertext, ni
 *  nombres de columna *_enc, ni canarias del env. */
function expectNoSecrets(res: Res) {
  const wire = JSON.stringify(res.body);
  expect(wire, `respuesta con material secreto: ${wire}`).not.toMatch(SECRET_RE);
  expect(wire).not.toContain(privateKeyEnc);
  expect(wire).not.toContain(webhookSecretEnc);
  expect(wire).not.toContain(PRIVATE_KEY);
  expect(wire).not.toContain(WEBHOOK_SECRET);
  expect(wire).not.toContain(ENV_PRIVATE_KEY);
  expect(wire).not.toContain(ENV_INTEGRITY_KEY);
}

const fetchMock = vi.fn(async () => ({
  ok: h.fetchStatus >= 200 && h.fetchStatus < 300,
  status: h.fetchStatus,
  json: async () => h.fetchBody,
}) as unknown as Response);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetchMock);
  __resetRateLimitForTests();
  seed();
  h.clientKeysCalls = [];
  h.gatewayLinkId = "gwlink-leak-1";
  h.throwGateway = null;
  h.fetchStatus = 200;
  h.fetchBody = { data: [], metadata: { total: 0 } };
  h.runCheckoutResult = {
    status: "approved",
    invoice: { id: "inv-1", number: "SUB-2026-000001", amountCop: 150000 },
    subscriptionId: "sub-1",
  };
  process.env.WOMPI_PRIVATE_KEY = ENV_PRIVATE_KEY;
  process.env.WOMPI_PUBLIC_KEY = "pub_test_env_leak";
  process.env.WOMPI_INTEGRITY_KEY = ENV_INTEGRITY_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.WOMPI_PRIVATE_KEY;
  delete process.env.WOMPI_PUBLIC_KEY;
  delete process.env.WOMPI_INTEGRITY_KEY;
  delete process.env.WOMPI_BASE_URL;
});

// ------------------------------------------------------------
// 1. Grep estático de los route handlers de dinero
// ------------------------------------------------------------

function collectMoneyRoutes(): string[] {
  const srcDir = join(process.cwd(), "src");
  const roots = [
    join(srcDir, "app/api/wompi"),
    join(srcDir, "app/api/billing"),
  ];
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return walk(full);
      return entry === "route.ts" ? [full] : [];
    });
  return roots.flatMap(walk);
}

/** Predicado del grep anti-fuga sobre el source de un route handler:
 *  verdadero cuando el código accede a material cifrado —
 *  (a) cualquier select() de columnas *_enc, o
 *  (b) select('*') sobre wompi_configs, o
 *  (c) select() VACÍO sobre wompi_configs: en supabase-js equivale a
 *      todas las columnas, private_key_enc y webhook_secret_enc
 *      incluidas (FIX 2, D2b). */
function hasSecretColumnAccess(source: string): boolean {
  return (
    /\.select\(\s*["'`][^"'`]*_enc/.test(source) ||
    /from\(\s*["']wompi_configs["']\s*\)\s*\.select\(\s*["']\*/.test(source) ||
    /from\(\s*["']wompi_configs["']\s*\)\s*\.select\(\s*\)/.test(source)
  );
}

describe("grep anti-fuga: test del test (D2b)", () => {
  it("detecta select de columnas *_enc", () => {
    expect(
      hasSecretColumnAccess(
        `db.from("wompi_configs").select("status, private_key_enc").eq("account_id", id)`,
      ),
    ).toBe(true);
  });

  it("detecta select('*') sobre wompi_configs", () => {
    expect(
      hasSecretColumnAccess(`db.from("wompi_configs").select("*")`),
    ).toBe(true);
    expect(
      hasSecretColumnAccess(`db.from('wompi_configs').select('*')`),
    ).toBe(true);
  });

  it("detecta select() VACÍO sobre wompi_configs (equivale a '*')", () => {
    expect(
      hasSecretColumnAccess(`db.from("wompi_configs").select()`),
    ).toBe(true);
    expect(
      hasSecretColumnAccess(`db.from('wompi_configs').select( )`),
    ).toBe(true);
  });

  it("no da falso positivo con selects explícitos seguros", () => {
    expect(
      hasSecretColumnAccess(
        `db.from("wompi_configs").select("status, public_key")`,
      ),
    ).toBe(false);
    expect(
      hasSecretColumnAccess(`db.from("payment_links").select("*")`),
    ).toBe(false);
    expect(hasSecretColumnAccess(`db.from("plans").select()`)).toBe(false);
  });
});

describe("grep anti-fuga: routes de wompi/billing (T6.2)", () => {
  it("ningún handler selecciona columnas *_enc ni hace select('*') de wompi_configs", () => {
    const routes = collectMoneyRoutes();
    // El scan no puede vaciarse (molde byoa-boundary.test.ts).
    expect(routes.length).toBeGreaterThanOrEqual(7);

    const srcDir = join(process.cwd(), "src");
    const offenders = routes
      .filter((file) => hasSecretColumnAccess(readFileSync(file, "utf8")))
      .map((file) => relative(srcDir, file));

    expect(
      offenders,
      "los *_enc (private_key_enc, webhook_secret_enc) solo pueden leerse " +
        "vía byoa-config con service role; una ruta que los selecciona " +
        "está a un json(row) de filtrarlos. Offenders: " +
        JSON.stringify(offenders),
    ).toEqual([]);
  });
});

// ------------------------------------------------------------
// 2. Barrido dinámico de respuestas
// ------------------------------------------------------------

describe("barrido dinámico: ninguna respuesta de dinero serializa secretos (T6.2)", () => {
  it("GET /api/billing/{plans,subscription,usage,invoices}", async () => {
    for (const res of [
      (await getPlans()) as unknown as Res,
      (await getSubscription()) as unknown as Res,
      (await getUsage()) as unknown as Res,
      (await getInvoices()) as unknown as Res,
    ]) {
      expect(res.status).toBe(200);
      expectNoSecrets(res);
    }
  });

  it("GET /api/billing/checkout expone SOLO la llave pública del env", async () => {
    const res = (await getCheckout()) as unknown as Res;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: true,
      publicKey: "pub_test_env_leak",
    });
    expectNoSecrets(res);
  });

  it("POST /api/billing/checkout devuelve el result verbatim, sin material del env", async () => {
    const res = (await postCheckout(
      new Request("http://t/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({
          planId: "pro",
          cardToken: "tok_test_1",
          acceptanceToken: "tok-terms",
          acceptPersonalAuth: "tok-habeas",
        }),
      }),
    )) as unknown as Res;
    expect(res.status).toBe(200);
    expectNoSecrets(res);
  });

  it("GET+POST /api/wompi/config: vista segura con cifrado REAL de punta a punta", async () => {
    const get = (await getWompiConfig()) as unknown as Res;
    expect(get.status).toBe(200);
    expect(get.body.config).toEqual({
      status: "connected",
      publicKeyMasked: `pub_test_••••••••${PUBLIC_KEY.slice(-4)}`,
      hasPrivateKey: true,
      hasWebhookSecret: true,
    });
    expectNoSecrets(get);

    const post = (await postWompiConfig(
      new Request("http://t/api/wompi/config", {
        method: "POST",
        body: JSON.stringify({
          privateKey: PRIVATE_KEY,
          publicKey: PUBLIC_KEY,
          webhookSecret: WEBHOOK_SECRET,
        }),
      }),
    )) as unknown as Res;
    expect(post.status).toBe(200);
    expectNoSecrets(post);
  });

  it("POST /api/wompi/config/test: ni el ok ni el reason filtran las claves descifradas", async () => {
    const ok = (await postConfigTest()) as unknown as Res;
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true });
    expectNoSecrets(ok);

    // Wompi 401 con un payload que REPITE la llave privada: el reason
    // en español debe ser genérico, jamás el eco del gateway.
    h.fetchStatus = 401;
    h.fetchBody = {
      error: {
        type: "INPUT_VALIDATION_ERROR",
        messages: [{ detail: `credenciales inválidas ${PRIVATE_KEY}` }],
      },
    };
    const failed = (await postConfigTest()) as unknown as Res;
    expect(failed.status).toBe(200);
    expect(failed.body.ok).toBe(false);
    expectNoSecrets(failed);
  });

  it("GET+POST /api/wompi/payment-links: la cobertura que faltaba (cobro BYOA)", async () => {
    const post = (await postPaymentLink(
      new Request("http://t/api/wompi/payment-links", {
        method: "POST",
        body: JSON.stringify({
          contactId: "c-1",
          dealId: "d-1",
          conversationId: "conv-1",
          amountCents: 50_000,
          name: "Cobro canario",
        }),
      }),
    )) as unknown as Res;
    expect(post.status).toBe(201);
    expect(post.body).toMatchObject({
      url: "https://checkout.wompi.co/l/gwlink-leak-1",
      gatewayLinkId: "gwlink-leak-1",
      sent: true,
    });
    expectNoSecrets(post);
    // El gateway recibió las claves descifradas (uso legítimo) — la
    // respuesta NO (assert de arriba). Fijamos el contraste:
    expect(h.clientKeysCalls).toEqual([
      { publicKey: PUBLIC_KEY, privateKey: PRIVATE_KEY },
    ]);

    // Error del gateway con payload que incluye la clave: el 502 es
    // genérico, sin eco.
    h.throwGateway = new WompiApiError(422, {
      message: `INPUT_VALIDATION_ERROR ${PRIVATE_KEY}`,
    });
    const failed = (await postPaymentLink(
      new Request("http://t/api/wompi/payment-links", {
        method: "POST",
        body: JSON.stringify({
          contactId: "c-1",
          amountCents: 60_000,
          name: "Cobro que falla",
        }),
      }),
    )) as unknown as Res;
    expect(failed.status).toBe(502);
    expectNoSecrets(failed);

    const get = (await getPaymentLinks(
      new Request("http://t/api/wompi/payment-links"),
    )) as unknown as Res;
    expect(get.status).toBe(200);
    expect((get.body.links as unknown[]).length).toBeGreaterThanOrEqual(1);
    expectNoSecrets(get);
  });
});
