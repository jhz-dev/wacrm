import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import {
  cancelCollectionReminders,
  rescheduleCollectionRemindersForDeal,
  scheduleCollectionReminders,
} from "./reminders";

const ACCOUNT = "acct-1";
const NOW = new Date("2026-12-01T12:00:00.000Z");

function dealRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "deal-1",
    account_id: ACCOUNT,
    user_id: "user-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    title: "Asesoria",
    status: "open",
    expected_close_date: "2026-12-20",
    ...overrides,
  };
}

function linkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "link-1",
    account_id: ACCOUNT,
    deal_id: "deal-1",
    gateway_link_id: "gl-1",
    status: "open",
    expires_at: "2027-01-10T00:00:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setup(extra: Partial<FakeTables> = {}) {
  const tables: FakeTables = {
    deals: [dealRow()] as never[],
    payment_links: [linkRow()] as never[],
    automations: [],
    automation_steps: [],
    automation_pending_executions: [],
    ...extra,
  };
  const db = createFakeDb(tables) as unknown as SupabaseClient;
  return { db, tables };
}

describe("rescheduleCollectionRemindersForDeal", () => {
  it("cancela la secuencia vieja y reprograma con la nueva fecha reutilizando automations", async () => {
    const { db, tables } = setup();
    const first = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-12-15",
      now: NOW,
    });
    expect(first.scheduled).toHaveLength(3);
    expect((tables.automations ?? []).length).toBe(3);

    // Cambia la fecha del deal al domingo 20-dic-2026.
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.failed).toBeUndefined();
    expect(res.rescheduled).toBe(true);
    expect(res.canceledAutomations).toBe(3);
    expect(res.canceledPendings).toBe(3);
    expect(res.scheduled.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-18T14:00:00.000Z"], // vie 18-dic 09:00
      ["post_due_1", "2026-12-21T14:00:00.000Z"], // lun 21-dic 09:00
      ["post_due_3", "2026-12-23T14:00:00.000Z"], // mié 23-dic 09:00
    ]);
    // Reutilizó las 3 automations (el unique de 069 no permite nuevas).
    expect((tables.automations ?? []).length).toBe(3);
    for (const a of tables.automations ?? []) {
      expect(a.is_active).toBe(true);
      const cfg = a.trigger_config as Record<string, unknown>;
      expect(cfg.canceled).toBeUndefined();
      expect(cfg.deal_id).toBe("deal-1");
    }
    const pending = tables.automation_pending_executions ?? [];
    expect(pending.filter((p) => p.status === "expired")).toHaveLength(3);
    const active = pending.filter((p) => p.status === "pending");
    expect(active).toHaveLength(3);
    expect(active.map((p) => p.run_at)).toEqual([
      "2026-12-18T14:00:00.000Z",
      "2026-12-21T14:00:00.000Z",
      "2026-12-23T14:00:00.000Z",
    ]);
    // Pasos reemplazados con el nuevo copy/fecha.
    const steps = tables.automation_steps ?? [];
    expect(steps).toHaveLength(3);
    expect(
      steps.some((s) =>
        String((s.step_config as Record<string, unknown>).text).includes(
          "Dec 20, 2026",
        ),
      ),
    ).toBe(true);
  });

  it("deal won → cancela lo viejo, no reprograma (deal_won)", async () => {
    const { db, tables } = setup({ deals: [dealRow({ status: "won" })] as never[] });
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.rescheduled).toBe(false);
    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([{ reason: "deal_won" }]);
    expect(tables.automation_pending_executions ?? []).toHaveLength(0);
  });

  it("deal lost → no reprograma (deal_lost)", async () => {
    const { db } = setup({ deals: [dealRow({ status: "lost" })] as never[] });
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.skipped).toEqual([{ reason: "deal_lost" }]);
    expect(res.rescheduled).toBe(false);
  });

  it("sin fecha de vencimiento → cancela y no reprograma (no_due_date)", async () => {
    const { db } = setup({
      deals: [dealRow({ expected_close_date: null })] as never[],
    });
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.skipped).toEqual([{ reason: "no_due_date" }]);
    expect(res.rescheduled).toBe(false);
  });

  it("sin link abierto (o cancelado/vencido) → cancela y no reprograma", async () => {
    const noLink = setup({ payment_links: [] as never[] });
    const r1 = await rescheduleCollectionRemindersForDeal({
      db: noLink.db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(r1.skipped).toEqual([{ reason: "no_open_link" }]);

    const cancelled = setup({
      payment_links: [linkRow({ status: "cancelled" })] as never[],
    });
    const r2 = await rescheduleCollectionRemindersForDeal({
      db: cancelled.db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(r2.skipped).toEqual([{ reason: "no_open_link" }]);

    const expiredSetup = setup({
      payment_links: [
        linkRow({ expires_at: "2026-11-30T00:00:00.000Z" }),
      ] as never[],
    });
    const r3 = await rescheduleCollectionRemindersForDeal({
      db: expiredSetup.db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(r3.skipped).toEqual([{ reason: "no_open_link" }]);
    expect(expiredSetup.tables.payment_links![0]!.status).toBe("expired");
  });

  it("deal inexistente/otra cuenta → deal_not_found, nunca lanza", async () => {
    const { db } = setup({ deals: [dealRow({ account_id: "otra" })] as never[] });
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.skipped).toEqual([{ reason: "deal_not_found" }]);
    expect(res.failed).toBeUndefined();
  });

  it("driver roto → failed:true sin lanzar", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = {
      from: () => {
        throw new Error("boom");
      },
    } as unknown as SupabaseClient;
    const res = await rescheduleCollectionRemindersForDeal({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      now: NOW,
    });
    expect(res.failed).toBe(true);
    expect(res.rescheduled).toBe(false);
    errSpy.mockRestore();
  });

  it("cancelCollectionReminders acepta reason link_cancelled/deal_rescheduled", async () => {
    const { db, tables } = setup();
    await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-12-15",
      now: NOW,
    });
    const res = await cancelCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      reason: "link_cancelled",
      now: NOW,
    });
    expect(res).toEqual({ canceledAutomations: 3, canceledPendings: 3 });
    expect(
      (tables.automations ?? []).every(
        (a) =>
          ((a.trigger_config as Record<string, unknown>).canceled as string) ===
          "link_cancelled",
      ),
    ).toBe(true);
  });
});
