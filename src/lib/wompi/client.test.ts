/**
 * WompiClient — fetch wrapper del API REST (docs.wompi.co).
 *
 * fetch se stubbea globalmente; las aserciones fijan URL, método,
 * header de autenticación (llave privada vs pública según endpoint)
 * y el body EXACTO en snake_case que espera Wompi. Reglas duras del
 * plan: amounts SIEMPRE `amount_in_cents` enteros y currency SIEMPRE
 * 'COP' — el cliente las impone ANTES de tocar la red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { integritySignature } from "./signature";

const h = vi.hoisted(() => ({
  calls: [] as { url: string; init: RequestInit }[],
  status: 200,
  body: {} as unknown,
  rejectWith: null as Error | null,
}));

const CONFIG = {
  baseUrl: "https://sandbox.wompi.co/v1",
  privateKey: "prv_test_abc123",
  publicKey: "pub_test_xyz789",
  integrityKey: "test_integrity_secret",
};

import {
  WompiApiError,
  WompiClient,
  WompiNotConfiguredError,
  createWompiClient,
  isWompiConfigured,
  paymentLinkUrl,
  splitAcceptanceTokens,
  wompiConfigFromEnv,
} from "./client";

const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
  h.calls.push({ url, init });
  if (h.rejectWith) throw h.rejectWith;
  return {
    ok: h.status >= 200 && h.status < 300,
    status: h.status,
    json: async () => h.body,
  } as unknown as Response;
});

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  h.calls = [];
  h.status = 200;
  h.body = {};
  h.rejectWith = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function lastCall() {
  return h.calls.at(-1)!;
}

function lastBody() {
  return JSON.parse(String(lastCall().init.body));
}

describe("wompiConfigFromEnv", () => {
  const fullEnv = {
    WOMPI_PRIVATE_KEY: "prv_test_1",
    WOMPI_PUBLIC_KEY: "pub_test_1",
    WOMPI_INTEGRITY_KEY: "test_integrity_1",
    WOMPI_WEBHOOK_SECRET: "test_events_1",
  };

  it("por defecto apunta al sandbox", () => {
    const cfg = wompiConfigFromEnv(fullEnv);
    expect(cfg.baseUrl).toBe("https://sandbox.wompi.co/v1");
  });

  it("WOMPI_ENV=production apunta a producción", () => {
    const cfg = wompiConfigFromEnv({ ...fullEnv, WOMPI_ENV: "production" });
    expect(cfg.baseUrl).toBe("https://production.wompi.co/v1");
  });

  it("WOMPI_BASE_URL tiene precedencia (túneles/proxies)", () => {
    const cfg = wompiConfigFromEnv({
      ...fullEnv,
      WOMPI_BASE_URL: "https://proxy.local/wompi/v1",
    });
    expect(cfg.baseUrl).toBe("https://proxy.local/wompi/v1");
  });

  it("sin claves → WompiNotConfiguredError (nunca un cliente roto)", () => {
    expect(() => wompiConfigFromEnv({})).toThrow(WompiNotConfiguredError);
    expect(() =>
      wompiConfigFromEnv({ ...fullEnv, WOMPI_INTEGRITY_KEY: "" }),
    ).toThrow(WompiNotConfiguredError);
    expect(isWompiConfigured({})).toBe(false);
    expect(isWompiConfigured(fullEnv)).toBe(true);
  });
});

describe("createTransaction", () => {
  const base = {
    reference: "SUB-2026-000001",
    amountInCents: 15_000_000,
    customerEmail: "cliente@example.com",
    paymentSourceId: 3891,
    acceptanceToken: "eyJhbGci.terms",
    acceptPersonalAuth: "eyJhbGci.habeas",
    recurrent: true,
    paymentDescription: "Suscripción Pro",
  };

  it("POST /transactions con llave privada y body snake_case", async () => {
    h.body = { data: { id: "txn-1", status: "APPROVED" } };
    const client = new WompiClient(CONFIG);
    const txn = await client.createTransaction(base);

    expect(lastCall().url).toBe("https://sandbox.wompi.co/v1/transactions");
    expect(lastCall().init.method).toBe("POST");
    expect(lastCall().init.headers).toMatchObject({
      Authorization: "Bearer prv_test_abc123",
      "Content-Type": "application/json",
    });
    expect(lastBody()).toMatchObject({
      amount_in_cents: 15_000_000,
      currency: "COP",
      customer_email: "cliente@example.com",
      reference: "SUB-2026-000001",
      payment_source_id: 3891,
      acceptance_token: "eyJhbGci.terms",
      accept_personal_auth: "eyJhbGci.habeas",
      recurrent: true,
      payment_description: "Suscripción Pro",
    });
    // La firma viaja calculada con la llave de integridad.
    expect(lastBody().signature).toBe(
      integritySignature({
        reference: base.reference,
        amountInCents: base.amountInCents,
        integrityKey: CONFIG.integrityKey,
      }),
    );
    expect(txn).toMatchObject({ id: "txn-1", status: "APPROVED" });
  });

  it("la reference de un reintento conserva el sufijo -R<n> intacto en el body (GAP-2)", async () => {
    // Contrato de unicidad del dunning (D9): cada intento viaja con una
    // reference distinta (<number>-R<n>) y Wompi rechaza referencias
    // duplicadas con 422. Si el cliente recortara/normalizara el
    // sufijo, dos intentos colisionarían en la pasarela.
    h.body = { data: { id: "txn-r2", status: "DECLINED" } };
    const client = new WompiClient(CONFIG);
    await client.createTransaction({
      ...base,
      reference: "SUB-2026-000001-R2",
    });
    expect(lastBody().reference).toBe("SUB-2026-000001-R2");
    // La firma de integridad se calcula sobre la reference COMPLETA.
    expect(lastBody().signature).toBe(
      integritySignature({
        reference: "SUB-2026-000001-R2",
        amountInCents: base.amountInCents,
        integrityKey: CONFIG.integrityKey,
      }),
    );
  });

  it("rechaza montos no enteros ANTES de tocar la red", async () => {
    const client = new WompiClient(CONFIG);
    await expect(
      client.createTransaction({ ...base, amountInCents: 1500.5 }),
    ).rejects.toThrow(/entero/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exige los dos tokens de aceptación (habeas data, Colombia)", async () => {
    const client = new WompiClient(CONFIG);
    const { acceptPersonalAuth: _drop, ...sinHabeas } = base;
    void _drop;
    await expect(
      client.createTransaction(sinHabeas as typeof base),
    ).rejects.toThrow(/accept/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("422 de Wompi → WompiApiError con status y payload", async () => {
    h.status = 422;
    h.body = {
      error: { type: "INPUT_VALIDATION_ERROR", messages: { reference: ["duplicada"] } },
    };
    const client = new WompiClient(CONFIG);
    const err = await client.createTransaction(base).catch((e) => e);
    expect(err).toBeInstanceOf(WompiApiError);
    expect((err as WompiApiError).status).toBe(422);
    expect((err as WompiApiError).payload).toMatchObject({
      error: { type: "INPUT_VALIDATION_ERROR" },
    });
  });
});

describe("createPaymentSource", () => {
  const base = {
    type: "CARD" as const,
    token: "tok_test_123",
    customerEmail: "cliente@example.com",
    acceptanceToken: "eyJhbGci.terms",
    acceptPersonalAuth: "eyJhbGci.habeas",
  };

  it("POST /payment_sources con llave privada", async () => {
    h.body = { data: { id: 3891, type: "CARD", status: "AVAILABLE" } };
    const client = new WompiClient(CONFIG);
    const src = await client.createPaymentSource(base);
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/payment_sources",
    );
    expect(lastBody()).toMatchObject({
      type: "CARD",
      token: "tok_test_123",
      customer_email: "cliente@example.com",
      acceptance_token: "eyJhbGci.terms",
      accept_personal_auth: "eyJhbGci.habeas",
    });
    expect(src).toMatchObject({ id: 3891, status: "AVAILABLE" });
  });

  it("exige accept_personal_auth (obligatorio en Colombia)", async () => {
    const client = new WompiClient(CONFIG);
    const { acceptPersonalAuth: _drop, ...sinHabeas } = base;
    void _drop;
    await expect(
      client.createPaymentSource(sinHabeas as typeof base),
    ).rejects.toThrow(/accept/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("consultas GET", () => {
  it("getTransaction usa la llave privada y desenvuelve data", async () => {
    h.body = { data: { id: "txn-9", status: "PENDING" } };
    const client = new WompiClient(CONFIG);
    const txn = await client.getTransaction("txn-9");
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/transactions/txn-9",
    );
    expect(lastCall().init.method).toBe("GET");
    expect(lastCall().init.headers).toMatchObject({
      Authorization: "Bearer prv_test_abc123",
    });
    expect(txn).toMatchObject({ id: "txn-9", status: "PENDING" });
  });

  it("getPaymentSource desenvuelve data", async () => {
    h.body = { data: { id: 42, type: "CARD", status: "PENDING" } };
    const client = new WompiClient(CONFIG);
    const src = await client.getPaymentSource(42);
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/payment_sources/42",
    );
    expect(src).toMatchObject({ id: 42, status: "PENDING" });
  });

  it("getAcceptanceContracts usa la llave PÚBLICA sobre /merchants/{pub}", async () => {
    h.body = {
      status: "CREATED",
      data: {
        presigned_acceptance: {
          contracts: [
            {
              type: "TERMS_AND_CONDITIONS",
              permalink: "https://wompi.co/terminos.pdf",
              acceptance_token: "eyJ.terms",
            },
            {
              type: "PERSONAL_DATA_AUTH",
              permalink: "https://wompi.co/habeas.pdf",
              acceptance_token: "eyJ.habeas",
            },
          ],
        },
      },
    };
    const client = new WompiClient(CONFIG);
    const contracts = await client.getAcceptanceContracts();
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/merchants/pub_test_xyz789",
    );
    expect(lastCall().init.headers).toMatchObject({
      Authorization: "Bearer pub_test_xyz789",
    });
    expect(contracts).toEqual([
      {
        type: "TERMS_AND_CONDITIONS",
        permalink: "https://wompi.co/terminos.pdf",
        acceptanceToken: "eyJ.terms",
      },
      {
        type: "PERSONAL_DATA_AUTH",
        permalink: "https://wompi.co/habeas.pdf",
        acceptanceToken: "eyJ.habeas",
      },
    ]);
  });
});

describe("splitAcceptanceTokens", () => {
  it("separa términos y habeas data; lanza si falta alguno", () => {
    const contracts = [
      { type: "TERMS_AND_CONDITIONS", permalink: "a", acceptanceToken: "t1" },
      { type: "PERSONAL_DATA_AUTH", permalink: "b", acceptanceToken: "t2" },
    ];
    expect(splitAcceptanceTokens(contracts)).toEqual({
      acceptanceToken: "t1",
      acceptPersonalAuth: "t2",
      termsUrl: "a",
      habeasDataUrl: "b",
    });
    expect(() => splitAcceptanceTokens([contracts[0]])).toThrow(/habeas|datos/i);
  });
});

describe("createPaymentLink (superficie para E3B)", () => {
  it("POST /payment_links con currency COP forzado", async () => {
    h.body = { data: { id: "link-1", name: "Cobro" } };
    const client = new WompiClient(CONFIG);
    await client.createPaymentLink({
      name: "Cobro",
      description: "Pago del pedido",
      singleUse: true,
      amountInCents: 50_000,
      sku: "deal-1",
      redirectUrl: "https://app.test/gracias",
    });
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/payment_links",
    );
    expect(lastBody()).toMatchObject({
      name: "Cobro",
      description: "Pago del pedido",
      single_use: true,
      collect_shipping: false,
      currency: "COP",
      amount_in_cents: 50_000,
      sku: "deal-1",
      redirect_url: "https://app.test/gracias",
    });
  });

  it("rechaza montos no enteros", async () => {
    const client = new WompiClient(CONFIG);
    await expect(
      client.createPaymentLink({
        name: "x",
        description: "y",
        singleUse: true,
        amountInCents: 10.5,
      }),
    ).rejects.toThrow(/entero/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("listPaymentLinks", () => {
  it("GET /payment_links?limit=1 con llave privada (ping BYOA)", async () => {
    h.body = { data: [{ id: "link-1", name: "Cobro" }] };
    const client = new WompiClient(CONFIG);
    const links = await client.listPaymentLinks(1);

    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/payment_links?limit=1",
    );
    expect(lastCall().init.method ?? "GET").toBe("GET");
    expect(lastCall().init.headers).toMatchObject({
      Authorization: `Bearer ${CONFIG.privateKey}`,
    });
    expect(links).toEqual([{ id: "link-1", name: "Cobro" }]);
  });

  it("limit por defecto 10, acotado a [1, 100]", async () => {
    h.body = { data: [] };
    const client = new WompiClient(CONFIG);

    await client.listPaymentLinks();
    expect(lastCall().url).toContain("limit=10");

    await client.listPaymentLinks(0);
    expect(lastCall().url).toContain("limit=1");

    await client.listPaymentLinks(5000);
    expect(lastCall().url).toContain("limit=100");
  });

  it("limit no finito (NaN/Infinity) → default 10, nunca basura en la URL", async () => {
    h.body = { data: [] };
    const client = new WompiClient(CONFIG);

    await client.listPaymentLinks(Number.NaN);
    expect(lastCall().url).toBe(
      "https://sandbox.wompi.co/v1/payment_links?limit=10",
    );

    await client.listPaymentLinks(Number.POSITIVE_INFINITY);
    expect(lastCall().url).toContain("limit=10");

    await client.listPaymentLinks(Number.NEGATIVE_INFINITY);
    expect(lastCall().url).toContain("limit=10");
  });

  it("respuesta sin data → lista vacía (nunca undefined)", async () => {
    h.body = {};
    const client = new WompiClient(CONFIG);
    expect(await client.listPaymentLinks(1)).toEqual([]);
  });

  it("error HTTP → WompiApiError con el status", async () => {
    h.status = 401;
    h.body = { error: { type: "AUTH_ERROR" } };
    const client = new WompiClient(CONFIG);
    const err = (await client.listPaymentLinks(1).catch((e: unknown) => e)) as WompiApiError;
    expect(err).toBeInstanceOf(WompiApiError);
    expect(err.status).toBe(401);
  });
});

// ------------------------------------------------------------
// createWompiClient — factoría BYOA (M4/E3B): el cliente se arma
// con las claves DESCIFRADAS de la cuenta (getWompiSecrets), no con
// variables de entorno. `integrityKey` es opcional porque los links
// de pago no llevan firma de integridad (solo /transactions la usa).
// ------------------------------------------------------------

describe("createWompiClient (BYOA)", () => {
  const KEYS = { publicKey: "pub_test_cliente", privateKey: "prv_test_cliente" };

  it("arma el cliente con las claves inyectadas y base sandbox por default", async () => {
    h.body = { data: { id: "link-1" } };
    const client = createWompiClient(KEYS, { env: {} });
    await client.createPaymentLink({
      name: "Cobro",
      description: "d",
      singleUse: true,
      amountInCents: 1000,
    });
    const call = lastCall();
    expect(call.url).toBe("https://sandbox.wompi.co/v1/payment_links");
    expect((call.init.headers as Record<string, string>).Authorization).toBe(
      "Bearer prv_test_cliente",
    );
  });

  it("WOMPI_ENV=production elige la base de producción; WOMPI_BASE_URL gana", () => {
    const prod = createWompiClient(KEYS, { env: { WOMPI_ENV: "production" } });
    expect((prod as unknown as { cfg: { baseUrl: string } }).cfg.baseUrl).toBe(
      "https://production.wompi.co/v1",
    );
    const custom = createWompiClient(KEYS, {
      env: { WOMPI_BASE_URL: "https://proxy.test/v1/" },
    });
    expect((custom as unknown as { cfg: { baseUrl: string } }).cfg.baseUrl).toBe(
      "https://proxy.test/v1",
    );
  });

  it("integrityKey opcional: default vacío no rompe la construcción", () => {
    const client = createWompiClient(KEYS, { env: {} });
    expect((client as unknown as { cfg: { integrityKey: string } }).cfg.integrityKey).toBe("");
    const withKey = createWompiClient({ ...KEYS, integrityKey: "ik" }, { env: {} });
    expect((withKey as unknown as { cfg: { integrityKey: string } }).cfg.integrityKey).toBe("ik");
  });
});

describe("paymentLinkUrl", () => {
  it("construye la URL compartible del link (Paso 2, docs Wompi)", () => {
    expect(paymentLinkUrl("abc-123", { env: {} })).toBe("https://checkout.wompi.co/l/abc-123");
  });

  it("WOMPI_LINK_SHARE_BASE_URL overridea la base (sin doble slash)", () => {
    expect(
      paymentLinkUrl("abc-123", { env: { WOMPI_LINK_SHARE_BASE_URL: "https://pay.test/l/" } }),
    ).toBe("https://pay.test/l/abc-123");
  });

  it("default del parámetro: process.env", () => {
    vi.stubEnv("WOMPI_LINK_SHARE_BASE_URL", "https://env.test/l");
    expect(paymentLinkUrl("x1")).toBe("https://env.test/l/x1");
    vi.unstubAllEnvs();
    expect(paymentLinkUrl("x1")).toBe("https://checkout.wompi.co/l/x1");
  });
});

// ------------------------------------------------------------
// J2 FIX 2a — timeout por request (WOMPI_TIMEOUT_MS, default 15s).
// Un Wompi colgado no puede congelar el turno (suscripción ni BYOA):
// el fetch central lleva AbortSignal.timeout y el cuelgue se traduce
// a WompiApiError(408), que aguas arriba ya es un fallo manejado.
// ------------------------------------------------------------

import { wompiTimeoutMs } from "./client";

describe("timeout por request (WOMPI_TIMEOUT_MS)", () => {
  it("wompiTimeoutMs: default 15000, override por env, inválido → default", () => {
    expect(wompiTimeoutMs({})).toBe(15_000);
    expect(wompiTimeoutMs({ WOMPI_TIMEOUT_MS: "3000" })).toBe(3000);
    expect(wompiTimeoutMs({ WOMPI_TIMEOUT_MS: "basura" })).toBe(15_000);
    expect(wompiTimeoutMs({ WOMPI_TIMEOUT_MS: "-5" })).toBe(15_000);
  });

  it("toda request lleva un AbortSignal", async () => {
    const client = new WompiClient(CONFIG);
    await client.listPaymentLinks(1);
    expect(lastCall().init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fetch colgante → aborta y lanza WompiApiError(408)", async () => {
    vi.stubEnv("WOMPI_TIMEOUT_MS", "25");
    // Fetch que NUNCA resuelve por su cuenta: solo rechaza cuando la
    // signal del cliente se aborta — el cuelgue real de Wompi.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal;
            signal.addEventListener("abort", () => {
              const reason = signal.reason as Error;
              reject(
                Object.assign(new Error(reason?.message ?? "aborted"), {
                  name: reason?.name ?? "AbortError",
                }),
              );
            });
          }),
      ),
    );
    const client = new WompiClient(CONFIG);
    await expect(client.createPaymentLink({
      name: "Cobro",
      description: "d",
      singleUse: true,
      amountInCents: 1000,
    })).rejects.toMatchObject({ name: "WompiApiError", status: 408 });
    vi.unstubAllEnvs();
  });

  it("aplica también al flujo BYOA vía createWompiClient", async () => {
    vi.stubEnv("WOMPI_TIMEOUT_MS", "25");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal as AbortSignal;
            signal.addEventListener("abort", () =>
              reject(
                Object.assign(new Error("timeout"), { name: "TimeoutError" }),
              ),
            );
          }),
      ),
    );
    const client = createWompiClient({
      publicKey: "pub_test_x",
      privateKey: "prv_test_x",
    });
    await expect(
      client.createPaymentLink({
        name: "Cobro",
        description: "d",
        singleUse: true,
        amountInCents: 1000,
      }),
    ).rejects.toBeInstanceOf(WompiApiError);
    vi.unstubAllEnvs();
  });
});
