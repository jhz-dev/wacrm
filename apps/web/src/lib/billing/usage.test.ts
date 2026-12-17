/**
 * Metering de uso: `incrementUsage` es best-effort — NUNCA lanza
 * (patrón `logAiUsage` de src/lib/ai/usage.ts). Una falla de conteo
 * no puede romper la respuesta al cliente ni el 200 a Meta.
 *
 * El fake db replica la superficie encadenable que usan estas
 * funciones (molde: fake-db.test-helper.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { currentPeriodKey, getMonthlyUsage, incrementUsage } from "./usage";

function makeFakeDb(opts: {
  rpcError?: { message: string } | null;
  rpcThrows?: boolean;
  rows?: Record<string, unknown>[];
  selectError?: { message: string } | null;
}) {
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (opts.rpcThrows) throw new Error("rpc exploded");
      return { data: null, error: opts.rpcError ?? null };
    },
    from: (_table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        then: (
          resolve: (r: {
            data: Record<string, unknown>[] | null;
            error: { message: string } | null;
          }) => unknown,
        ) =>
          Promise.resolve().then(() =>
            resolve({
              data: opts.selectError ? null : (opts.rows ?? []),
              error: opts.selectError ?? null,
            }),
          ),
      };
      return chain;
    },
  };
  return { db, rpcCalls };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("incrementUsage", () => {
  it("llama a increment_usage con la cuenta, la métrica y el monto", async () => {
    const { db, rpcCalls } = makeFakeDb({});
    await incrementUsage(db as never, "acc-1", "ai_messages");
    expect(rpcCalls).toEqual([
      {
        name: "increment_usage",
        args: {
          target_account_id: "acc-1",
          target_metric: "ai_messages",
          amount: 1,
        },
      },
    ]);
  });

  it("acepta un monto explícito", async () => {
    const { db, rpcCalls } = makeFakeDb({});
    await incrementUsage(db as never, "acc-1", "conversations", 3);
    expect(rpcCalls[0].args.amount).toBe(3);
  });

  it("traga el error de la RPC (best-effort)", async () => {
    const { db } = makeFakeDb({ rpcError: { message: "quota table locked" } });
    await expect(
      incrementUsage(db as never, "acc-1", "ai_messages"),
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("traga una excepción de la RPC — nunca rechaza", async () => {
    const { db } = makeFakeDb({ rpcThrows: true });
    await expect(
      incrementUsage(db as never, "acc-1", "ai_messages"),
    ).resolves.toBeUndefined();
  });
});

describe("currentPeriodKey", () => {
  it("devuelve el primer día del mes UTC en curso", () => {
    expect(currentPeriodKey(new Date("2026-12-10T23:30:00Z"))).toBe(
      "2026-12-01",
    );
    expect(currentPeriodKey(new Date("2027-01-01T00:00:00Z"))).toBe(
      "2027-01-01",
    );
  });
});

describe("getMonthlyUsage", () => {
  it("devuelve los contadores del período pedidos", async () => {
    const { db } = makeFakeDb({
      rows: [
        { metric: "ai_messages", used: 42 },
        { metric: "conversations", used: 7 },
      ],
    });
    const rows = await getMonthlyUsage(db as never, "acc-1");
    expect(rows).toEqual([
      { metric: "ai_messages", used: 42 },
      { metric: "conversations", used: 7 },
    ]);
  });

  it("error de select → lista vacía, sin lanzar", async () => {
    const { db } = makeFakeDb({ selectError: { message: "down" } });
    await expect(getMonthlyUsage(db as never, "acc-1")).resolves.toEqual([]);
  });
});

describe("tipado de métricas", () => {
  it("las cinco métricas del enum son aceptadas sin lanzar", async () => {
    const { db } = makeFakeDb({});
    for (const metric of [
      "conversations",
      "ai_messages",
      "payment_links",
      "invoices_dian",
      "appointments",
    ] as const) {
      await incrementUsage(db as never, "acc-1", metric);
    }
  });
});
