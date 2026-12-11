/**
 * detectOnboardingSteps — detección en vivo de los pasos 1 y 2 del
 * wizard (T5.2). Vive en src/lib (no en la ruta) porque toca
 * byoa-config, módulo server-only con frontera estática
 * (byoa-boundary.test.ts): las rutas consumen la detección ya
 * resuelta y jamás ven getWompiSecrets.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  whatsappRow: null as unknown,
  whatsappThrows: false,
  wompiStatus: "disconnected" as "disconnected" | "connected",
  wompiThrows: false,
}));

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiConfig: vi.fn(async () => {
    if (h.wompiThrows) throw new Error("byoa db down");
    return { status: h.wompiStatus };
  }),
}));

import { detectOnboardingSteps } from "./detect";

function makeSupabase() {
  return {
    from: (table: string) => {
      if (table !== "whatsapp_config") {
        throw new Error(`tabla inesperada: ${table}`);
      }
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (h.whatsappThrows) throw new Error("rls down");
                return { data: h.whatsappRow, error: null };
              },
            }),
          }),
        }),
      };
    },
  };
}

const db = () => makeSupabase() as never;

function reset() {
  h.whatsappRow = null;
  h.whatsappThrows = false;
  h.wompiStatus = "disconnected";
  h.wompiThrows = false;
}

beforeEach(() => {
  reset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("detectOnboardingSteps", () => {
  it("nada conectado → ambos false", async () => {
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: false,
      payments: false,
    });
  });

  it("whatsapp_config connected + BYOA connected → ambos true", async () => {
    h.whatsappRow = { id: "wac-1" };
    h.wompiStatus = "connected";
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: true,
      payments: true,
    });
  });

  it("query de WhatsApp que lanza → fail-closed false, payments se evalúa igual", async () => {
    h.whatsappThrows = true;
    h.wompiStatus = "connected";
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: false,
      payments: true,
    });
  });

  it("getWompiConfig que lanza → payments false, whatsapp se evalúa igual", async () => {
    h.whatsappRow = { id: "wac-1" };
    h.wompiThrows = true;
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: true,
      payments: false,
    });
  });
});
