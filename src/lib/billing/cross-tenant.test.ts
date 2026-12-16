/**
 * Propiedad cross-tenant de las rutas de dinero (T6.2).
 *
 * Suite de PROPIEDAD, no de casos sueltos: con DOS cuentas fake
 * (acc-A / acc-B) sembradas en las MISMAS tablas, cada batería recorre
 * las rutas de billing + wompi BYOA con la sesión de una cuenta y
 * assertea tres invariantes sobre TODAS las llamadas:
 *
 *   1. FILTROS — cada query del fake a una tabla tenant-scoped lleva
 *      el filtro de la cuenta en sesión (account_id, o user_id en
 *      profiles). El registro de filtros del wrapper hace visible una
 *      regresión del tipo "se cayó el .eq('account_id')" aunque la
 *      respuesta de ese test siguiera pareciendo correcta.
 *   2. RESPUESTAS — ningún body devuelve filas/ids/valores de la otra
 *      cuenta (responses vacías o 404 cruzados: contact/deal/
 *      conversation ajenos no existen para el caller).
 *   3. NO-MUTACIÓN — las filas de la otra cuenta (payment_links,
 *      wompi_configs, subscriptions, usage_counters, billing_invoices,
 *      contacts/deals/conversations) quedan byte-a-byte iguales tras
 *      la batería completa (deep-equal contra snapshot).
 *
 * Cobertura de tablas: las de billing (subscriptions, usage_counters,
 * billing_invoices, plans) Y las de BYOA (payment_links, wompi_configs).
 *
 * POST /api/billing/checkout (D2b FIX 4) corre la orquestación REAL
 * (runCheckout) contra el fake fiel compartido con checkout.test.ts
 * (checkout-db.test-helper: .eq() encadenados, UNIQUE(number),
 * UPDATE condicional). Sus queries internas by-id (updates de invoice/
 * sub cuyo id proviene de un select scoped) no llevan account_id
 * explícito: la propiedad ahí es de PROVENANCE — ningún filtro
 * id/number puede apuntar a una fila de la otra cuenta.
 *
 * Capas REALES (sin reimplementar política en mocks): guards de
 * src/lib/auth/account, require-module, subscription/usage cores,
 * byoa-config con encrypt/decrypt real (ENCRYPTION_KEY del vitest
 * config), el core collections/payment-links y runCheckout. Solo se
 * fakean la DB (wrapper sobre fake-db.test-helper que REGISTRA
 * filtros), el cliente HTTP de Wompi, el gateway de plataforma y el
 * envío de WhatsApp — los bordes de red.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createFakeDb,
  type FakeTables,
} from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import { encrypt } from "@/lib/whatsapp/encryption";

const h = vi.hoisted(() => ({
  session: "A" as "A" | "B",
  admin: null as unknown,
  ssr: null as unknown,
  gateway: null as unknown,
  clientKeysCalls: [] as Record<string, unknown>[],
  sendCalls: [] as { accountId: string; params: Record<string, unknown> }[],
  gatewaySeq: 0,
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

// Borde de red 1: gateway Wompi. Se conservan paymentLinkUrl y
// WompiApiError reales; createWompiClient registra las claves que
// recibe (propiedad: jamás las de la otra cuenta).
vi.mock("@/lib/wompi/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wompi/client")>();
  return {
    ...actual,
    createWompiClient: vi.fn((keys: Record<string, unknown>) => {
      h.clientKeysCalls.push(keys);
      return {
        createPaymentLink: vi.fn(async () => {
          h.gatewaySeq += 1;
          return { id: `gwlink-${h.gatewaySeq}` };
        }),
      };
    }),
  };
});

// Borde de red 2: envío a WhatsApp.
vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: vi.fn(
    async (
      _db: unknown,
      accountId: string,
      params: Record<string, unknown>,
    ) => {
      h.sendCalls.push({ accountId, params });
      return { messageId: "m-1", whatsappMessageId: "wamid-1" };
    },
  ),
}));

// Borde de red 3: gateway de plataforma del checkout propio (D2b FIX 4).
// El fake compartido con checkout.test.ts registra createSource/getSource/
// charge para assertear que una sesión jamás cobra datos de la otra.
vi.mock("@/lib/billing/gateway", () => ({
  getPaymentGateway: vi.fn(() => h.gateway),
}));

import { GET as getPlans } from "@/app/api/billing/plans/route";
import { GET as getAiUsage } from "@/app/api/ai/usage/route";
import { claimAiReplyQuota } from "@/lib/ai/quota";
import { GET as getSubscription } from "@/app/api/billing/subscription/route";
import { GET as getUsage } from "@/app/api/billing/usage/route";
import { GET as getConversationQuota } from "@/app/api/billing/conversation-quota/route";
import { GET as getInvoices } from "@/app/api/billing/invoices/route";
import { GET as getAddons } from "@/app/api/billing/addons/route";
import { POST as postCheckout } from "@/app/api/billing/checkout/route";
import {
  GET as getPaymentLinks,
  POST as postPaymentLink,
} from "@/app/api/wompi/payment-links/route";
import {
  GET as getWompiConfig,
  POST as postWompiConfig,
} from "@/app/api/wompi/config/route";
import { currentPeriodKey } from "@/lib/billing/usage";
import {
  makeCheckoutDb,
  makeFakeGateway,
} from "@/lib/billing/checkout-db.test-helper";

type Res = { status: number; body: Record<string, unknown> };

// ------------------------------------------------------------
// Las dos cuentas fake
// ------------------------------------------------------------

const SESSIONS = {
  A: { userId: "user-A", accountId: "acc-A" },
  B: { userId: "user-B", accountId: "acc-B" },
} as const;

type SessionKey = keyof typeof SESSIONS;

const OTHER: Record<SessionKey, SessionKey> = { A: "B", B: "A" };

/** Claves canarias por cuenta: si una respuesta o una llamada al
 *  gateway lleva la canaria ajena, hay fuga cross-tenant. */
const PRIVATE_KEYS = { A: "prv_test_A_CANARY", B: "prv_test_B_CANARY" };
const PUBLIC_KEYS = { A: "pub_test_aaa11111", B: "pub_test_bbb22222" };
const WEBHOOK_SECRETS = { A: "evt_A_CANARY", B: "evt_B_CANARY" };
const USAGE_USED = { A: 4242, B: 8484 };

// ------------------------------------------------------------
// Fake DB con registro de filtros (inspección de la propiedad 1)
// ------------------------------------------------------------

type QueryRecord = {
  db: "ssr" | "admin";
  table: string;
  filters: [string, unknown][];
  op: "select" | "insert" | "update" | "delete" | "upsert";
  values?: unknown;
};

type RpcCall = { fn: string; params: Record<string, unknown> };

/** Tablas tenant-scoped y su columna de scope. `plans` queda FUERA
 *  (catálogo global por diseño); `profiles` scopea por user_id y
 *  `accounts` por id. */
const SESSION_SCOPE: Record<
  string,
  { column: string; by: "account" | "user" }
> = {
  profiles: { column: "user_id", by: "user" },
  accounts: { column: "id", by: "account" },
  billing_invoices: { column: "account_id", by: "account" },
  payment_links: { column: "account_id", by: "account" },
  contacts: { column: "account_id", by: "account" },
  deals: { column: "account_id", by: "account" },
  conversations: { column: "account_id", by: "account" },
  subscriptions: { column: "account_id", by: "account" },
  usage_counters: { column: "account_id", by: "account" },
  ai_conversation_usage: { column: "account_id", by: "account" },
  conversation_quota_usage: { column: "account_id", by: "account" },
  ai_addon_purchases: { column: "account_id", by: "account" },
  wompi_configs: { column: "account_id", by: "account" },
};

/** Parámetro de cuenta de CADA rpc que las rutas de dinero pueden
 *  alcanzar (FIX 1, D2b: antes solo se validaba account_has_module y
 *  cualquier otra rpc con cuenta ajena — o sin args — quedaba verde
 *  porque el fake devuelve {data:null} en silencio). Las tres comparten
 *  `target_account_id` (convención de las RPCs de 061/062); una rpc
 *  nueva debe documentarse acá o en la allowlist de abajo. */
const RPC_ACCOUNT_PARAM: Record<string, string> = {
  account_has_module: "target_account_id",
  account_allows_byok: "target_account_id",
  increment_usage: "target_account_id",
  start_trial: "target_account_id",
  record_inbound_conversation_usage: "p_account_id",
  grant_ai_addon_purchase: "p_account_id",
};

/** Allowlist EXPLÍCITA y documentada de rpcs legítimas SIN parámetro
 *  de cuenta. Hoy NINGUNA de las rutas de dinero la necesita: toda rpc
 *  del ciclo de billing opera sobre una cuenta. Si una futura rpc es
 *  transversal de verdad, agregarla acá con la justificación al lado. */
const RPC_WITHOUT_ACCOUNT_ALLOWLIST: string[] = [];

function createRecordingDb(
  tables: FakeTables,
  log: QueryRecord[],
  db: "ssr" | "admin",
  rpcCalls: RpcCall[],
) {
  const inner = createFakeDb(tables);
  return {
    from: (table: string) => {
      const rec: QueryRecord = { db, table, filters: [], op: "select" };
      log.push(rec);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b = inner.from(table) as Record<string, any>;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wrap: Record<string, any> = {};
      const passthrough =
        (name: string) =>
        (...args: unknown[]) => {
          b[name](...args);
          return wrap;
        };
      for (const m of ["select", "is", "filter", "order", "limit", "range", "gte", "gt"]) {
        wrap[m] = passthrough(m);
      }
      wrap.eq = (col: string, val: unknown) => {
        rec.filters.push([col, val]);
        b.eq(col, val);
        return wrap;
      };
      wrap.in = (col: string, vals: unknown) => {
        rec.filters.push([col, vals]);
        b.in(col, vals);
        return wrap;
      };
      wrap.update = (values: unknown) => {
        rec.op = "update";
        rec.values = values;
        b.update(values);
        return wrap;
      };
      wrap.delete = () => {
        rec.op = "delete";
        b.delete();
        return wrap;
      };
      wrap.insert = (values: unknown) => {
        rec.op = "insert";
        rec.values = values;
        b.insert(values);
        return wrap;
      };
      // upsert no existe en el fake-db base: setWompiConfig lo usa con
      // onConflict account_id. Merge mínimo fiel a Postgres.
      wrap.upsert = (
        values: Record<string, unknown>,
        opts?: { onConflict?: string },
      ) => {
        rec.op = "upsert";
        rec.values = values;
        tables[table] ??= [];
        const key = opts?.onConflict ?? "id";
        const existing = tables[table].find((r) => r[key] === values[key]);
        if (existing) Object.assign(existing, structuredClone(values));
        else tables[table].push(structuredClone(values));
        return Promise.resolve({ data: null, error: null });
      };
      wrap.maybeSingle = async () => b.maybeSingle();
      wrap.then = (resolve: (r: unknown) => unknown) => b.then(resolve);
      return wrap;
    },
    rpc: async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      if (fn === "account_has_module") return { data: true, error: null };
      return { data: null, error: null };
    },
  };
}

// ------------------------------------------------------------
// Sembrado: las DOS cuentas en las mismas tablas
// ------------------------------------------------------------

let queryLog: QueryRecord[];
let rpcCalls: RpcCall[];
let adminTables: FakeTables;
let ssrTables: FakeTables;

function seed() {
  const period = currentPeriodKey();
  adminTables = {
    subscriptions: (["A", "B"] as const).map((s) => ({
      id: `sub-${s}`,
      account_id: `acc-${s}`,
      plan_id: s === "A" ? "pro" : "starter",
      status: "active",
      trial_ends_at: null,
      current_period_start: "2026-12-01T00:00:00Z",
      current_period_end: "2027-01-01T00:00:00Z",
      cancel_at_period_end: false,
      payment_provider: "wompi",
    })),
    plans: [
      {
        id: "starter",
        name: "Starter",
        price_cop_monthly: 90000,
        price_cop_yearly: 900000,
        modules: ["crm_ai", "collections"],
        max_agents: 2,
        max_conversations_mo: 1000,
        ai_conversations_mo: 30,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
        is_active: true,
        is_free: false,
        allow_byok: false,
        allow_ai_packs: true,
        included_seats: 2,
        extra_seat_price_cop_monthly: null,
        extra_seat_price_cop_yearly: null,
        sort_order: 1,
      },
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1500000,
        modules: ["crm_ai", "collections", "scheduling"],
        max_agents: null,
        max_conversations_mo: null,
        ai_conversations_mo: 100,
        ai_messages_mo: null,
        ai_max_per_conversation: 10,
        is_active: true,
        is_free: false,
        allow_byok: false,
        allow_ai_packs: true,
        included_seats: 5,
        extra_seat_price_cop_monthly: null,
        extra_seat_price_cop_yearly: null,
        sort_order: 2,
      },
      {
        id: "business",
        name: "Business",
        price_cop_monthly: 249000,
        price_cop_yearly: 2490000,
        modules: ["crm_ai", "collections", "scheduling", "dian", "parser"],
        max_agents: null,
        max_conversations_mo: null,
        ai_conversations_mo: null,
        ai_messages_mo: 10000,
        ai_max_per_conversation: 10,
        is_active: true,
        is_free: false,
        allow_byok: true,
        allow_ai_packs: false,
        included_seats: 2,
        extra_seat_price_cop_monthly: 69000,
        extra_seat_price_cop_yearly: 690000,
        sort_order: 3,
      },
    ],
    accounts: (["A", "B"] as const).map((s) => ({
      id: `acc-${s}`,
      ai_max_per_conversation_override: s === "A" ? 40 : 25,
    })),
    usage_counters: (["A", "B"] as const).map((s) => ({
      account_id: `acc-${s}`,
      period,
      metric: "ai_messages",
      used: USAGE_USED[s],
    })),
    ai_conversation_usage: (["A", "B"] as const).map((s) => ({
      account_id: `acc-${s}`,
      conversation_id: `conv-${s}`,
      period,
      created_at: "2026-12-01T00:00:00Z",
    })),
    conversation_quota_usage: (["A", "B"] as const).map((s) => ({
      account_id: `acc-${s}`,
      conversation_id: `conv-${s}`,
      period,
      within_quota: true,
    })),
    ai_addon_packs: [
      {
        id: "ai_conv_10",
        name: "Paquete de 10 conversaciones IA",
        description: null,
        metric: "ai_conversations",
        quantity: 10,
        price_cop: 30000,
        is_active: true,
        sort_order: 1,
      },
    ],
    ai_addon_purchases: (["A", "B"] as const).map((s) => ({
      id: `pur-${s}`,
      account_id: `acc-${s}`,
      pack_id: "ai_conv_10",
      quantity: 10,
      amount_cop: 30000,
      period,
      expires_at: "2099-01-01T00:00:00Z",
      status: "paid",
      remaining: s === "A" ? 7 : 4,
      payment_source_id: null,
      gateway_reference: `ADD-pur-${s}`,
      gateway_transaction_id: `txn-add-${s}`,
      invoice_id: null,
      failure_code: null,
      attempts: 1,
      session_expires_at: null,
      created_at: "2026-12-01T00:00:00Z",
      paid_at: "2026-12-01T01:00:00Z",
      updated_at: "2026-12-01T01:00:00Z",
    })),
    wompi_configs: (["A", "B"] as const).map((s) => ({
      account_id: `acc-${s}`,
      status: "connected",
      public_key: PUBLIC_KEYS[s],
      private_key_enc: encrypt(PRIVATE_KEYS[s]),
      webhook_secret_enc: encrypt(WEBHOOK_SECRETS[s]),
    })),
  };
  ssrTables = {
    profiles: (["A", "B"] as const).map((s) => ({
      user_id: `user-${s}`,
      account_id: `acc-${s}`,
      account_role: "admin",
      // checkout POST lee el email del perfil del caller (recibo).
      email: `owner-${s.toLowerCase()}@example.com`,
    })),
    accounts: (["A", "B"] as const).map((s) => ({
      id: `acc-${s}`,
      name: `Cuenta ${s}`,
      ai_max_per_conversation_override: s === "A" ? 40 : 25,
    })),
    plans: structuredClone(adminTables.plans),
    billing_invoices: (["A", "B"] as const).map((s) => ({
      id: `inv-${s}`,
      account_id: `acc-${s}`,
      number: `SUB-2026-00000${s === "A" ? 1 : 2}`,
      amount_cop: 150000,
      status: "paid",
      period_start: "2026-11-01",
      period_end: "2026-11-30",
      due_date: "2026-12-05",
      paid_at: "2026-12-01T10:00:00Z",
      created_at: "2026-11-01T00:00:00Z",
    })),
    payment_links: (["A", "B"] as const).map((s) => ({
      id: `link-${s}`,
      account_id: `acc-${s}`,
      contact_id: `c-${s}`,
      deal_id: null,
      gateway_link_id: `gwlink-seed-${s}`,
      name: `Link ${s}`,
      amount_cents: 1000,
      currency: "COP",
      status: "open",
      request_id: null,
      paid_at: null,
      sent_at: null,
      created_at: s === "A" ? "2026-12-01T00:00:00Z" : "2026-12-02T00:00:00Z",
    })),
    contacts: (["A", "B"] as const).map((s) => ({
      id: `c-${s}`,
      account_id: `acc-${s}`,
      name: `Contacto ${s}`,
    })),
    deals: (["A", "B"] as const).map((s) => ({
      id: `d-${s}`,
      account_id: `acc-${s}`,
      contact_id: `c-${s}`,
      value: 50000,
    })),
    conversations: (["A", "B"] as const).map((s) => ({
      id: `conv-${s}`,
      account_id: `acc-${s}`,
      contact_id: `c-${s}`,
    })),
  };

  queryLog = [];
  rpcCalls = [];
  h.admin = createRecordingDb(adminTables, queryLog, "admin", rpcCalls);
  const ssr = createRecordingDb(ssrTables, queryLog, "ssr", rpcCalls);
  h.ssr = {
    ...ssr,
    auth: {
      getUser: async () => ({
        data: { user: { id: SESSIONS[h.session].userId } },
        error: null,
      }),
    },
  };
}

/** Filas de la cuenta `s` en TODAS las tablas (admin + ssr), con la
 *  tabla de origen para el deep-equal de no-mutación. */
function rowsOf(s: SessionKey) {
  return Object.entries({ ...adminTables, ...ssrTables }).flatMap(
    ([table, rows]) =>
      rows
        .filter((r) => r.account_id === `acc-${s}`)
        .map((r) => ({ table, row: structuredClone(r) })),
  );
}

// ------------------------------------------------------------
// Asserts de propiedad
// ------------------------------------------------------------

function expectScopedQueries(s: SessionKey) {
  const session = SESSIONS[s];
  const scoped = queryLog.filter((r) => r.table in SESSION_SCOPE);
  // El scan no puede vaciarse: la batería SIEMPRE toca tablas scoped.
  expect(scoped.length).toBeGreaterThan(0);
  for (const rec of scoped) {
    const spec = SESSION_SCOPE[rec.table];
    const expected =
      spec.by === "user" ? session.userId : session.accountId;
    if (rec.op === "insert" || rec.op === "upsert") {
      const values = (
        Array.isArray(rec.values) ? rec.values[0] : rec.values
      ) as Record<string, unknown>;
      expect(
        values?.[spec.column],
        `${rec.db}:${rec.table} ${rec.op} sin scope — values: ${JSON.stringify(values)}`,
      ).toBe(expected);
    } else {
      const hasScope = rec.filters.some(
        ([c, v]) => c === spec.column && v === expected,
      );
      expect(
        hasScope,
        `${rec.db}:${rec.table} ${rec.op} sin filtro ${spec.column}=${expected} — filtros: ${JSON.stringify(rec.filters)}`,
      ).toBe(true);
    }
  }
  // RPCs: TODAS — no solo las de gating — deben viajar con la cuenta
  // de la sesión. Una rpc fuera de las dos listas es rojo por diseño:
  // obliga a clasificarla (parámetro de cuenta o allowlist documentada)
  // en vez de pasar en silencio con {data:null} del fake.
  for (const call of rpcCalls) {
    const param = RPC_ACCOUNT_PARAM[call.fn];
    if (param === undefined) {
      expect(
        RPC_WITHOUT_ACCOUNT_ALLOWLIST,
        `rpc('${call.fn}') no está clasificada: agregala a RPC_ACCOUNT_PARAM ` +
          `con su parámetro de cuenta, o a la allowlist documentada si es ` +
          `legítimamente transversal. Params vistos: ${JSON.stringify(call.params)}`,
      ).toContain(call.fn);
      continue;
    }
    expect(
      call.params[param],
      `rpc('${call.fn}') viajó con cuenta ajena o sin cuenta: ${JSON.stringify(call.params)}`,
    ).toBe(session.accountId);
  }
}

function expectWireClean(wire: string, other: SessionKey) {
  expect(wire).not.toContain(`acc-${other}`);
  expect(wire).not.toMatch(/prv_|_enc|CANARY/);
}

async function postLink(body: Record<string, unknown>): Promise<Res> {
  return (await postPaymentLink(
    new Request("http://t/api/wompi/payment-links", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    }),
  )) as unknown as Res;
}

async function getLinks(): Promise<Res> {
  return (await getPaymentLinks(
    new Request("http://t/api/wompi/payment-links"),
  )) as unknown as Res;
}

async function postConfig(body: Record<string, unknown>): Promise<Res> {
  return (await postWompiConfig(
    new Request("http://t/api/wompi/config", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  )) as unknown as Res;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.clientKeysCalls = [];
  h.sendCalls = [];
  h.gatewaySeq = 0;
  h.gateway = makeFakeGateway();
  seed();
});

// ------------------------------------------------------------
// La batería, corrida con cada sesión (A y B — simetría)
// ------------------------------------------------------------

describe.each(["A", "B"] as SessionKey[])(
  "propiedad cross-tenant — sesión %s",
  (s) => {
    const other = OTHER[s];
    const me = SESSIONS[s];

    it("GET billing (plans/subscription/usage/invoices) solo devuelve filas propias", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const plans = (await getPlans()) as unknown as Res;
      expect(plans.status).toBe(200);
      expectWireClean(JSON.stringify(plans.body), other);

      const sub = (await getSubscription()) as unknown as Res;
      expect(sub.status).toBe(200);
      const subBody = sub.body.subscription as Record<string, unknown>;
      expect(subBody.id).toBe(`sub-${s}`);
      expect(subBody.accountId).toBe(me.accountId);
      const subWire = JSON.stringify(sub.body);
      expect(subWire).not.toContain(`sub-${other}`);
      expectWireClean(subWire, other);

      const usage = (await getUsage()) as unknown as Res;
      expect(usage.status).toBe(200);
      expect(usage.body.counters).toEqual([
        { metric: "ai_messages", used: USAGE_USED[s] },
      ]);
      const usageWire = JSON.stringify(usage.body);
      expect(usageWire).not.toContain(String(USAGE_USED[other]));
      expectWireClean(usageWire, other);

      const invoices = (await getInvoices()) as unknown as Res;
      expect(invoices.status).toBe(200);
      const invBody = invoices.body.invoices as Record<string, unknown>[];
      expect(invBody.map((i) => i.id)).toEqual([`inv-${s}`]);
      expectWireClean(JSON.stringify(invoices.body), other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("GET /api/billing/conversation-quota solo evalúa conversaciones propias", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const own = (await getConversationQuota(
        new Request(
          `http://t/api/billing/conversation-quota?conversation_id=conv-${s}`,
        ),
      )) as unknown as Res;
      expect(own.status).toBe(200);
      expect(own.body.allowed).toBe(true);
      expectWireClean(JSON.stringify(own.body), other);

      const cross = (await getConversationQuota(
        new Request(
          `http://t/api/billing/conversation-quota?conversation_id=conv-${other}`,
        ),
      )) as unknown as Res;
      expect(cross.status).toBe(404);
      expectWireClean(JSON.stringify(cross.body), other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("GET /api/ai/usage solo expone cupo y consumo propios", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = (await getAiUsage(
        new Request("http://t/api/ai/usage?days=1"),
      )) as unknown as Res;
      expect(res.status).toBe(200);
      const quota = res.body.quota as {
        plan_id: string | null;
        max_per_conversation_override: number | null;
        can_override_max_per_conversation: boolean;
        limits: {
          ai_messages_mo: number | null;
          ai_conversations_mo: number | null;
          ai_max_per_conversation: number | null;
        };
        usage: { ai_messages: number; ai_conversations: number };
      };
      expect(quota.plan_id).toBe(s === "A" ? "pro" : "starter");
      expect(quota.limits.ai_messages_mo).toBeNull();
      expect(quota.limits.ai_conversations_mo).toBe(s === "A" ? 100 : 30);
      // Starter/Pro ignoran el override aunque exista en su cuenta.
      expect(quota.can_override_max_per_conversation).toBe(false);
      expect(quota.limits.ai_max_per_conversation).toBe(10);
      expect(quota.max_per_conversation_override).toBe(
        s === "A" ? 40 : 25,
      );
      expect(quota.usage.ai_messages).toBe(USAGE_USED[s]);
      // Una sola fila de ai_conversation_usage por cuenta: si faltara el
      // filtro account_id, ambas sesiones verían 2.
      expect(quota.usage.ai_conversations).toBe(1);
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`acc-${other}`);
      expect(wire).not.toContain(String(USAGE_USED[other]));
      expectWireClean(wire, other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("override Business por cuenta nunca afecta los límites de la otra cuenta", async () => {
      h.session = s;
      // Ambas cuentas pasan a Business: cada una debe leer SOLO su
      // propio override de accounts (A=40, B=25).
      for (const row of adminTables.subscriptions) {
        row.plan_id = "business";
      }
      const otherBefore = rowsOf(other);

      const res = (await getAiUsage(
        new Request("http://t/api/ai/usage?days=1"),
      )) as unknown as Res;
      expect(res.status).toBe(200);
      const quota = res.body.quota as {
        plan_id: string | null;
        max_per_conversation_override: number | null;
        can_override_max_per_conversation: boolean;
        limits: { ai_max_per_conversation: number | null };
      };
      expect(quota.plan_id).toBe("business");
      expect(quota.can_override_max_per_conversation).toBe(true);
      expect(quota.max_per_conversation_override).toBe(
        s === "A" ? 40 : 25,
      );
      expect(quota.limits.ai_max_per_conversation).toBe(
        s === "A" ? 40 : 25,
      );
      expect(quota.limits.ai_max_per_conversation).not.toBe(
        s === "A" ? 25 : 40,
      );
      expect(JSON.stringify(res.body)).not.toContain(`acc-${other}`);
      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("GET /api/billing/addons solo expone catálogo global y packs/remaining propios", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = (await getAddons()) as unknown as Res;
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        enabled: true,
        eligible: true,
        reason: "ok",
      });
      expect(
        (res.body.packs as Record<string, unknown>[]).map((p) => p.id),
      ).toEqual(["ai_conv_10"]);
      expect(res.body.remaining).toMatchObject({
        ai_conversations: s === "A" ? 7 : 4,
      });
      const remaining = (
        res.body.remaining as {
          packs: Record<string, unknown>[];
        }
      ).packs;
      expect(remaining.map((p) => p.purchase_id)).toEqual([`pur-${s}`]);
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`pur-${other}`);
      expect(wire).not.toContain(`ADD-pur-${other}`);
      expectWireClean(wire, other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("GET payment-links solo lista los links propios", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = await getLinks();
      expect(res.status).toBe(200);
      const links = res.body.links as Record<string, unknown>[];
      expect(links.map((l) => l.id)).toEqual([`link-${s}`]);
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`link-${other}`);
      expect(wire).not.toContain(`gwlink-seed-${other}`);
      expectWireClean(wire, other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("POST payment-links crea en la cuenta propia con las claves propias", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = await postLink({
        contactId: `c-${s}`,
        dealId: `d-${s}`,
        conversationId: `conv-${s}`,
        amountCents: 50_000,
        name: "Cobro de la sesión",
      });
      expect(res.status).toBe(201);

      // La fila nueva es de MI cuenta (el fake no tiene RLS: si el
      // insert no llevara account_id explícito, esto lo captura).
      const created = ssrTables.payment_links.find(
        (r) => r.id === res.body.id,
      );
      expect(created).toMatchObject({
        account_id: me.accountId,
        contact_id: `c-${s}`,
        deal_id: `d-${s}`,
        status: "open",
      });

      // El gateway recibió SOLO las claves BYOA de mi cuenta.
      expect(h.clientKeysCalls).toEqual([
        { publicKey: PUBLIC_KEYS[s], privateKey: PRIVATE_KEYS[s] },
      ]);
      // El envío al chat viaja con mi accountId.
      expect(h.sendCalls).toEqual([
        expect.objectContaining({
          accountId: me.accountId,
          params: expect.objectContaining({ conversationId: `conv-${s}` }),
        }),
      ]);

      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`link-${other}`);
      expectWireClean(wire, other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("POST payment-links con ids ajenos (contact/deal/conversation) → 404 y cero efectos", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);
      const linksBefore = ssrTables.payment_links.length;

      // Contacto de la otra cuenta → no existe para el caller.
      const crossContact = await postLink({
        contactId: `c-${other}`,
        amountCents: 50_000,
        name: "Intento cross-tenant",
      });
      expect(crossContact.status).toBe(404);

      // Deal ajeno con contacto propio → 404.
      const crossDeal = await postLink({
        contactId: `c-${s}`,
        dealId: `d-${other}`,
        amountCents: 50_000,
        name: "Intento cross-tenant",
      });
      expect(crossDeal.status).toBe(404);

      // Conversación ajena con contacto propio → 404 y ningún envío.
      const crossConv = await postLink({
        contactId: `c-${s}`,
        conversationId: `conv-${other}`,
        amountCents: 50_000,
        name: "Intento cross-tenant",
      });
      expect(crossConv.status).toBe(404);

      // Cero efectos: ni fila nueva (propia o ajena), ni gateway, ni chat.
      expect(ssrTables.payment_links).toHaveLength(linksBefore);
      expect(h.clientKeysCalls.every((k) => k.privateKey !== PRIVATE_KEYS[other])).toBe(true);
      expect(h.sendCalls).toHaveLength(0);
      for (const res of [crossContact, crossDeal, crossConv]) {
        expectWireClean(JSON.stringify(res.body), other);
      }

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("POST wompi/config solo muta MI fila de wompi_configs", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = await postConfig({
        privateKey: `prv_test_nueva_${s}`,
        publicKey: `pub_test_nueva${s}${s}${s}${s}`,
        webhookSecret: `evt_nueva_${s}`,
      });
      expect(res.status).toBe(200);

      // Mi fila quedó actualizada (public_key en claro, privada cifrada).
      const myRow = adminTables.wompi_configs.find(
        (r) => r.account_id === me.accountId,
      );
      expect(myRow).toMatchObject({
        public_key: `pub_test_nueva${s}${s}${s}${s}`,
        status: "connected",
      });
      expect(String(myRow?.private_key_enc)).not.toContain(`prv_test_nueva_${s}`);

      // La fila ajena NO se tocó (deep-equal contra snapshot arriba) y
      // la respuesta es la vista segura de 4 campos.
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`prv_test_nueva_${s}`);
      expect(wire).not.toContain(`evt_nueva_${s}`);
      expectWireClean(wire, other);
      expect(res.body.config).toEqual({
        status: "connected",
        publicKeyMasked: expect.stringContaining("••••"),
        hasPrivateKey: true,
        hasWebhookSecret: true,
      });

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });

    it("GET wompi/config expone la vista enmascarada propia, nunca material ajeno", async () => {
      h.session = s;
      const otherBefore = rowsOf(other);

      const res = (await getWompiConfig()) as unknown as Res;
      expect(res.status).toBe(200);
      const view = res.body.config as Record<string, unknown>;
      expect(view).toEqual({
        status: "connected",
        publicKeyMasked: `pub_test_••••••••${PUBLIC_KEYS[s].slice(-4)}`,
        hasPrivateKey: true,
        hasWebhookSecret: true,
      });
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(PUBLIC_KEYS[other].slice(-4));
      expectWireClean(wire, other);

      expectScopedQueries(s);
      expect(rowsOf(other)).toEqual(otherBefore);
    });
  },
);

// ------------------------------------------------------------
// POST /api/billing/checkout (D2b FIX 4) — runCheckout REAL contra
// el fake fiel compartido con checkout.test.ts. Las queries internas
// by-id (update de invoice/sub cuyo id provino de un select scoped)
// no llevan account_id explícito: la propiedad es de PROVENANCE —
// ningún filtro id/number puede apuntar a una fila de la otra cuenta.
// ------------------------------------------------------------

type CheckoutState = ReturnType<typeof makeCheckoutDb>["state"];

type GatewayCalls = { calls: { name: string; args: unknown }[] };

/** Wrapper genérico de registro: envuelve cualquier builder del fake
 *  de checkout (incluida la chain que devuelve update()) y vuelca sus
 *  filtros/ops al mismo log de QueryRecord de la batería. */
function wrapLogged(
  obj: Record<string, unknown>,
  rec: QueryRecord,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w: Record<string, any> = {};
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (typeof val !== "function") {
      w[key] = val;
      continue;
    }
    w[key] = (...args: unknown[]) => {
      if (key === "eq" || key === "in" || key === "like" || key === "is") {
        rec.filters.push([args[0] as string, args[1]]);
      }
      if (key === "insert") {
        rec.op = "insert";
        rec.values = args[0];
      }
      if (key === "update") {
        rec.op = "update";
        rec.values = args[0];
      }
      if (key === "delete") rec.op = "delete";
      const out = (val as (...a: unknown[]) => unknown)(...args);
      if (out === obj) return w;
      // update() devuelve una chain aparte (eq/select/then propios):
      // se envuelve con el MISMO record para capturar sus filtros.
      if (key === "update" && out && typeof out === "object") {
        return wrapLogged(out as Record<string, unknown>, rec);
      }
      return out;
    };
  }
  return w;
}

/** Las DOS cuentas en el fake de checkout: subs trialing (un checkout
 *  aprobado las activa), una invoice paid por cuenta (ruido ajeno que
 *  no debe tocarse) y una checkout_session pending por cuenta (para el
 *  intento de resume cruzado). */
function seedCheckoutDb(): CheckoutState {
  const { db, state } = makeCheckoutDb({
    plans: [
      {
        id: "pro",
        name: "Pro",
        price_cop_monthly: 150000,
        price_cop_yearly: 1500000,
        modules: ["crm_ai", "collections", "scheduling"],
        max_agents: null,
        max_conversations_mo: null,
        is_active: true,
      },
      {
        id: "starter",
        name: "Starter",
        price_cop_monthly: 90000,
        price_cop_yearly: 900000,
        modules: ["crm_ai", "collections"],
        max_agents: 2,
        max_conversations_mo: 1000,
        is_active: true,
      },
    ],
    subscriptions: (["A", "B"] as const).map((k) => ({
      id: `sub-${k}`,
      account_id: `acc-${k}`,
      plan_id: k === "A" ? "pro" : "starter",
      status: "trialing",
      trial_ends_at: "2099-12-30T00:00:00Z",
      current_period_start: "2026-12-01T00:00:00Z",
      current_period_end: "2026-12-30T00:00:00Z",
      cancel_at_period_end: false,
      payment_provider: "wompi",
      gateway_source_token: null,
      gateway_customer_id: null,
    })),
    invoices: (["A", "B"] as const).map((k, i) => ({
      id: `inv-seed-${k}`,
      account_id: `acc-${k}`,
      subscription_id: `sub-${k}`,
      number: `SUB-2026-00000${i + 1}`,
      amount_cop: 150000,
      status: "paid",
      period_start: "2026-11-01",
      period_end: "2026-11-30",
      due_date: "2026-12-05",
      attempts: 1,
      paid_at: "2026-12-01T10:00:00Z",
      last_attempt_at: "2026-12-01T10:00:00Z",
      gateway_transaction_id: `txn-seed-${k}`,
      failure_code: null,
    })),
    sessions: (["A", "B"] as const).map((k) => ({
      id: `ses-${k}`,
      account_id: `acc-${k}`,
      plan_id: "pro",
      payment_source_id: `src-3ds-${k}`,
      status: "pending",
      created_at: "2026-12-11T11:59:00Z",
      expires_at: "2099-01-01T00:00:00Z",
    })),
  });

  h.admin = {
    from: (table: string) => {
      const rec: QueryRecord = {
        db: "admin",
        table,
        filters: [],
        op: "select",
      };
      queryLog.push(rec);
      return wrapLogged(
        db.from(table) as unknown as Record<string, unknown>,
        rec,
      );
    },
    rpc: async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      return fn === "account_has_module"
        ? { data: true, error: null }
        : { data: null, error: null };
    },
  };
  return state;
}

/** Snapshot deep-clonado de TODAS las filas del checkout que pertenecen
 *  a la cuenta `o` — para el deep-equal de no-mutación. */
function otherCheckoutRows(state: CheckoutState, o: SessionKey) {
  const acc = `acc-${o}`;
  const owned = (rows: Record<string, unknown>[]) =>
    structuredClone(rows.filter((r) => r.account_id === acc));
  return {
    invoices: owned(state.invoices),
    subscriptions: owned(state.subscriptions),
    sessions: owned(state.sessions),
  };
}

/** Propiedad de filtros/provenance sobre las tablas del checkout:
 *  insert → account_id propio; select/update → o lleva filtro
 *  account_id propio, o cada filtro id/number apunta a una fila que NO
 *  es de la otra cuenta (los by-id updates legítimos usan ids que un
 *  select scoped resolvió antes). */
function expectCheckoutTenancy(state: CheckoutState, s: SessionKey) {
  const session = SESSIONS[s];
  const other = OTHER[s];

  const otherKeys = new Set<string>();
  for (const rows of [state.invoices, state.subscriptions, state.sessions]) {
    for (const r of rows) {
      if (r.account_id !== `acc-${other}`) continue;
      otherKeys.add(String(r.id));
      if (r.number != null) otherKeys.add(String(r.number));
    }
  }

  const checkoutTables = new Set([
    "billing_invoices",
    "subscriptions",
    "checkout_sessions",
  ]);
  const checked = queryLog.filter(
    (r) => r.db === "admin" && checkoutTables.has(r.table),
  );
  expect(checked.length).toBeGreaterThan(0);

  for (const rec of checked) {
    if (rec.op === "insert") {
      const values = (
        Array.isArray(rec.values) ? rec.values[0] : rec.values
      ) as Record<string, unknown>;
      expect(
        values?.account_id,
        `insert de ${rec.table} con cuenta ajena o sin cuenta: ${JSON.stringify(values)}`,
      ).toBe(session.accountId);
      continue;
    }
    if (
      rec.filters.some(([c, v]) => c === "account_id" && v === session.accountId)
    ) {
      continue; // query scoped explícita — siempre legal
    }
    for (const [col, val] of rec.filters) {
      if (col === "account_id") {
        expect(
          val,
          `${rec.table} ${rec.op} filtró por cuenta ajena`,
        ).toBe(session.accountId);
      }
      if (col === "id" || col === "number") {
        expect(
          otherKeys.has(String(val)),
          `${rec.table} ${rec.op} apuntó a fila de la otra cuenta (${col}=${String(val)})`,
        ).toBe(false);
      }
    }
  }
}

describe.each(["A", "B"] as SessionKey[])(
  "propiedad cross-tenant — POST /api/billing/checkout, sesión %s (D2b FIX 4)",
  (s) => {
    const other = OTHER[s];
    const me = SESSIONS[s];

    async function checkout(body: Record<string, unknown>): Promise<Res> {
      return (await postCheckout(
        new Request("http://t/api/billing/checkout", {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }),
      )) as unknown as Res;
    }

    it("cobro aprobado crea invoice y activa la sub SOLO de la cuenta propia", async () => {
      h.session = s;
      const state = seedCheckoutDb();
      const before = otherCheckoutRows(state, other);

      const res = await checkout({
        planId: "pro",
        cardToken: "tok_test_1",
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
      });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("approved");
      // La suscripción activada es la propia — jamás la ajena.
      expect(res.body.subscriptionId).toBe(`sub-${s}`);
      expect(
        state.subscriptions.find((r) => r.id === `sub-${s}`)?.status,
      ).toBe("active");
      expect(
        state.subscriptions.find((r) => r.id === `sub-${other}`)?.status,
      ).toBe("trialing");

      // Invoice nueva: de mi cuenta, con el número determinístico propio.
      const created = state.invoices.find((r) =>
        String(r.number).startsWith(`SUB-ACC-${me.accountId}-`),
      );
      expect(created).toMatchObject({
        account_id: me.accountId,
        status: "paid",
        amount_cop: 150000,
      });
      expect(state.invoices).toHaveLength(3); // 2 sembradas + 1 propia

      // El cargo al gateway lleva la referencia de MI cuenta.
      const gw = h.gateway as GatewayCalls;
      const charge = gw.calls.find((c) => c.name === "charge");
      expect(
        String((charge?.args as Record<string, unknown>).reference),
      ).toContain(me.accountId);

      // Respuesta sin material de la otra cuenta.
      const wire = JSON.stringify(res.body);
      expect(wire).not.toContain(`acc-${other}`);
      expect(wire).not.toContain(`sub-${other}`);
      expect(wire).not.toContain(`inv-seed-${other}`);
      expectWireClean(wire, other);

      expect(otherCheckoutRows(state, other)).toEqual(before);
      expectCheckoutTenancy(state, s);
    });

    it("resume con checkout_session ajena → 404, cero gateway, cero mutaciones", async () => {
      h.session = s;
      const state = seedCheckoutDb();
      const before = otherCheckoutRows(state, other);
      const invoicesBefore = state.invoices.length;

      const res = await checkout({
        planId: "pro",
        checkoutSessionId: `ses-${other}`, // sesión 3DS de la OTRA cuenta
        acceptanceToken: "tok-terms",
        acceptPersonalAuth: "tok-habeas",
      });

      expect(res.status).toBe(404);
      // Cero tráfico al gateway: ni polling de la fuente ajena ni cobro.
      const gw = h.gateway as GatewayCalls;
      expect(gw.calls.some((c) => c.name === "getSource")).toBe(false);
      expect(gw.calls.some((c) => c.name === "charge")).toBe(false);
      // Ni invoice nueva, ni sesión ajena tocada.
      expect(state.invoices).toHaveLength(invoicesBefore);
      expect(
        state.sessions.find((r) => r.id === `ses-${other}`)?.status,
      ).toBe("pending");

      expectWireClean(JSON.stringify(res.body), other);
      expect(otherCheckoutRows(state, other)).toEqual(before);
      expectCheckoutTenancy(state, s);
    });
  },
);


// ------------------------------------------------------------
// Cuota IA: claim de una conversación ajena se deniega y no muta
// ninguna de las dos cuentas. La RPC real hace el filtro de tenencia
// (c.id = p_conversation_id AND c.account_id = p_account_id); acá se
// verifica que el cliente siempre viaja con la cuenta de la sesión y
// que una respuesta denegada no se trata como permitida.
// ------------------------------------------------------------

describe.each(["A", "B"] as SessionKey[])(
  "propiedad cross-tenant — cuota IA, sesión %s",
  (s) => {
    const other = OTHER[s];
    const me = SESSIONS[s];

    it("claim de conversación ajena se deniega y no muta la cuenta ajena", async () => {
      seed();
      const otherBefore = rowsOf(other);
      const ownBefore = rowsOf(s);

      const quotaDb = {
        rpc: async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn !== "claim_ai_reply_quota") {
            return { data: null, error: null };
          }
          const accountId = String(params.p_account_id ?? "");
          const conversationId = String(params.p_conversation_id ?? "");
          const conv = [
            ...(adminTables.conversations ?? []),
            ...(ssrTables.conversations ?? []),
          ].find((row) => row.id === conversationId);
          if (!conv || conv.account_id !== accountId) {
            return {
              data: [
                {
                  allowed: false,
                  reason: "conversation_not_found",
                  period: currentPeriodKey(),
                  messages_used: 0,
                  messages_limit: null,
                  conversations_used: 0,
                  conversations_limit: null,
                  conversation_replies: 0,
                  conversation_limit: null,
                  conversation_counted: false,
                },
              ],
              error: null,
            };
          }
          return { data: null, error: null };
        },
      };

      const claim = await claimAiReplyQuota(
        quotaDb as never,
        me.accountId,
        `conv-${other}`,
      );
      expect(claim.allowed).toBe(false);
      expect(claim.reason).toBe("conversation_not_found");
      expect(rpcCalls).toEqual([
        {
          fn: "claim_ai_reply_quota",
          params: {
            p_account_id: me.accountId,
            p_conversation_id: `conv-${other}`,
          },
        },
      ]);
      expect(rowsOf(other)).toEqual(otherBefore);
      expect(rowsOf(s)).toEqual(ownBefore);
    });
  },
);
