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
