/**
 * payments-form-logic — validación, payload y estado de conexión del
 * formulario BYOA. La regla que importa: webhookSecret en blanco NUNCA
 * viaja como "" (la ruta lo leería como limpieza explícita); se omite
 * y el secret guardado se preserva.
 */
import { describe, expect, it } from "vitest";

import type { WompiConfigView } from "@/lib/wompi/byoa-config";

import {
  buildSavePayload,
  connectionState,
  EMPTY_PAYMENTS_FORM,
  shouldResetForm,
  validatePaymentsForm,
} from "./payments-form-logic";

const CONNECTED_VIEW: WompiConfigView = {
  status: "connected",
  publicKeyMasked: "pub_test_••••••••cdef",
  hasPrivateKey: true,
  hasWebhookSecret: true,
};

describe("validatePaymentsForm", () => {
  it("formulario vacío → falta la llave privada primero", () => {
    expect(validatePaymentsForm(EMPTY_PAYMENTS_FORM)).toBe(
      "missingPrivateKey",
    );
  });

  it("sin pública → missingPublicKey", () => {
    expect(
      validatePaymentsForm({ ...EMPTY_PAYMENTS_FORM, privateKey: "prv_test_1" }),
    ).toBe("missingPublicKey");
  });

  it("claves presentes (aún con espacios) → válido", () => {
    expect(
      validatePaymentsForm({
        privateKey: "  prv_test_1 ",
        publicKey: " pub_test_1",
        webhookSecret: "",
      }),
    ).toBeNull();
  });

  it("whitespace-only cuenta como vacío", () => {
    expect(
      validatePaymentsForm({
        privateKey: "   ",
        publicKey: "pub_test_1",
        webhookSecret: "",
      }),
    ).toBe("missingPrivateKey");
  });
});

describe("buildSavePayload", () => {
  it("recorta claves y omite webhookSecret en blanco", () => {
    const payload = buildSavePayload({
      privateKey: " prv_test_1 ",
      publicKey: "pub_test_1 ",
      webhookSecret: "   ",
    });
    expect(payload).toEqual({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
    });
    expect("webhookSecret" in payload).toBe(false);
  });

  it("webhookSecret con texto → trimmed en el payload", () => {
    const payload = buildSavePayload({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
      webhookSecret: " evt_test_1 ",
    });
    expect(payload.webhookSecret).toBe("evt_test_1");
  });

  it("nunca manda string vacío (sería limpieza explícita)", () => {
    const payload = buildSavePayload({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
      webhookSecret: "",
    });
    expect(payload.webhookSecret).toBeUndefined();
  });
});

describe("connectionState", () => {
  it("sin vista (cargando/error) → disconnected (fail-closed)", () => {
    expect(connectionState(null)).toBe("disconnected");
  });

  it("vista conectada con llave privada → connected", () => {
    expect(connectionState(CONNECTED_VIEW)).toBe("connected");
  });

  it("fila connected SIN llave privada → disconnected", () => {
    expect(
      connectionState({ ...CONNECTED_VIEW, hasPrivateKey: false }),
    ).toBe("disconnected");
  });

  it("status disconnected → disconnected aunque haya claves", () => {
    expect(
      connectionState({ ...CONNECTED_VIEW, status: "disconnected" }),
    ).toBe("disconnected");
  });
});

describe("shouldResetForm", () => {
  it("primera carga (prev null) con cuenta → resetea", () => {
    expect(shouldResetForm(null, "acc-1")).toBe(true);
  });

  it("misma cuenta → NO resetea (el form en vuelo sobrevive)", () => {
    expect(shouldResetForm("acc-1", "acc-1")).toBe(false);
  });

  it("cambio de cuenta → resetea (nunca mostrar claves de otra cuenta)", () => {
    expect(shouldResetForm("acc-1", "acc-2")).toBe(true);
  });

  it("sin cuenta nueva (null/undefined/'') → NO resetea", () => {
    expect(shouldResetForm("acc-1", null)).toBe(false);
    expect(shouldResetForm("acc-1", undefined)).toBe(false);
    expect(shouldResetForm("acc-1", "")).toBe(false);
  });
});

// ------------------------------------------------------------
// Flujo de guardado y resultado del ping — extraídos del componente
// para poder mutar-probarlos sin DOM (el repo no tiene jsdom/RTL; el
// molde de render es payments-config.test.tsx con renderToStaticMarkup).
// ------------------------------------------------------------

import { vi } from "vitest";
import { resolveTestOutcome, savePaymentsConfig } from "./payments-form-logic";

function fakeT(key: string): string {
  return `cat:${key}`;
}

const FILLED_FORM = {
  privateKey: "prv_test_1",
  publicKey: "pub_test_1",
  webhookSecret: "evt_1",
};

function fetcherOf(impl: () => Promise<{ ok: boolean; status: number; data: unknown }>) {
  return vi.fn(async (_url: string, _init?: RequestInit) => {
    const r = await impl();
    return {
      ok: r.ok,
      status: r.status,
      json: async () => r.data,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe("savePaymentsConfig", () => {
  it("formulario inválido → texto de error, sin tocar la red", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const out = await savePaymentsConfig({
      form: EMPTY_PAYMENTS_FORM,
      t: fakeT,
      fetcher,
    });
    expect(out).toEqual({
      status: "invalid",
      errorText: "cat:form.missingPrivateKey",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("éxito → nextForm VACÍO (las claves nunca quedan en el form)", async () => {
    const fetcher = fetcherOf(async () => ({
      ok: true,
      status: 200,
      data: { config: {} },
    }));
    const out = await savePaymentsConfig({
      form: FILLED_FORM,
      t: fakeT,
      fetcher,
    });
    expect(out).toEqual({
      status: "saved",
      nextForm: EMPTY_PAYMENTS_FORM,
      text: "cat:form.saveSuccess",
    });
  });

  it("POSTea a /api/wompi/config con el payload recortado", async () => {
    const fetcher = fetcherOf(async () => ({ ok: true, status: 200, data: {} }));
    await savePaymentsConfig({
      form: { privateKey: " prv_test_1 ", publicKey: "pub_test_1", webhookSecret: "" },
      t: fakeT,
      fetcher,
    });
    const [url, init] = (fetcher as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    expect(url).toBe("/api/wompi/config");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse((init as { body: string }).body)).toEqual({
      privateKey: "prv_test_1",
      publicKey: "pub_test_1",
    });
  });

  it("400 del server → form tipeado se conserva y surfaced el error", async () => {
    const fetcher = fetcherOf(async () => ({
      ok: false,
      status: 400,
      data: { error: "La llave privada debe empezar con prv_test_" },
    }));
    const out = await savePaymentsConfig({
      form: FILLED_FORM,
      t: fakeT,
      fetcher,
    });
    expect(out).toEqual({
      status: "failed",
      nextForm: FILLED_FORM,
      text: "La llave privada debe empezar con prv_test_",
    });
  });

  it("fallo de red → failed con texto del catálogo, form conservado", async () => {
    const fetcher = (async () => {
      throw new Error("red caída");
    }) as unknown as typeof fetch;
    const out = await savePaymentsConfig({
      form: FILLED_FORM,
      t: fakeT,
      fetcher,
    });
    expect(out).toEqual({
      status: "failed",
      nextForm: FILLED_FORM,
      text: "cat:form.saveFailed",
    });
  });
});

describe("resolveTestOutcome", () => {
  it("HTTP ok + {ok:true} → texto de éxito del catálogo", () => {
    expect(
      resolveTestOutcome({ httpOk: true, data: { ok: true } }, fakeT),
    ).toEqual({ kind: "ok", text: "cat:test.success" });
  });

  it("HTTP ok + {ok:false, reason} → el reason del server", () => {
    expect(
      resolveTestOutcome(
        { httpOk: true, data: { ok: false, reason: "Wompi rechazó" } },
        fakeT,
      ),
    ).toEqual({ kind: "error", text: "Wompi rechazó" });
  });

  it("HTTP ok + {ok:false} sin reason → fallback test.failed", () => {
    expect(
      resolveTestOutcome({ httpOk: true, data: { ok: false } }, fakeT),
    ).toEqual({ kind: "error", text: "cat:test.failed" });
  });

  it("HTTP !ok con error → el error; sin error → test.networkError", () => {
    expect(
      resolveTestOutcome(
        { httpOk: false, data: { error: "Solo lectura" } },
        fakeT,
      ),
    ).toEqual({ kind: "error", text: "Solo lectura" });
    expect(
      resolveTestOutcome({ httpOk: false, data: null }, fakeT),
    ).toEqual({ kind: "error", text: "cat:test.networkError" });
  });
});
