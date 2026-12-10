/**
 * PaymentGateway — la costura multi-pasarela (condición de arquitectura
 * de la decisión D4): el resto del billing (checkout, webhook, cron de
 * renovaciones) depende de esta interfaz neutral, NO de WompiClient.
 * Si Mercado Pago entra como 2ª pasarela (triggers de la decisión), se
 * agrega un adapter sin tocar la lógica de suscripción.
 *
 * El test usa un cliente Wompi estructuralmente falso y fija:
 *  - normalización de estados (APPROVED→approved, PENDING→pending…),
 *  - ids de fuente numéricos → string (la DB guarda TEXT),
 *  - getPaymentGateway lanza WompiNotConfiguredError sin claves.
 */
import { describe, expect, it, vi } from "vitest";

import {
  createWompiGateway,
  getPaymentGateway,
  type PaymentGateway,
} from "./gateway";
import { WompiNotConfiguredError } from "@/lib/wompi/client";

function fakeWompiClient(overrides: Record<string, unknown> = {}) {
  return {
    getAcceptanceContracts: vi.fn(async () => [
      { type: "TERMS_AND_CONDITIONS", permalink: "t.pdf", acceptanceToken: "tok-terms" },
      { type: "PERSONAL_DATA_AUTH", permalink: "h.pdf", acceptanceToken: "tok-habeas" },
    ]),
    createPaymentSource: vi.fn(async () => ({
      id: 3891,
      type: "CARD",
      status: "AVAILABLE",
      public_data: { last_four: "4242" },
    })),
    getPaymentSource: vi.fn(async () => ({
      id: 3891,
      type: "CARD",
      status: "PENDING",
      extra: { is_three_ds: true, three_ds_url: "https://3ds.test/challenge" },
    })),
    createTransaction: vi.fn(async () => ({
      id: "txn-1",
      reference: "SUB-2026-000001",
      status: "APPROVED",
      status_message: null,
      amount_in_cents: 15000000,
      currency: "COP",
    })),
    getTransaction: vi.fn(async () => ({
      id: "txn-2",
      reference: "SUB-2026-000001-R2",
      status: "DECLINED",
      status_message: "Fondos insuficientes",
      amount_in_cents: 15000000,
      currency: "COP",
    })),
    ...overrides,
  };
}

describe("createWompiGateway — normalización", () => {
  it("getAcceptance devuelve los dos tokens y las URLs de los contratos", async () => {
    const gw: PaymentGateway = createWompiGateway(fakeWompiClient() as never);
    await expect(gw.getAcceptance()).resolves.toEqual({
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      termsUrl: "t.pdf",
      habeasDataUrl: "h.pdf",
    });
  });

  it("createSource normaliza AVAILABLE→available e id numérico→string", async () => {
    const gw = createWompiGateway(fakeWompiClient() as never);
    const src = await gw.createSource({
      type: "CARD",
      token: "tok_test_1",
      customerEmail: "c@example.com",
      acceptanceToken: "a",
      acceptPersonalAuth: "b",
    });
    expect(src).toMatchObject({
      id: "3891",
      status: "available",
      type: "CARD",
      lastFour: "4242",
    });
  });

  it("getSource expone la URL del desafío 3DS y PENDING→pending", async () => {
    const gw = createWompiGateway(fakeWompiClient() as never);
    const src = await gw.getSource("3891");
    expect(src.status).toBe("pending");
    expect(src.threeDsUrl).toBe("https://3ds.test/challenge");
  });

  it("normalizeSource conserva customer_email (defensa C1: el checkout lo valida contra el perfil)", async () => {
    const gw = createWompiGateway(
      fakeWompiClient({
        getPaymentSource: vi.fn(async () => ({
          id: 3891,
          type: "CARD",
          status: "AVAILABLE",
          customer_email: "owner@example.com",
        })),
      }) as never,
    );
    const src = await gw.getSource("3891");
    expect(src.customerEmail).toBe("owner@example.com");
  });

  it("charge normaliza APPROVED→approved con monto y moneda", async () => {
    const gw = createWompiGateway(fakeWompiClient() as never);
    const charge = await gw.charge({
      reference: "SUB-2026-000001",
      amountInCents: 15_000_000,
      customerEmail: "c@example.com",
      sourceId: "3891",
      acceptanceToken: "a",
      acceptPersonalAuth: "b",
      recurrent: true,
    });
    expect(charge).toMatchObject({
      id: "txn-1",
      status: "approved",
      amountInCents: 15_000_000,
      currency: "COP",
    });
  });

  it("getCharge normaliza DECLINED→declined conservando el mensaje", async () => {
    const gw = createWompiGateway(fakeWompiClient() as never);
    const charge = await gw.getCharge("txn-2");
    expect(charge.status).toBe("declined");
    expect(charge.statusMessage).toBe("Fondos insuficientes");
  });

  it("charge mapea el contrato COMPLETO de createTransaction (F9)", async () => {
    // Contrato de cobro del gateway: paymentSourceId = la fuente
    // tokenizada (de la sesión en renovaciones/3DS), recurrent:true
    // (COF que habilita los 3RI del cron), reference = número de la
    // invoice con sufijo -R<n> por reintento, customer_email del
    // perfil, amount_in_cents = precio del plan × 100.
    const client = fakeWompiClient();
    const gw = createWompiGateway(client as never);

    await gw.charge({
      reference: "SUB-2026-000001-R2",
      amountInCents: 150_000 * 100, // precio del plan (COP) × 100
      customerEmail: "owner@example.com",
      sourceId: "3891",
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      recurrent: true,
      description: "Suscripción Pro — partrio",
    });

    expect(client.createTransaction).toHaveBeenCalledWith({
      reference: "SUB-2026-000001-R2",
      amountInCents: 15_000_000,
      customerEmail: "owner@example.com",
      paymentSourceId: "3891",
      acceptanceToken: "tok-terms",
      acceptPersonalAuth: "tok-habeas",
      recurrent: true,
      paymentDescription: "Suscripción Pro — partrio",
    });
  });

  it("el provider declarado es 'wompi'", () => {
    const gw = createWompiGateway(fakeWompiClient() as never);
    expect(gw.provider).toBe("wompi");
  });
});

describe("getPaymentGateway", () => {
  it("sin claves de entorno lanza WompiNotConfiguredError", () => {
    expect(() => getPaymentGateway({})).toThrow(WompiNotConfiguredError);
  });

  it("con claves completas devuelve el gateway de Wompi", () => {
    const gw = getPaymentGateway({
      WOMPI_PRIVATE_KEY: "prv_test_1",
      WOMPI_PUBLIC_KEY: "pub_test_1",
      WOMPI_INTEGRITY_KEY: "test_integrity_1",
    });
    expect(gw.provider).toBe("wompi");
  });
});
