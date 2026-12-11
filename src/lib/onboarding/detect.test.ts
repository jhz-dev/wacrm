/**
 * detectOnboardingSteps — detección en vivo de los pasos 1 y 2 del
 * wizard (T5.2). Vive en src/lib (no en la ruta) porque toca
 * byoa-config, módulo server-only con frontera estática
 * (byoa-boundary.test.ts): las rutas/UI consumen la detección ya
 * resuelta y jamás ven getWompiSecrets.
 *
 * K2c FIX 3: el fake de whatsapp_config es FIEL — registra y EVALÚA
 * los args de cada .eq() contra filas reales (account_id + status),
 * en vez de devolver un flag incondicional. Así el test mata las
 * mutaciones: filtrar por status='disconnected', olvidar el
 * .eq('account_id') (fuga cross-tenant) o pasarle otra cuenta a
 * getWompiConfig.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  /** Filas reales de whatsapp_config que evalúa el fake. */
  whatsappRows: [] as { id: string; account_id: string; status: string }[],
  whatsappThrows: false as boolean,
  /** Filtros .eq() registrados por la query (para asserts de contrato). */
  whatsappFilters: [] as [string, unknown][],
  wompiStatus: "disconnected" as "disconnected" | "connected",
  wompiThrows: false as boolean,
  wompiCalls: [] as string[],
}));

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiConfig: vi.fn(async (accountId: string) => {
    h.wompiCalls.push(accountId);
    if (h.wompiThrows) throw new Error("byoa db down");
    return { status: h.wompiStatus };
  }),
}));

import { detectOnboardingSteps } from "./detect";

/** Fake fiel: encadena .select().eq().eq().maybeSingle() evaluando los
 *  filtros contra h.whatsappRows (mismo contrato que PostgREST). */
function makeFakeSupabase() {
  return {
    from: (table: string) => {
      const filters: [string, unknown][] = [];
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (c: string, v: unknown) => {
          filters.push([c, v]);
          return chain;
        },
        maybeSingle: async () => {
          if (table !== "whatsapp_config") {
            throw new Error(`tabla inesperada: ${table}`);
          }
          h.whatsappFilters = filters.map((f) => [...f] as [string, unknown]);
          if (h.whatsappThrows) throw new Error("rls down");
          const matched = h.whatsappRows.filter((row) =>
            filters.every(
              ([c, v]) =>
                row[c as keyof typeof row] === (v as string),
            ),
          );
          return { data: matched[0] ?? null, error: null };
        },
      };
      return chain;
    },
  };
}

const db = () => makeFakeSupabase() as never;

function reset() {
  h.whatsappRows = [];
  h.whatsappThrows = false;
  h.whatsappFilters = [];
  h.wompiStatus = "disconnected";
  h.wompiThrows = false;
  h.wompiCalls = [];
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
    h.whatsappRows = [{ id: "wac-1", account_id: "acc-1", status: "connected" }];
    h.wompiStatus = "connected";
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: true,
      payments: true,
    });
  });

  it("consulta whatsapp_config con el contrato account_id + status='connected'", async () => {
    await detectOnboardingSteps(db(), "acc-1");
    expect(h.whatsappFilters).toContainEqual(["account_id", "acc-1"]);
    expect(h.whatsappFilters).toContainEqual(["status", "connected"]);
  });

  it("le pasa a getWompiConfig el accountId recibido (nunca otro)", async () => {
    await detectOnboardingSteps(db(), "acc-42");
    expect(h.wompiCalls).toEqual(["acc-42"]);
  });

  it("fila connected de OTRA cuenta → whatsapp false (sin fuga cross-tenant)", async () => {
    h.whatsappRows = [{ id: "wac-2", account_id: "acc-otro", status: "connected" }];
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: false,
      payments: false,
    });
  });

  it("fila de la cuenta con status distinto de connected → false", async () => {
    h.whatsappRows = [{ id: "wac-1", account_id: "acc-1", status: "pending" }];
    const detected = await detectOnboardingSteps(db(), "acc-1");
    expect(detected.whatsapp).toBe(false);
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
    h.whatsappRows = [{ id: "wac-1", account_id: "acc-1", status: "connected" }];
    h.wompiThrows = true;
    expect(await detectOnboardingSteps(db(), "acc-1")).toEqual({
      whatsapp: true,
      payments: false,
    });
  });
});
