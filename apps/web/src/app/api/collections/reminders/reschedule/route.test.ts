/**
 * POST /api/collections/reminders/reschedule
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

const h = vi.hoisted(() => ({
  ctx: null as null | { accountId: string; userId: string; role: string },
  db: null as unknown,
}));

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
const NOW = new Date("2026-12-01T12:00:00.000Z");

function seed(): FakeTables {
  return {
    deals: [
      {
        id: "deal-1",
        account_id: ACCOUNT,
        user_id: "user-1",
        contact_id: "contact-1",
        conversation_id: "conv-1",
        title: "Asesoria",
        status: "open",
        expected_close_date: "2026-12-20",
      },
    ] as never[],
    payment_links: [
      {
        id: "link-1",
        account_id: ACCOUNT,
        deal_id: "deal-1",
        gateway_link_id: "gl-1",
        status: "open",
        expires_at: "2027-01-10T00:00:00.000Z",
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ] as never[],
    automations: [
      {
        id: "auto-1",
        account_id: ACCOUNT,
        is_active: true,
        trigger_type: "time_based",
        trigger_config: {
          source: "collections_reminder",
          deal_id: "deal-1",
          reminder: "pre_due",
          schedule: "2026-12-14T14:00:00.000Z",
          timezone: "America/Bogota",
        },
      },
    ] as never[],
    automation_steps: [
      {
        id: "s-1",
        automation_id: "auto-1",
        step_type: "send_message",
        step_config: { text: "old" },
        position: 0,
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
  return POST(
    new Request("http://test/api/collections/reminders/reschedule", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  ) as never;
}

beforeEach(() => {
  h.ctx = { accountId: ACCOUNT, userId: "user-1", role: "agent" };
  tables = seed();
  h.db = createFakeDb(tables);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

describe("POST /api/collections/reminders/reschedule", () => {
  it("reprograma la secuencia del deal con la nueva fecha", async () => {
    const res = await post({ dealId: "deal-1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      rescheduled: true,
      canceledAutomations: 1,
      canceledPendings: 1,
    });
    const scheduled = res.body.scheduled as Array<Record<string, unknown>>;
    expect(scheduled.length).toBeGreaterThanOrEqual(1);
    // pre_due para 20-dic cae vie 18-dic 09:00 Bogotá.
    expect(scheduled[0]).toMatchObject({
      kind: "pre_due",
      runAt: "2026-12-18T14:00:00.000Z",
    });
    vi.useRealTimers();
  });

  it("sin dealId → 400", async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    vi.useRealTimers();
  });

  it("body inválido → 400", async () => {
    const res = await post("no-json");
    expect(res.status).toBe(400);
    vi.useRealTimers();
  });

  it("sin sesión → 401", async () => {
    h.ctx = null;
    const res = await post({ dealId: "deal-1" });
    expect(res.status).toBe(401);
    vi.useRealTimers();
  });

  it("deal de otra cuenta → no programa y responde ok con skipped", async () => {
    h.ctx = { accountId: "acc-2", userId: "user-2", role: "agent" };
    const res = await post({ dealId: "deal-1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, rescheduled: false });
    vi.useRealTimers();
  });
});
