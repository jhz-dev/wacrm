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
 * Capas REALES (sin reimplementar política en mocks): guards de
 * src/lib/auth/account, require-module, subscription/usage cores,
 * byoa-config con encrypt/decrypt real (ENCRYPTION_KEY del vitest
 * config) y el core collections/payment-links. Solo se fakean la DB
 * (wrapper sobre fake-db.test-helper que REGISTRA filtros), el cliente
 * HTTP de Wompi y el envío de WhatsApp — los dos bordes de red.
 *
 * /api/billing/checkout no entra en la batería: su orquestación
 * (runCheckout) tiene suite propia con gateway+DB falsos
 * (checkout.test.ts) y no opera sobre tablas tenant-compartidas acá.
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

import { GET as getPlans } from "@/app/api/billing/plans/route";
import { GET as getSubscription } from "@/app/api/billing/subscription/route";
import { GET as getUsage } from "@/app/api/billing/usage/route";
import { GET as getInvoices } from "@/app/api/billing/invoices/route";
import {
  GET as getPaymentLinks,
  POST as postPaymentLink,
} from "@/app/api/wompi/payment-links/route";
import {
  GET as getWompiConfig,
  POST as postWompiConfig,
} from "@/app/api/wompi/config/route";
import { currentPeriodKey } from "@/lib/billing/usage";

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
  increment_usage: "target_account_id",
  start_trial: "target_account_id",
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
      for (const m of ["select", "is", "filter", "order", "limit", "range"]) {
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
        is_active: true,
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
        is_active: true,
        sort_order: 2,
      },
    ],
    usage_counters: (["A", "B"] as const).map((s) => ({
      account_id: `acc-${s}`,
      period,
      metric: "ai_messages",
      used: USAGE_USED[s],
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
    })),
    accounts: (["A", "B"] as const).map((s) => ({
      id: `acc-${s}`,
      name: `Cuenta ${s}`,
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
