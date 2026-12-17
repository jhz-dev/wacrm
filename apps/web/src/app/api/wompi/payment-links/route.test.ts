/**
 * /api/wompi/payment-links — creación BYOA de links de cobro (M4/E3B).
 *
 * Aislamiento: el gate de módulo corre con la lógica REAL de
 * `requireModule` (solo se mockean `getCurrentAccount` y `hasModule`);
 * la DB es el fake-db compartido; el cliente Wompi y el core de envío
 * de WhatsApp se stubbean para observar inputs sin tocar la red.
 *
 * Invariantes que fijan estos tests:
 *   - sin módulo 'collections' → 403 (nunca 500).
 *   - cuenta sin Wompi conectado → 409 con copy ES accionable.
 *   - contact/deal de OTRA cuenta → 404 (tenancy, no se filtra por rol).
 *   - happy path: inserta payment_links con gateway_link_id, monto
 *     entero en centavos, status 'open' y sku derivado del id local,
 *     y reusa el core de envío del composer para mandar la URL al chat.
 *   - GET lista SOLO links de la cuenta del caller, paginado.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests, RATE_LIMITS } from "@/lib/rate-limit";
import enMessages from "@app-messages";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  moduleAllowed: true,
  secrets: null as unknown,
  wompiLink: { id: "wlink-1" } as Record<string, unknown>,
  createLinkInputs: [] as Record<string, unknown>[],
  throwGateway: null as Error | null,
  sendInputs: [] as Record<string, unknown>[],
  throwSend: null as Error | null,
  // Registros de args (FIX 4): cada mock anota con QUÉ lo llamaron,
  // para fijar el cableado cuenta/módulo/claves en los tests.
  hasModuleCalls: [] as [string, string][],
  secretsCalls: [] as string[],
  clientKeysCalls: [] as Record<string, unknown>[],
  sendAccountCalls: [] as string[],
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
    getCurrentAccount: vi.fn(async () => {
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

// requireModule corre de verdad; su única dependencia externa es hasModule.
vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async (accountId: string, module: string) => {
    h.hasModuleCalls.push([accountId, module]);
    return h.moduleAllowed;
  }),
}));

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiSecrets: vi.fn(async (accountId: string) => {
    h.secretsCalls.push(accountId);
    return h.secrets;
  }),
}));

vi.mock("@/lib/wompi/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wompi/client")>();
  return {
    ...actual,
    createWompiClient: vi.fn((keys: Record<string, unknown>) => {
      h.clientKeysCalls.push(keys);
      return {
        createPaymentLink: vi.fn(async (input: Record<string, unknown>) => {
          h.createLinkInputs.push(input);
          if (h.throwGateway) throw h.throwGateway;
          return h.wompiLink;
        }),
      };
    }),
  };
});

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: vi.fn(
    async (_db: unknown, accountId: string, params: Record<string, unknown>) => {
      h.sendAccountCalls.push(accountId);
      h.sendInputs.push(params);
      if (h.throwSend) throw h.throwSend;
      return { messageId: "m-1", whatsappMessageId: "wamid-1" };
    },
  ),
}));

import { GET, POST, MAX_AMOUNT_CENTS, buildLinkSku, parseAmountCents } from "./route";

type Res = {
  status: number;
  headers?: Record<string, string>;
  body: {
    id?: string;
    url?: string;
    gatewayLinkId?: string;
    sent?: boolean;
    expiresAt?: string | null;
    links?: Record<string, unknown>[];
    hasMore?: boolean;
    limit?: number;
    offset?: number;
    error?: string;
  };
};

const CONTACT = { id: "c-1", account_id: "acc-1", name: "Ana" };
const DEAL = { id: "d-1", account_id: "acc-1", contact_id: "c-1", value: 50000 };
const CONV = { id: "conv-1", account_id: "acc-1", contact_id: "c-1" };

let tables: FakeTables;

function setupDb(paymentLinks: Record<string, unknown>[] = []) {
  tables = {
    contacts: [{ ...CONTACT }],
    deals: [{ ...DEAL }],
    conversations: [{ ...CONV }],
    payment_links: paymentLinks,
  };
  return createFakeDb(tables);
}

function setCtx(role = "admin", db = setupDb()) {
  h.ctx = {
    supabase: db,
    userId: "user-1",
    accountId: "acc-1",
    role,
    account: { id: "acc-1", name: "Test" },
  };
}

const VALID_BODY = {
  contactId: "c-1",
  dealId: "d-1",
  amountCents: 50_000,
  name: "Abono de diciembre",
  conversationId: "conv-1",
};

async function post(body: unknown): Promise<Res> {
  return (await POST(
    new Request("http://test/api/wompi/payment-links", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    }),
  )) as unknown as Res;
}

async function get(query = ""): Promise<Res> {
  return (await GET(
    new Request(`http://test/api/wompi/payment-links${query}`),
  )) as unknown as Res;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  __resetRateLimitForTests();
  h.moduleAllowed = true;
  h.secrets = {
    status: "connected",
    publicKey: "pub_test_cliente",
    privateKey: "prv_test_cliente",
    webhookSecret: null,
  };
  h.wompiLink = { id: "wlink-1" };
  h.createLinkInputs = [];
  h.throwGateway = null;
  h.sendInputs = [];
  h.throwSend = null;
  h.hasModuleCalls = [];
  h.secretsCalls = [];
  h.clientKeysCalls = [];
  h.sendAccountCalls = [];
  setCtx();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/wompi/payment-links — gates", () => {
  it("sin módulo 'collections' → 403", async () => {
    h.moduleAllowed = false;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(403);
    expect(h.createLinkInputs).toHaveLength(0);
  });

  it("sin sesión → 401", async () => {
    h.ctx = null;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(401);
  });

  it("rol agent (RLS de payment_links exige admin) → 403", async () => {
    setCtx("agent", setupDb());
    const res = await post(VALID_BODY);
    expect(res.status).toBe(403);
    expect(h.createLinkInputs).toHaveLength(0);
  });

  it("cuenta sin Wompi conectado → 409 con copy accionable", async () => {
    h.secrets = null;
    const res = await post(VALID_BODY);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Wompi/);
    expect(h.createLinkInputs).toHaveLength(0);
  });

  it("config desconectada → 409", async () => {
    h.secrets = {
      status: "disconnected",
      publicKey: "pub_test_x",
      privateKey: "prv_test_x",
      webhookSecret: null,
    };
    const res = await post(VALID_BODY);
    expect(res.status).toBe(409);
  });
});

describe("POST /api/wompi/payment-links — validación y tenancy", () => {
  it.each([0, -100, 10.5, "abc", null, undefined])(
    "monto inválido (%s) → 400",
    async (amountCents) => {
      const res = await post({ ...VALID_BODY, amountCents });
      expect(res.status).toBe(400);
      expect(h.createLinkInputs).toHaveLength(0);
    },
  );

  it("monto entero en string numérico se acepta (input validado → centavos)", async () => {
    const res = await post({ ...VALID_BODY, amountCents: "50000" });
    expect(res.status).toBe(201);
    expect(h.createLinkInputs[0].amountInCents).toBe(50_000);
  });

  it("name vacío → 400", async () => {
    const res = await post({ ...VALID_BODY, name: "   " });
    expect(res.status).toBe(400);
  });

  it("monto sobre la cota INTEGER de la columna → 400 amountTooLarge", async () => {
    const res = await post({ ...VALID_BODY, amountCents: MAX_AMOUNT_CENTS + 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(enMessages.Collections.api.amountTooLarge);
    expect(h.createLinkInputs).toHaveLength(0);
  });

  it("monto exacto en la cota → pasa la validación", async () => {
    const res = await post({ ...VALID_BODY, amountCents: MAX_AMOUNT_CENTS });
    expect(res.status).toBe(201);
  });

  it("body no-JSON → 400", async () => {
    const res = await post("{roto");
    expect(res.status).toBe(400);
  });

  it("contact de otra cuenta → 404 contactNotFound (SIN dealId: el 404 es del contacto, no del deal)", async () => {
    const db = setupDb();
    tables.contacts.push({ id: "c-ajeno", account_id: "acc-2", name: "Otro" });
    setCtx("admin", db);
    const res = await post({ ...VALID_BODY, dealId: undefined, contactId: "c-ajeno" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.contactNotFound);
    expect(h.createLinkInputs).toHaveLength(0);
  });

  it("contact inexistente → 404 contactNotFound", async () => {
    const res = await post({ ...VALID_BODY, contactId: "c-ghost" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.contactNotFound);
  });

  it("deal de otra cuenta → 404 dealNotFound", async () => {
    const db = setupDb();
    tables.deals.push({ id: "d-ajeno", account_id: "acc-2", contact_id: "c-1" });
    setCtx("admin", db);
    const res = await post({ ...VALID_BODY, dealId: "d-ajeno" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.dealNotFound);
  });

  it("deal de otro contacto de la misma cuenta → 404 dealNotFound", async () => {
    const db = setupDb();
    tables.deals.push({ id: "d-otro-contacto", account_id: "acc-1", contact_id: "c-9" });
    setCtx("admin", db);
    const res = await post({ ...VALID_BODY, dealId: "d-otro-contacto" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.dealNotFound);
  });

  it("conversationId ajena → 404 conversationNotFound (no se envía a otro chat)", async () => {
    const db = setupDb();
    tables.conversations.push({ id: "conv-ajena", account_id: "acc-2", contact_id: "c-1" });
    setCtx("admin", db);
    const res = await post({ ...VALID_BODY, conversationId: "conv-ajena" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.conversationNotFound);
    expect(h.sendInputs).toHaveLength(0);
  });

  it("conversationId de OTRO contacto de la misma cuenta → 404 conversationNotFound", async () => {
    const db = setupDb();
    tables.conversations.push({ id: "conv-otro-contacto", account_id: "acc-1", contact_id: "c-9" });
    setCtx("admin", db);
    const res = await post({ ...VALID_BODY, conversationId: "conv-otro-contacto" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(enMessages.Collections.api.conversationNotFound);
    expect(h.sendInputs).toHaveLength(0);
    expect(h.createLinkInputs).toHaveLength(0);
  });
});

describe("POST /api/wompi/payment-links — happy path", () => {
  it("crea el link con las claves del cliente, inserta la fila y devuelve {id, url}", async () => {
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.url).toBe("https://checkout.wompi.co/l/wlink-1");
    expect(res.body.gatewayLinkId).toBe("wlink-1");
    expect(res.body.id).toBeTruthy();

    // Input al gateway: single_use, monto entero, sku con id local.
    const input = h.createLinkInputs[0];
    expect(input).toMatchObject({
      name: "Abono de diciembre",
      singleUse: true,
      amountInCents: 50_000,
      sku: buildLinkSku(res.body.id!),
    });
    expect(input.sku).toBe(`PRT-${String(res.body.id).replaceAll("-", "")}`);
    expect(String(input.sku)).toHaveLength(36);

    // Fila local: ledger con gateway_link_id + monto + status open.
    expect(tables.payment_links).toHaveLength(1);
    expect(tables.payment_links[0]).toMatchObject({
      id: res.body.id,
      account_id: "acc-1",
      contact_id: "c-1",
      deal_id: "d-1",
      gateway_link_id: "wlink-1",
      name: "Abono de diciembre",
      amount_cents: 50_000,
      currency: "COP",
      status: "open",
    });
  });

  it("envía la URL al chat reusando el core del composer (texto plano)", async () => {
    const res = await post(VALID_BODY);
    expect(res.body.sent).toBe(true);
    expect(h.sendInputs).toHaveLength(1);
    expect(h.sendInputs[0]).toMatchObject({
      conversationId: "conv-1",
      messageType: "text",
      senderId: "user-1",
    });
    expect(String(h.sendInputs[0].contentText)).toContain(res.body.url!);
  });

  it("sin conversationId, resuelve la conversación del contacto y envía", async () => {
    const body = { ...VALID_BODY, conversationId: undefined };
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(true);
    expect(h.sendInputs[0]).toMatchObject({ conversationId: "conv-1" });
  });

  it("sin dealId opcional, igual crea e inserta con deal_id null", async () => {
    const body = { ...VALID_BODY, dealId: undefined };
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(tables.payment_links[0]).toMatchObject({ deal_id: null });
  });

  it("contacto sin conversación → devuelve la URL con sent:false (no crea chats)", async () => {
    const body = { ...VALID_BODY, conversationId: undefined };
    const db = setupDb();
    tables.conversations = [];
    setCtx("admin", db);
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(false);
    expect(res.body.url).toBe("https://checkout.wompi.co/l/wlink-1");
    expect(h.sendInputs).toHaveLength(0);
  });

  it("fallo de insert → 500 saveFailed sin fila local y con link huérfano logueado", async () => {
    const failingTables = {
      contacts: [{ ...CONTACT }],
      deals: [{ ...DEAL }],
      conversations: [{ ...CONV }],
      payment_links: [],
    };
    const db = createFakeDb(failingTables, new Set(["payment_links"]));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setCtx("admin", db);
    const res = await post(VALID_BODY);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe(enMessages.Collections.api.saveFailed);
    // El link en Wompi ya se creó (queda huérfano): el log debe permitir
    // reconciliarlo a mano por gateway_link_id.
    expect(h.createLinkInputs).toHaveLength(1);
    expect(failingTables.payment_links).toHaveLength(0);
    const logged = errSpy.mock.calls
      .map((call) => call.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
      .join("\n");
    expect(logged).toContain("wlink-1");
  });

  it("fallo al enviar al chat NO pierde el link creado → 201 con sent:false", async () => {
    h.throwSend = new Error("Meta down");
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(false);
    expect(tables.payment_links).toHaveLength(1);
  });

  it("error del gateway Wompi → 502 y NO inserta fila local", async () => {
    const { WompiApiError } = await import("@/lib/wompi/client");
    h.throwGateway = new WompiApiError(422, { message: "INPUT_VALIDATION_ERROR" });
    const res = await post(VALID_BODY);
    expect(res.status).toBe(502);
    expect(tables.payment_links).toHaveLength(0);
  });

  it("redirect_url deriva de NEXT_PUBLIC_SITE_URL vía canonicalUrl('/gracias')", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://app.test/");
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    expect(h.createLinkInputs[0].redirectUrl).toBe("https://app.test/gracias");
  });

  it("sin env de sitio público → redirectUrl ausente (no se inventa dominio)", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    expect(h.createLinkInputs[0].redirectUrl).toBeUndefined();
  });
});

describe("POST /api/wompi/payment-links — idempotencia (requestId)", () => {
  const REQ = "11111111-2222-4333-8444-555555555555";

  it("dos POST con el mismo requestId → 1 sola llamada a Wompi, replay 200 con misma url", async () => {
    const body = { ...VALID_BODY, requestId: REQ };
    const first = await post(body);
    expect(first.status).toBe(201);
    const second = await post(body);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.url).toBe(first.body.url);
    expect(h.createLinkInputs).toHaveLength(1);
    expect(h.sendInputs).toHaveLength(1); // no se reenvía el mensaje
    expect(tables.payment_links).toHaveLength(1);
  });

  it("la fila se crea con request_id", async () => {
    await post({ ...VALID_BODY, requestId: REQ });
    expect(tables.payment_links[0].request_id).toBe(REQ);
  });

  it("requestId distinto → dos links y dos llamadas a Wompi", async () => {
    const first = await post({ ...VALID_BODY, requestId: REQ });
    h.wompiLink = { id: "wlink-2" };
    const second = await post({
      ...VALID_BODY,
      requestId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    expect(second.status).toBe(201);
    expect(h.createLinkInputs).toHaveLength(2);
    expect(second.body.id).not.toBe(first.body.id);
    expect(second.body.url).toBe("https://checkout.wompi.co/l/wlink-2");
    expect(tables.payment_links).toHaveLength(2);
  });

  it("sin requestId → comportamiento actual (request_id null, sin replay)", async () => {
    const first = await post(VALID_BODY);
    const second = await post(VALID_BODY);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(tables.payment_links[0].request_id).toBeNull();
    expect(h.createLinkInputs).toHaveLength(2);
  });

  it("requestId con formato inválido → 400 sin tocar Wompi", async () => {
    const res = await post({ ...VALID_BODY, requestId: "no-es-uuid" });
    expect(res.status).toBe(400);
    expect(h.createLinkInputs).toHaveLength(0);
  });
});

describe("POST /api/wompi/payment-links — sent_at y logs (L2)", () => {
  it("envío exitoso → sent_at persistido en la fila", async () => {
    await post(VALID_BODY);
    expect(tables.payment_links[0].sent_at).toBeTruthy();
  });

  it("envío fallido → sent_at queda null (created ≠ delivered)", async () => {
    h.throwSend = new Error("Meta down");
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.sent).toBe(false);
    expect(tables.payment_links[0].sent_at).toBeNull();
  });

  it("replay idempotente lee sent_at → sent:true", async () => {
    const body = { ...VALID_BODY, requestId: "11111111-2222-4333-8444-555555555555" };
    await post(body);
    const second = await post(body);
    expect(second.status).toBe(200);
    expect(second.body.sent).toBe(true);
  });

  it("fallo de envío → console.error con linkId, conversationId y accountId", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.throwSend = new Error("Meta down");
    await post(VALID_BODY);
    const logged = errSpy.mock.calls
      .map((call) => call.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "))
      .join("\n");
    expect(logged).toContain("wlink-1");
    expect(logged).toContain("conv-1");
    expect(logged).toContain("acc-1");
  });
});

describe("GET /api/wompi/payment-links", () => {
  const link = (id: string, account = "acc-1", createdAt = "2026-12-01") => ({
    id,
    account_id: account,
    contact_id: "c-1",
    deal_id: null,
    gateway_link_id: `wlink-${id}`,
    name: `Link ${id}`,
    amount_cents: 1000,
    currency: "COP",
    status: "open",
    paid_at: null,
    created_at: createdAt,
  });

  it("sin módulo → 403", async () => {
    h.moduleAllowed = false;
    const res = await get();
    expect(res.status).toBe(403);
  });

  it("lista solo los links de la cuenta del caller", async () => {
    setCtx("admin", setupDb([link("l-1"), link("l-2"), link("l-ajeno", "acc-2")]));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.links?.map((l) => l.id).sort()).toEqual(["l-1", "l-2"]);
  });

  it("viewer puede listar (RLS member-read)", async () => {
    setCtx("viewer", setupDb([link("l-1")]));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.links).toHaveLength(1);
  });

  it("pagina con limit/offset y reporta hasMore", async () => {
    setCtx(
      "admin",
      setupDb([link("l-1"), link("l-2"), link("l-3"), link("l-4"), link("l-5")]),
    );
    const page1 = await get("?limit=2");
    expect(page1.body.links).toHaveLength(2);
    expect(page1.body.hasMore).toBe(true);

    const page3 = await get("?limit=2&offset=4");
    expect(page3.body.links).toHaveLength(1);
    expect(page3.body.hasMore).toBe(false);
    expect(page3.body.offset).toBe(4);
  });

  it("ordena por created_at DESC (más reciente primero)", async () => {
    setCtx(
      "admin",
      setupDb([
        link("l-viejo", "acc-1", "2026-11-01T00:00:00Z"),
        link("l-nuevo", "acc-1", "2026-12-01T00:00:00Z"),
        link("l-medio", "acc-1", "2026-11-15T00:00:00Z"),
      ]),
    );
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.links?.map((l) => l.id)).toEqual([
      "l-nuevo",
      "l-medio",
      "l-viejo",
    ]);
  });

  it("limit fuera de rango se acota al máximo", async () => {
    setCtx("admin", setupDb([link("l-1")]));
    const res = await get("?limit=10000");
    expect(res.body.limit).toBe(100);
  });
});

describe("cableado de dependencias (args de sesión, no hardcodeados)", () => {
  it("hasModule recibe la cuenta de la sesión y el módulo 'collections'", async () => {
    await post(VALID_BODY);
    expect(h.hasModuleCalls).toEqual([["acc-1", "collections"]]);
  });

  it("getWompiSecrets se llama con el accountId de la sesión", async () => {
    await post(VALID_BODY);
    expect(h.secretsCalls).toEqual(["acc-1"]);
  });

  it("createWompiClient recibe las claves BYOA del secrets mock (no env)", async () => {
    await post(VALID_BODY);
    expect(h.clientKeysCalls).toEqual([
      { publicKey: "pub_test_cliente", privateKey: "prv_test_cliente" },
    ]);
  });

  it("sendMessageToConversation recibe el accountId de la sesión sin bypass de cuota", async () => {
    await post(VALID_BODY);
    expect(h.sendAccountCalls).toEqual(["acc-1"]);
    expect(h.sendInputs[0]).not.toHaveProperty("bypassConversationQuota");
  });
});

describe("helpers de sku/monto", () => {
  it("buildLinkSku produce PRT-<uuid sin guiones> de 36 chars exactos", () => {
    const uuid = "0f0b7e10-2f3e-4a5b-9c8d-1e2f3a4b5c6d";
    const sku = buildLinkSku(uuid);
    expect(sku).toBe("PRT-0f0b7e102f3e4a5b9c8d1e2f3a4b5c6d");
    expect(sku).toHaveLength(36);
    expect(sku.startsWith("PRT-")).toBe(true);
    // El uuid COMPLETO sin guiones entra en el sku (truncar con guiones
    // perdía los últimos chars y rompía la correlación con el ledger).
    expect(sku).toContain(uuid.replaceAll("-", ""));
  });

  it("buildLinkSku con ids no-uuid sigue topando en 36 chars", () => {
    expect(buildLinkSku("abc")).toBe("PRT-abc");
    expect(buildLinkSku("x".repeat(40)).length).toBeLessThanOrEqual(36);
  });

  it("parseAmountCents acepta solo enteros positivos", () => {
    expect(parseAmountCents(1500)).toBe(1500);
    expect(parseAmountCents("2500")).toBe(2500);
    expect(parseAmountCents(0)).toBeNull();
    expect(parseAmountCents(-1)).toBeNull();
    expect(parseAmountCents(10.5)).toBeNull();
    expect(parseAmountCents("10.5")).toBeNull();
    expect(parseAmountCents("abc")).toBeNull();
    expect(parseAmountCents(null)).toBeNull();
    expect(parseAmountCents(undefined)).toBeNull();
  });
});

// J2 FIX 3 — el concepto del cobro tiene tope duro de 100 chars:
// slice seco en el core (sin indicador), mismo límite que aplica la
// tool de IA. Wompi y el ledger nunca reciben names sin cota.
describe("POST /api/wompi/payment-links — tope de name (J2 FIX 3)", () => {
  it("name de 150 chars → Wompi y ledger reciben 100 (slice seco)", async () => {
    const longName = "A".repeat(150);
    const res = await post({ ...VALID_BODY, name: longName });
    expect(res.status).toBe(201);
    expect(String(h.createLinkInputs[0].name)).toHaveLength(100);
    expect(String(tables.payment_links[0].name)).toHaveLength(100);
    expect(String(tables.payment_links[0].name)).toBe("A".repeat(100));
  });

  it("name de exactamente 100 chars → intacto", async () => {
    const exactName = "B".repeat(100);
    const res = await post({ ...VALID_BODY, name: exactName });
    expect(res.status).toBe(201);
    expect(String(h.createLinkInputs[0].name)).toBe(exactName);
  });
});

describe("/api/wompi/payment-links — rate limit de ruta de dinero (T6.2)", () => {
  it("POST: presupuesto de mutación admin agotado → 429 sin tocar Wompi", async () => {
    for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) {
      const res = await post(VALID_BODY);
      expect(res.status).toBe(201);
    }
    expect(h.createLinkInputs).toHaveLength(RATE_LIMITS.adminAction.limit);

    const limited = await post(VALID_BODY);
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
    // El cobro N+1 nunca llega al gateway ni al ledger.
    expect(h.createLinkInputs).toHaveLength(RATE_LIMITS.adminAction.limit);
    expect(tables.payment_links).toHaveLength(RATE_LIMITS.adminAction.limit);
  });

  it("GET: presupuesto de lecturas agotado → 429 con Retry-After", async () => {
    for (let i = 0; i < RATE_LIMITS.billingRead.limit; i++) {
      const res = await get();
      expect(res.status).toBe(200);
    }
    const limited = await get();
    expect(limited.status).toBe(429);
    expect(String(limited.headers?.["Retry-After"])).toMatch(/^\d+$/);
  });
});

describe("payment links — lifecycle/expiry (migración 105)", () => {
  const link = (id: string, account = "acc-1", createdAt = "2026-12-01") => ({
    id,
    account_id: account,
    contact_id: "c-1",
    deal_id: null,
    gateway_link_id: `wlink-${id}`,
    name: `Link ${id}`,
    amount_cents: 1000,
    currency: "COP",
    status: "open",
    paid_at: null,
    created_at: createdAt,
  });

  it("POST: crea con expires_at a 30 días y envía expiresAt a Wompi", async () => {
    const before = Date.now();
    const res = await post(VALID_BODY);
    expect(res.status).toBe(201);
    const input = h.createLinkInputs[0];
    expect(typeof input.expiresAt).toBe("string");
    const wompiExpiry = new Date(String(input.expiresAt)).getTime();
    expect(wompiExpiry).toBeGreaterThanOrEqual(before + 30 * 86_400_000 - 5_000);
    expect(wompiExpiry).toBeLessThanOrEqual(Date.now() + 30 * 86_400_000 + 5_000);
    const row = tables.payment_links[0] as Record<string, unknown>;
    expect(row.expires_at).toBe(input.expiresAt);
    expect(res.body.expiresAt).toBe(input.expiresAt);
  });

  it("GET: un link open vencido se marca expired y la respuesta reporta expired", async () => {
    const expired = {
      ...link("l-exp"),
      expires_at: "2020-01-01T00:00:00.000Z",
      cancelled_at: null,
    };
    const stillOpen = {
      ...link("l-open"),
      expires_at: "2099-01-01T00:00:00.000Z",
      cancelled_at: null,
    };
    const cancelled = {
      ...link("l-cancel"),
      status: "cancelled",
      expires_at: "2020-01-01T00:00:00.000Z",
      cancelled_at: "2026-12-02T00:00:00.000Z",
    };
    setCtx("admin", setupDb([expired, stillOpen, cancelled]));
    const res = await get();
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(
      (res.body.links ?? []).map((l) => [l.id, l.status]),
    );
    expect(byId["l-exp"]).toBe("expired");
    expect(byId["l-open"]).toBe("open");
    expect(byId["l-cancel"]).toBe("cancelled");
    // Persistido en DB por el admin.
    expect(
      (tables.payment_links.find((l) => l.id === "l-exp") as Record<string, unknown>)
        .status,
    ).toBe("expired");
    expect(
      (tables.payment_links.find((l) => l.id === "l-cancel") as Record<string, unknown>)
        .status,
    ).toBe("cancelled");
  });

  it("GET: expone expires_at, cancelled_at y status en el payload", async () => {
    setCtx(
      "admin",
      setupDb([
        {
          ...link("l-1"),
          expires_at: "2099-01-01T00:00:00.000Z",
          cancelled_at: null,
        },
      ]),
    );
    const res = await get();
    expect(res.body.links?.[0]).toMatchObject({
      id: "l-1",
      status: "open",
      expires_at: "2099-01-01T00:00:00.000Z",
      cancelled_at: null,
    });
  });
});
