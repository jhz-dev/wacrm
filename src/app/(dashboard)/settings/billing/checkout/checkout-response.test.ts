/**
 * normalizeCheckoutResponse — contrato de parseo de la respuesta de
 * POST /api/billing/checkout (fix M5).
 *
 * El bug: la página hacía `status: payload?.status ?? (res.ok ?
 * 'approved' : 'error')` — un 200 con body no-JSON (p.ej. un HTML de
 * proxy/CDN) fabricaba un cobro APROBADO sin cobro real. Regla: el
 * 'approved' solo existe si el body lo declara explícitamente; body
 * inválido → SIEMPRE 'error' (pantalla de error + reintento).
 */
import { describe, expect, it } from "vitest";

import { normalizeCheckoutResponse } from "./checkout-response";

async function parse(body: string, status = 200) {
  const res = new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
  const payload = await res.json().catch(() => null);
  return normalizeCheckoutResponse(res, payload);
}

describe("normalizeCheckoutResponse", () => {
  it("Response 200 + body '<html>' (no-JSON) → status 'error', NUNCA approved", async () => {
    const r = await parse("<html>gateway noise</html>", 200);
    expect(r.status).toBe("error");
    expect(r.status).not.toBe("approved");
    expect(r.error).toBe("200");
  });

  it("Response 200 + JSON vacío/sin status → 'error' (nunca approved implícito)", async () => {
    expect((await parse("{}", 200)).status).toBe("error");
    expect((await parse("[]", 200)).status).toBe("error");
    expect((await parse("null", 200)).status).toBe("error");
  });

  it("Response 200 + body válido approved → pasa el status del server", async () => {
    const r = await parse(
      JSON.stringify({
        status: "approved",
        invoice: { number: "SUB-2026-000001", periodEnd: "2027-01-11" },
      }),
    );
    expect(r.status).toBe("approved");
    expect(r.invoice?.number).toBe("SUB-2026-000001");
  });

  it("Response 202 + three_ds_pending → conserva sessionId y URL", async () => {
    const r = await parse(
      JSON.stringify({
        status: "three_ds_pending",
        checkoutSessionId: "ses-1",
        threeDsUrl: "https://3ds.test/challenge",
      }),
      202,
    );
    expect(r.status).toBe("three_ds_pending");
    expect(r.checkoutSessionId).toBe("ses-1");
    expect(r.threeDsUrl).toBe("https://3ds.test/challenge");
  });

  it("Response 402 + declined del server → declined con su mensaje", async () => {
    const r = await parse(
      JSON.stringify({ status: "declined", message: "Tarjeta rechazada" }),
      402,
    );
    expect(r.status).toBe("declined");
    expect(r.message).toBe("Tarjeta rechazada");
  });

  it("Response 5xx sin body utilizable → 'error' con el status HTTP", async () => {
    const r = await parse("", 502);
    expect(r.status).toBe("error");
    expect(r.error).toBe("502");
  });

  it("Response 4xx con body de error del server → 'error' con el mensaje del server", async () => {
    const r = await parse(
      JSON.stringify({ status: "error", error: "Ya tienes una suscripción activa." }),
      409,
    );
    expect(r.status).toBe("error");
    expect(r.error).toContain("suscripción");
  });
});
