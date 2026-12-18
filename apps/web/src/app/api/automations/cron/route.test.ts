/**
 * Guard de ventana legal en el drain del cron (I2c FIX 3, Ley 2300).
 *
 * El run_at se ajusta a la ventana al PROGRAMAR, pero el cron drena lo
 * vencido cuando puede: downtime/backlog (el cron cae un viernes y
 * vuelve el domingo) haría que un recordatorio de cobranza se enviara
 * un domingo a las 21:00. El drain ahora detecta las filas de
 * collections (marker trigger_config.source='collections_reminder') y,
 * si AHORA está fuera de la ventana legal, las reprograma al próximo
 * slot legal en vez de drenarlas. Las demás automations siguen igual.
 *
 * Mutación: quitar el guard del route pone el primer test en ROJO
 * (la fila se drena el domingo en vez de diferirse al lunes 07:00).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: null as unknown,
  claim: vi.fn(async () => true),
  resume: vi.fn(async () => undefined),
  expire: vi.fn(async () => 0),
  requeue: vi.fn(async () => 0),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.db,
}));

vi.mock("@/lib/automations/engine", () => ({
  claimPendingExecution: h.claim,
  resumePendingExecution: h.resume,
  expireAwaitingReplies: h.expire,
  requeueStalledExecutions: h.requeue,
}));

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import { GET } from "./route";

const SECRET = "test-cron-secret";

type Res = { status: number; body: Record<string, unknown> };

function get(): Promise<Res> {
  return GET(
    new Request("http://t/api/automations/cron", {
      headers: { "x-cron-secret": SECRET },
    }),
  ) as unknown as Promise<Res>;
}

function pendingRow(id: string, automationId: string, runAt: string) {
  return {
    id,
    automation_id: automationId,
    account_id: "acct-1",
    user_id: "user-1",
    contact_id: "contact-1",
    log_id: null,
    parent_step_id: null,
    branch: null,
    parked_step_id: null,
    next_step_position: 0,
    context: {},
    status: "pending",
    run_at: runAt,
  };
}

const COLLECTIONS_AUTO = {
  id: "auto-c",
  account_id: "acct-1",
  trigger_type: "time_based",
  is_active: true,
  trigger_config: {
    source: "collections_reminder",
    deal_id: "deal-1",
    reminder: "pre_due",
  },
};

const PLAIN_AUTO = {
  id: "auto-p",
  account_id: "acct-1",
  trigger_type: "new_message_received",
  is_active: true,
  trigger_config: {},
};

beforeEach(() => {
  delete process.env.AUTOMATIONS_CRON_SECRET;
  process.env.AUTOMATION_CRON_SECRET = SECRET;
  vi.useFakeTimers();
  h.claim.mockClear();
  h.resume.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("drain del cron × ventana legal de cobranza", () => {
  it("pending de cobranza vencido un DOMINGO → se difiere a lun 07:00 Bogotá y NO se envía", async () => {
    // Domingo 13-dic-2026 17:00Z = 12:00 Bogotá.
    vi.setSystemTime(new Date("2026-12-13T17:00:00.000Z"));
    const tables: FakeTables = {
      automations: [COLLECTIONS_AUTO] as never[],
      automation_pending_executions: [
        pendingRow("p-1", "auto-c", "2026-12-12T14:00:00.000Z"), // vencido el sábado
      ] as never[],
    };
    h.db = createFakeDb(tables);

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ processed: 0, deferred: 1 });
    // No se drenó: ni claim ni resume.
    expect(h.claim).not.toHaveBeenCalled();
    expect(h.resume).not.toHaveBeenCalled();
    // Reprogramado al próximo slot legal: lunes 14-dic 07:00 Bogotá = 12:00Z.
    const row = (tables.automation_pending_executions ?? [])[0] as Record<string, unknown>;
    expect(row.status).toBe("pending");
    expect(row.run_at).toBe("2026-12-14T12:00:00.000Z");
  });

  it("pending de cobranza vencido un MIÉRCOLES 10:00 Bogotá (dentro de ventana) → se drena normal", async () => {
    // Miércoles 9-dic-2026 15:00Z = 10:00 Bogotá.
    vi.setSystemTime(new Date("2026-12-09T15:00:00.000Z"));
    const tables: FakeTables = {
      automations: [COLLECTIONS_AUTO] as never[],
      automation_pending_executions: [
        pendingRow("p-1", "auto-c", "2026-12-09T14:00:00.000Z"),
      ] as never[],
    };
    h.db = createFakeDb(tables);

    const res = await get();

    expect(res.body).toMatchObject({ processed: 1, deferred: 0 });
    expect(h.claim).toHaveBeenCalledWith("p-1");
    expect(h.resume).toHaveBeenCalledTimes(1);
    const row = (tables.automation_pending_executions ?? [])[0] as Record<string, unknown>;
    expect(row.run_at).toBe("2026-12-09T14:00:00.000Z"); // intacto
  });

  it("pending NO-collections vencido un domingo → se drena igual (el guard es solo para cobranza)", async () => {
    vi.setSystemTime(new Date("2026-12-13T17:00:00.000Z"));
    const tables: FakeTables = {
      automations: [PLAIN_AUTO] as never[],
      automation_pending_executions: [
        pendingRow("p-2", "auto-p", "2026-12-12T14:00:00.000Z"),
      ] as never[],
    };
    h.db = createFakeDb(tables);

    const res = await get();

    expect(res.body).toMatchObject({ processed: 1, deferred: 0 });
    expect(h.claim).toHaveBeenCalledWith("p-2");
  });

  it("lote mixto un domingo: cobranza diferida, el resto drenado", async () => {
    vi.setSystemTime(new Date("2026-12-13T17:00:00.000Z"));
    const tables: FakeTables = {
      automations: [COLLECTIONS_AUTO, PLAIN_AUTO] as never[],
      automation_pending_executions: [
        pendingRow("p-1", "auto-c", "2026-12-12T14:00:00.000Z"),
        pendingRow("p-2", "auto-p", "2026-12-12T15:00:00.000Z"),
      ] as never[],
    };
    h.db = createFakeDb(tables);

    const res = await get();

    expect(res.body).toMatchObject({ processed: 1, deferred: 1 });
    expect(h.claim).toHaveBeenCalledWith("p-2");
    expect(h.claim).not.toHaveBeenCalledWith("p-1");
  });

  it("sin secret → 503 (no-regresión de auth)", async () => {
    delete process.env.AUTOMATION_CRON_SECRET;
    vi.setSystemTime(new Date("2026-12-13T17:00:00.000Z"));
    h.db = createFakeDb({});

    const res = await get();
    expect(res.status).toBe(503);
  });

  it("prefiere AUTOMATIONS_CRON_SECRET sobre el fallback compartido", async () => {
    process.env.AUTOMATIONS_CRON_SECRET = "automations-only-secret";
    vi.setSystemTime(new Date("2026-12-13T17:00:00.000Z"));
    h.db = createFakeDb({});

    // `get()` from this file sends SECRET (the fallback); with a dedicated
    // secret configured, the fallback must no longer authenticate.
    const res = await get();
    expect(res.status).toBe(401);
  });
});
