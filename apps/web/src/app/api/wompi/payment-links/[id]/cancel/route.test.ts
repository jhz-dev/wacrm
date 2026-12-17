/**
 * POST /api/wompi/payment-links/[id]/cancel — lifecycle local (105).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";
import { __resetRateLimitForTests } from "@/lib/rate-limit";
import enMessages from "@app-messages";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  moduleAllowed: true,
  adminDb: null as unknown,
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (
      body: unknown,
      init?: { status?: number; headers?: Record<string, string> },
    ) => ({
      body,
      status: init?.status ?? 200,
      headers: init?.headers ?? {},
    }),
  },
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => {
      if (h.ctx === null) throw new actual.UnauthorizedError();
      return h.ctx;
    }),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({}),
}));

vi.mock("@/lib/billing/subscription", () => ({
  hasModule: vi.fn(async () => h.moduleAllowed),
}));

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => h.adminDb,
}));

import { POST } from "./route";

const ACCOUNT = "acc-1";
const LINK_ID = "11111111-1111-4111-8111-111111111111";

let tables: FakeTables;

function setupTables(linkOverrides: Record<string, unknown> = {}) {
  tables = {
    payment_links: [
      {
        id: LINK_ID,
        account_id: ACCOUNT,
        deal_id: "deal-1",
        gateway_link_id: "gl-1",
        name: "Abono",
        amount_cents: 50000,
        status: "open",
        expires_at: "2027-01-10T00:00:00.000Z",
        cancelled_at: null,
        created_at: "2026-12-01T00:00:00.000Z",
        ...linkOverrides,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        account_id: "acc-2",
        deal_id: null,
        gateway_link_id: "gl-other",
        name: "Ajeno",
        amount_cents: 90000,
        status: "open",
        expires_at: "2027-01-10T00:00:00.000Z",
        cancelled_at: null,
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ],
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
        },
      },
    ],
    automation_pending_executions: [
      {
        id: "p-1",
        automation_id: "auto-1",
        account_id: ACCOUNT,
        status: "pending",
        run_at: "2026-12-14T14:00:00.000Z",
      },
    ],
  };
  return createFakeDb(tables);
}

function setCtx(role = "admin") {
  h.ctx = {
    supabase: createFakeDb(tables),
    userId: "user-1",
    accountId: ACCOUNT,
    role,
    account: { id: ACCOUNT, name: "Test" },
  };
  h.adminDb = h.ctx && (h.ctx as { supabase: unknown }).supabase;
}

async function cancel(id = LINK_ID) {
  return (await POST(new Request(`http://t/api/wompi/payment-links/${id}/cancel`, { method: "POST" }), {
    params: Promise.resolve({ id }),
  })) as unknown as { status: number; body: Record<string, unknown> };
}

beforeEach(() => {
  __resetRateLimitForTests();
  h.moduleAllowed = true;
  h.ctx = null;
  setupTables();
  setCtx("admin");
});

describe("POST /api/wompi/payment-links/[id]/cancel", () => {
  it("cancela un link open: status cancelled + cancelled_at + cancela recordatorios del deal", async () => {
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      id: LINK_ID,
      status: "cancelled",
      remindersCanceled: 1,
    });
    const link = tables.payment_links!.find((l) => l.id === LINK_ID)!;
    expect(link.status).toBe("cancelled");
    expect(link.cancelled_at).toBeTruthy();
    const pending = tables.automation_pending_executions![0]!;
    expect(pending.status).toBe("expired");
    const auto = tables.automations![0]!;
    expect(auto.is_active).toBe(false);
    expect((auto.trigger_config as Record<string, unknown>).canceled).toBe("link_cancelled");
    // El link de otra cuenta quedó intacto.
    const other = tables.payment_links!.find((l) => l.account_id === "acc-2")!;
    expect(other.status).toBe("open");
  });

  it("sin deal_id no toca recordatorios", async () => {
    setupTables({ deal_id: null });
    setCtx("admin");
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(res.body.remindersCanceled).toBe(0);
    expect(tables.automation_pending_executions![0]!.status).toBe("pending");
  });

  it("link ya paid/cancelled/expired → 409 linkNotOpen sin mutar", async () => {
    for (const status of ["paid", "cancelled", "expired"]) {
      setupTables({ status });
      setCtx("admin");
      const res = await cancel();
      expect(res.status).toBe(409);
      expect(res.body.error).toBe(enMessages.Collections.api.linkNotOpen);
      expect(tables.payment_links!.find((l) => l.id === LINK_ID)!.status).toBe(status);
    }
  });

  it("link open con expires_at vencido → 409 linkNotOpen", async () => {
    setupTables({ expires_at: "2020-01-01T00:00:00.000Z" });
    setCtx("admin");
    const res = await cancel();
    expect(res.status).toBe(409);
    expect(tables.payment_links!.find((l) => l.id === LINK_ID)!.status).toBe("open");
  });

  it("id de otra cuenta o inexistente → 404 linkNotFound", async () => {
    const foreign = await cancel("22222222-2222-4222-8222-222222222222");
    expect(foreign.status).toBe(404);
    expect(foreign.body.error).toBe(enMessages.Collections.api.linkNotFound);
    const ghost = await cancel("33333333-3333-4333-8333-333333333333");
    expect(ghost.status).toBe(404);
    expect(tables.payment_links!.find((l) => l.id === LINK_ID)!.status).toBe("open");
  });

  it("id no UUID → 404 sin query", async () => {
    const res = await cancel("no-es-uuid");
    expect(res.status).toBe(404);
  });

  it("rol agent/viewer → 403; sin sesión → 401; sin módulo → 403", async () => {
    setCtx("agent");
    expect((await cancel()).status).toBe(403);
    setCtx("viewer");
    expect((await cancel()).status).toBe(403);
    h.moduleAllowed = false;
    setCtx("admin");
    expect((await cancel()).status).toBe(403);
    h.moduleAllowed = true;
    h.ctx = null;
    expect((await cancel()).status).toBe(401);
    expect(tables.payment_links!.find((l) => l.id === LINK_ID)!.status).toBe("open");
  });
});
