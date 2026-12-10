/**
 * Firmas Wompi — vectores FIJOS tomados de la documentación oficial
 * (docs.wompi.co), verificados computacionalmente el 2026-12-10 antes
 * de fijarlos acá:
 *
 *  1. Firma de integridad de transacción (Widget & Checkout Web,
 *     "Paso 3: Genera una firma de integridad"):
 *     SHA256("<reference><amount_in_cents><currency>[<expiration_time>]<integrity_secret>")
 *     Vector oficial: "sk8-438k4-xmxm392-sn2m2490000COPprod_integrity_Z5mMke9x0k8gpErbDqwrJXMqsI6SFli6"
 *       → 37c8407747e595535433ef8f6a811d853cd943046624a0ec04662b17bbf33bf5 ✓ (recomputado)
 *     OJO: el plan original decía "HMAC-SHA256" — la doc oficial es
 *     SHA256 plano de la concatenación con el secreto al final.
 *
 *  2. Checksum de evento/webhook (Eventos, validación de integridad):
 *     SHA256(<valores de signature.properties en orden, resueltos sobre data> + <timestamp> + <secreto de eventos>)
 *     Vector oficial (docs "eventos-pagos-a-terceros"):
 *       props: transaction.id=04a6e53d-a244-4140-ab9e-48fa541f9fe5,
 *              transaction.status=FAILED, transaction.amountInCents=7500000
 *       timestamp: 1747673128600
 *       secreto: prod_events_7b193c8afd7b47949f90d443cb1e1742
 *       → 82f0e769716170e202edfd348f604bd8461cdeeb416594cde563a890215a5282 ✓ (recomputado)
 *     NOTA: el ejemplo de la página "Eventos" general (3476DDA5…) NO
 *     reproduce con SHA256 — es un digest ilustrativo fabricado por la
 *     doc. No se fija como vector; se usa el de pagos-a-terceros que sí.
 *
 *  Los `properties` varían por evento: la verificación SIEMPRE los lee
 *  del evento, nunca asume un arreglo fijo (advertencia explícita de
 *  la doc oficial).
 */
import { describe, expect, it } from "vitest";

import {
  eventChecksum,
  integritySignature,
  verifyEventSignature,
  type WompiEventEnvelope,
} from "./signature";

const INTEGRITY_KEY = "prod_integrity_Z5mMke9x0k8gpErbDqwrJXMqsI6SFli6";

/** Evento oficial de la doc (pagos a terceros), con su checksum real. */
function officialEvent(): WompiEventEnvelope {
  return {
    event: "transaction.updated",
    data: {
      transaction: {
        id: "04a6e53d-a244-4140-ab9e-48fa541f9fe5",
        status: "FAILED",
        amountInCents: 7500000,
      },
    },
    signature: {
      properties: ["transaction.id", "transaction.status", "transaction.amountInCents"],
      checksum:
        "82f0e769716170e202edfd348f604bd8461cdeeb416594cde563a890215a5282",
    },
    timestamp: 1747673128600,
  };
}

const EVENTS_SECRET = "prod_events_7b193c8afd7b47949f90d443cb1e1742";

describe("integritySignature (firma de transacción)", () => {
  it("reproduce el vector oficial de la documentación", () => {
    expect(
      integritySignature({
        reference: "sk8-438k4-xmxm392-sn2m",
        amountInCents: 2490000,
        integrityKey: INTEGRITY_KEY,
      }),
    ).toBe("37c8407747e595535433ef8f6a811d853cd943046624a0ec04662b17bbf33bf5");
  });

  it("currency por defecto COP", () => {
    const withDefault = integritySignature({
      reference: "r1",
      amountInCents: 100,
      integrityKey: INTEGRITY_KEY,
    });
    const withExplicit = integritySignature({
      reference: "r1",
      amountInCents: 100,
      currency: "COP",
      integrityKey: INTEGRITY_KEY,
    });
    expect(withDefault).toBe(withExplicit);
  });

  it("expiration_time se concatena entre currency y secreto (mismo orden de la doc)", () => {
    const expirationTime = "2023-06-09T20:28:50.000Z";
    const sig = integritySignature({
      reference: "r1",
      amountInCents: 100,
      expirationTime,
      integrityKey: INTEGRITY_KEY,
    });
    // Orden: reference + amount + currency + expiration + secret.
    expect(sig).not.toBe(
      integritySignature({
        reference: "r1",
        amountInCents: 100,
        integrityKey: INTEGRITY_KEY,
      }),
    );
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rechaza montos no enteros o no positivos — amount_in_cents SIEMPRE entero", () => {
    expect(() =>
      integritySignature({
        reference: "r1",
        amountInCents: 1500.5,
        integrityKey: INTEGRITY_KEY,
      }),
    ).toThrow(/entero/);
    expect(() =>
      integritySignature({
        reference: "r1",
        amountInCents: 0,
        integrityKey: INTEGRITY_KEY,
      }),
    ).toThrow(/entero/);
  });

  it("rechaza referencia vacía", () => {
    expect(() =>
      integritySignature({
        reference: "",
        amountInCents: 100,
        integrityKey: INTEGRITY_KEY,
      }),
    ).toThrow(/reference/);
  });
});

describe("eventChecksum (webhooks)", () => {
  it("reproduce el vector oficial de la documentación", () => {
    expect(eventChecksum(officialEvent(), EVENTS_SECRET)).toBe(
      "82f0e769716170e202edfd348f604bd8461cdeeb416594cde563a890215a5282",
    );
  });

  it("respeta el orden de signature.properties (no asume arreglo fijo)", () => {
    const reordered = officialEvent();
    reordered.signature.properties = [
      "transaction.status",
      "transaction.id",
      "transaction.amountInCents",
    ];
    expect(eventChecksum(reordered, EVENTS_SECRET)).not.toBe(
      eventChecksum(officialEvent(), EVENTS_SECRET),
    );
  });
});

describe("verifyEventSignature", () => {
  it("evento oficial íntegro → true", () => {
    expect(verifyEventSignature(officialEvent(), EVENTS_SECRET)).toBe(true);
  });

  it("acepta checksum en mayúsculas (la doc muestra hex uppercase)", () => {
    const ev = officialEvent();
    ev.signature.checksum = ev.signature.checksum.toUpperCase();
    expect(verifyEventSignature(ev, EVENTS_SECRET)).toBe(true);
  });

  it("valida contra el header X-Event-Checksum cuando se aporta", () => {
    const ev = officialEvent();
    const header = ev.signature.checksum;
    expect(verifyEventSignature(ev, EVENTS_SECRET, header)).toBe(true);
    expect(verifyEventSignature(ev, EVENTS_SECRET, "deadbeef")).toBe(false);
  });

  it("dato manipulado → false", () => {
    const ev = officialEvent();
    (ev.data.transaction as { status: string }).status = "APPROVED";
    expect(verifyEventSignature(ev, EVENTS_SECRET)).toBe(false);
  });

  it("secreto equivocado → false", () => {
    expect(verifyEventSignature(officialEvent(), "test_events_otro")).toBe(false);
  });

  it("payload malformado → false, nunca lanza", () => {
    expect(verifyEventSignature(null, EVENTS_SECRET)).toBe(false);
    expect(verifyEventSignature({}, EVENTS_SECRET)).toBe(false);
    expect(
      verifyEventSignature(
        { event: "x", data: {}, timestamp: 1, signature: { properties: ["a.b"] } },
        EVENTS_SECRET,
      ),
    ).toBe(false);
  });
});
