import { describe, expect, it } from "vitest";

import { normalizeAddonCheckoutResponse } from "./addon-checkout-response";

async function parse(body: string, status = 200) {
  const res = new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
  const payload = await res.json().catch(() => null);
  return normalizeAddonCheckoutResponse(res, payload);
}

describe("normalizeAddonCheckoutResponse", () => {
  it("body no-JSON con 200 → error, nunca approved implícito", async () => {
    const r = await parse("<html>proxy noise</html>", 200);
    expect(r.status).toBe("error");
    expect(r.status).not.toBe("approved");
    expect(r.error).toBe("200");
  });

  it("body vacío o sin status → error", async () => {
    expect((await parse("{}", 200)).status).toBe("error");
    expect((await parse("null", 200)).status).toBe("error");
  });

  it("approved conserva purchase y status del server", async () => {
    const r = await parse(
      JSON.stringify({
        status: "approved",
        purchase: {
          id: "p-1",
          status: "paid",
          expires_at: "2027-01-01T00:00:00.000Z",
        },
      }),
    );
    expect(r.status).toBe("approved");
    expect(r.purchase?.id).toBe("p-1");
    expect(r.purchase?.expires_at).toBe("2027-01-01T00:00:00.000Z");
  });

  it("202 three_ds_pending conserva purchaseId y URL", async () => {
    const r = await parse(
      JSON.stringify({
        status: "three_ds_pending",
        purchaseId: "p-2",
        threeDsUrl: "https://3ds.test/challenge",
      }),
      202,
    );
    expect(r.status).toBe("three_ds_pending");
    expect(r.purchaseId).toBe("p-2");
    expect(r.threeDsUrl).toBe("https://3ds.test/challenge");
  });

  it("402 declined conserva el mensaje", async () => {
    const r = await parse(
      JSON.stringify({ status: "declined", message: "Tarjeta rechazada" }),
      402,
    );
    expect(r.status).toBe("declined");
    expect(r.message).toBe("Tarjeta rechazada");
  });

  it("4xx con body de error del server → error con mensaje", async () => {
    const r = await parse(
      JSON.stringify({ status: "error", error: "No aplica a tu plan." }),
      409,
    );
    expect(r.status).toBe("error");
    expect(r.error).toContain("No aplica");
  });
});
