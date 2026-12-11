/**
 * POST /api/collections/reminders/cancel (T3B.5 FIX 2).
 *
 * Puente server-side para la transición manual won/lost: deal-form.tsx
 * escribe deals.status directo con el cliente RLS del browser, pero
 * `automation_pending_executions` es service-role only (006). La ruta
 * cancela los recordatorios programados del deal con el admin client
 * del engine. Auth: agent+ (cancelar envíos es write action, espejo de
 * /api/automations/engine).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

const h = vi.hoisted(() => ({
  ctx: null as null | { accountId: string; userId: string; role: string },
  db: null as unknown,
}));

// Referencia viva a las tablas del fake (createFakeDb las muta in-place).
let tables: FakeTables = {};

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    requireRole: vi.fn(async () => {
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

import { POST } from "./route";

const ACCOUNT = "acct-1";

function seedTables(): FakeTables {
  return {
    automations: [
      {
        id: "auto-1",
        account_id: ACCOUNT,
        is_active: true,
        trigger_type: "time_based",
        trigger_config: { deal_id: "deal-1" },
      },
    ] as never[],
    automation_pending_executions: [
      {
        id: "p-1",
        automation_id: "auto-1",
        account_id: ACCOUNT,
        status: "pending",
        run_at: "2026-12-14T14:00:00.000Z",
      },
    ] as never[],
  };
}

function post(body: unknown): Promise<{ body: Record<string, unknown>; status: number }> {
  return POST(new Request("http://test/api/collections/reminders/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })) as never;
}

beforeEach(() => {
  h.ctx = { accountId: ACCOUNT, userId: "user-1", role: "agent" };
  tables = seedTables();
  h.db = createFakeDb(tables);
});

describe("POST /api/collections/reminders/cancel", () => {
  it("cancela los pendings del deal (reason default deal_won)", async () => {
    const res = await post({ dealId: "deal-1" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, canceledAutomations: 1, canceledPendings: 1 });
    const pending = (tables.automation_pending_executions ?? [])[0] as Record<string, unknown>;
    expect(pending.status).toBe("expired");
    const auto = (tables.automations ?? [])[0] as Record<string, unknown>;
    expect(auto.is_active).toBe(false);
    expect((auto.trigger_config as Record<string, unknown>).canceled).toBe("deal_won");
  });

  it("reason deal_lost viaja a trigger_config.canceled", async () => {
    const res = await post({ dealId: "deal-1", reason: "deal_lost" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ canceledAutomations: 1 });
    const auto = (tables.automations ?? [])[0] as Record<string, unknown>;
    expect((auto.trigger_config as Record<string, unknown>).canceled).toBe("deal_lost");
  });

  it("reason deal_deleted (I2c FIX 4: delete del deal) viaja a trigger_config.canceled", async () => {
    const res = await post({ dealId: "deal-1", reason: "deal_deleted" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ canceledAutomations: 1, canceledPendings: 1 });
    const auto = (tables.automations ?? [])[0] as Record<string, unknown>;
    expect((auto.trigger_config as Record<string, unknown>).canceled).toBe("deal_deleted");
    const pending = (tables.automation_pending_executions ?? [])[0] as Record<string, unknown>;
    expect(pending.status).toBe("expired");
  });

  it("sin dealId → 400", async () => {
    const res = await post({});
    expect(res.status).toBe(400);
  });

  it("body inválido (no JSON) → 400", async () => {
    const res = await post("no-json");
    expect(res.status).toBe(400);
  });

  it("sin sesión (requireRole lanza Unauthorized) → 401", async () => {
    h.ctx = null;
    const res = await post({ dealId: "deal-1" });
    expect(res.status).toBe(401);
  });
});
