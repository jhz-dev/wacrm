/**
 * Gate server-side por módulo: `requireModule(module)` resuelve el
 * contexto de la cuenta y lanza `ForbiddenError` (mensaje traducido,
 * catálogo activo) cuando el módulo no está contratado.
 *
 * Aislamiento: `getCurrentAccount` y `hasModule` se mockean; las
 * clases de error reales se conservan (importOriginal) para que el
 * `instanceof` de `toErrorResponse` siga siendo el de producción.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ctx: {
    supabase: {},
    userId: "user-1",
    accountId: "acc-1",
    role: "admin" as const,
    account: { id: "acc-1", name: "Test" },
  },
  allowed: true,
  hasModuleCalls: [] as [string, string][],
}));

vi.mock("@/lib/auth/account", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCurrentAccount: vi.fn(async () => h.ctx),
}));

vi.mock("./subscription", () => ({
  hasModule: vi.fn(async (accountId: string, module: string) => {
    h.hasModuleCalls.push([accountId, module]);
    return h.allowed;
  }),
}));

import { ForbiddenError } from "@/lib/auth/account";
import { requireModule } from "./require-module";

beforeEach(() => {
  h.allowed = true;
  h.hasModuleCalls = [];
});

describe("requireModule", () => {
  it("devuelve el contexto de la cuenta cuando el módulo está contratado", async () => {
    const ctx = await requireModule("collections");
    expect(ctx).toBe(h.ctx);
    expect(h.hasModuleCalls).toEqual([["acc-1", "collections"]]);
  });

  it("lanza ForbiddenError (403) cuando el módulo no está contratado", async () => {
    h.allowed = false;
    const err = await requireModule("dian").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect((err as ForbiddenError).status).toBe(403);
  });

  it("el mensaje nombra el módulo (catálogo activo = en en tests)", async () => {
    h.allowed = false;
    const err = (await requireModule("crm_ai").catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("Conversational AI");
  });

  it("fail-closed: si hasModule niega por error de DB, el gate niega", async () => {
    // hasModule ya devuelve false ante errores (subscription.test.ts);
    // acá fijamos que requireModule traduce ese false en 403, no en 500.
    h.allowed = false;
    await expect(requireModule("collections")).rejects.toBeInstanceOf(ForbiddenError);
  });
});
