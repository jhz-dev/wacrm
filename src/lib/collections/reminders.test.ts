/**
 * scheduleCollectionReminders — scheduling de recordatorios de cobranza
 * sobre el mecanismo EXISTENTE del engine de automations:
 * `automation_pending_executions.run_at` + el cron
 * (/api/automations/cron) que drena filas pendientes y reanuda vía
 * resumePendingExecution.
 *
 * Invariantes que fijan estos tests:
 *  - TODA fecha programada cae dentro de la ventana legal (Ley 2300).
 *    El caso pre-vencimiento con vencimiento domingo es el guard de
 *    mutación: si el scheduler ignorara la ventana (mutación: usar
 *    due-2d crudo), el slot caería en domingo y estos tests se ponen
 *    ROJOS.
 *  - deal ya won → no se programa nada (stop si deal won).
 *  - Idempotencia por deal (no duplicar al re-llamar).
 *  - Best-effort: fallos de DB se registran en `skipped`, nunca lanzan.
 *
 * Copy asertado contra messages/en.json (la suite pinnea locale 'en'
 * vía vitest.config.ts + alias @app-messages).
 */
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  createFakeDb,
  type FakeTables,
} from "@/lib/flows/fake-db.test-helper";
import { paymentLinkUrl } from "@/lib/wompi/client";

import {
  REMINDER_OFFSETS,
  REMINDER_PREFERRED_HOUR,
  cancelCollectionReminders,
  computeReminderSlots,
  normalizeDueDate,
  scheduleCollectionReminders,
} from "./reminders";
import { isWithinLegalWindow } from "./schedule";

const ACCOUNT = "acct-1";
const NOW = new Date("2026-12-01T12:00:00.000Z"); // lun 07:00 Bogotá

// Vencimiento martes 15-dic-2026 09:00 Bogotá (= 14:00Z).
const DUE = new Date("2026-12-15T14:00:00.000Z");

function dealRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "deal-1",
    account_id: ACCOUNT,
    user_id: "user-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    title: "Asesoria diciembre",
    status: "open",
    ...overrides,
  };
}

function linkRow(overrides: Record<string, unknown> = {}) {
  return {
    account_id: ACCOUNT,
    deal_id: "deal-1",
    gateway_link_id: "gl-1",
    status: "open",
    created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function setup(deals: unknown[] = [dealRow()], extra: FakeTables = {}) {
  const tables: FakeTables = { deals: deals as never[], ...extra };
  const db = createFakeDb(tables) as unknown as SupabaseClient;
  return { db, tables };
}

type Row = Record<string, unknown>;
const rows = (tables: FakeTables, name: string): Row[] => tables[name] ?? [];

describe("computeReminderSlots (puro: día -2, +1, +3 → ventana legal)", () => {
  it("vence martes 09:00 Bogotá: pre cae DOMINGO -2d y se corre a lun 09:00; +1 mié; +3 vie", () => {
    const slots = computeReminderSlots(DUE, NOW);
    expect(slots.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      // dom 13-dic 09:00 NO es legal → lun 14-dic 09:00 Bogotá = 14:00Z.
      // Guard anti-mutación: due-2d crudo sería 2026-12-13T14:00Z (domingo).
      ["pre_due", "2026-12-14T14:00:00.000Z"],
      ["post_due_1", "2026-12-16T14:00:00.000Z"],
      ["post_due_3", "2026-12-18T14:00:00.000Z"],
    ]);
    for (const s of slots) expect(isWithinLegalWindow(s.runAt)).toBe(true);
  });

  it("vence sábado 12:00 Bogotá: +1 cae DOMINGO y se corre a lunes 09:00", () => {
    const dueSat = new Date("2026-12-12T17:00:00.000Z"); // sáb 12:00 Bogotá
    const slots = computeReminderSlots(dueSat, NOW);
    expect(slots.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-10T14:00:00.000Z"], // jue 10-dic 09:00
      ["post_due_1", "2026-12-14T14:00:00.000Z"], // dom 13 → lun 14-dic 09:00
      ["post_due_3", "2026-12-15T14:00:00.000Z"], // mar 15-dic 09:00
    ]);
    for (const s of slots) expect(isWithinLegalWindow(s.runAt)).toBe(true);
  });

  it("vence domingo: pre vie, +1 lun, +3 mié (todos legales)", () => {
    const dueSun = new Date("2026-12-13T14:00:00.000Z"); // dom 09:00 Bogotá
    const slots = computeReminderSlots(dueSun, NOW);
    expect(slots.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-11T14:00:00.000Z"], // vie 11-dic 09:00
      ["post_due_1", "2026-12-14T14:00:00.000Z"], // lun 14-dic 09:00
      ["post_due_3", "2026-12-16T14:00:00.000Z"], // mié 16-dic 09:00
    ]);
  });

  it("slots ya pasados se excluyen (un recordatorio atrasado no se dispara)", () => {
    const dueWed = new Date("2026-12-09T14:00:00.000Z"); // mié 09:00 Bogotá
    const now = new Date("2026-12-08T00:00:00.000Z");
    // pre = lun 7-dic (ya pasó); +1 = jue 10-dic; +3 = sáb 12-dic 09:00 (legal, 8-15).
    const slots = computeReminderSlots(dueWed, now);
    expect(slots.map((s) => s.kind)).toEqual(["post_due_1", "post_due_3"]);
    expect(slots[1]!.runAt.toISOString()).toBe("2026-12-12T14:00:00.000Z");
  });

  it("vencimiento viejo → sin slots", () => {
    expect(computeReminderSlots(new Date("2026-11-20T14:00:00.000Z"), NOW)).toEqual([]);
  });

  it("offsets y hora preferida son los del brief (día -2, +1, +3; 09:00 Bogotá)", () => {
    expect(REMINDER_OFFSETS).toEqual([
      { kind: "pre_due", days: -2 },
      { kind: "post_due_1", days: 1 },
      { kind: "post_due_3", days: 3 },
    ]);
    expect(REMINDER_PREFERRED_HOUR).toBe(9);
  });
});

describe("dueDate date-only 'YYYY-MM-DD' (DATE de deals.expected_close_date)", () => {
  it("'2026-12-15' = MARTES 15 en Bogotá: slots anclados al 15 (no al lunes 14 que produciría new Date(string) crudo)", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-12-15",
      now: NOW,
    });

    // Mutación `new Date("2026-12-15")` → medianoche UTC = lun 14 19:00
    // Bogotá → pre caería en sáb 12 y el copy mostraría "Dec 14, 2026":
    // ambos asserts se ponen ROJOS.
    expect(res.scheduled.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-14T14:00:00.000Z"], // -2d = dom 13 → lun 14 09:00 Bogotá
      ["post_due_1", "2026-12-16T14:00:00.000Z"], // mié 16 09:00
      ["post_due_3", "2026-12-18T14:00:00.000Z"], // vie 18 09:00
    ]);
    const steps = rows(tables, "automation_steps");
    expect((steps[0]!.step_config as Row).text).toContain("Dec 15, 2026");
  });

  it("normalizeDueDate: date-only → mediodía de pared en Bogotá; ISO con hora/Z intacto; inválido → null", () => {
    expect(normalizeDueDate("2026-12-15")!.toISOString()).toBe("2026-12-15T17:00:00.000Z");
    expect(normalizeDueDate("2026-12-15T14:00:00.000Z")!.toISOString()).toBe(
      "2026-12-15T14:00:00.000Z",
    );
    const d = new Date("2026-12-15T14:00:00.000Z");
    expect(normalizeDueDate(d)).toBe(d); // Date pasa tal cual (misma referencia)
    expect(normalizeDueDate("15/12/2026")).toBeNull();
    expect(normalizeDueDate(new Date("nope"))).toBeNull();
  });

  it("date-only domingo '2026-12-13': pre vie 11, +1 lun 14, +3 mié 16", () => {
    const slots = computeReminderSlots(normalizeDueDate("2026-12-13")!, NOW);
    expect(slots.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-11T14:00:00.000Z"],
      ["post_due_1", "2026-12-14T14:00:00.000Z"],
      ["post_due_3", "2026-12-16T14:00:00.000Z"],
    ]);
  });
});

describe("cancelCollectionReminders (FIX 2: won/lost post-programación deja de cobrar)", () => {
  /**
   * Status de cancelación: la CHECK de automation_pending_executions
   * (006/045) NO incluye 'canceled' — los valores son pending|running|
   * done|failed|awaiting_reply|expired|superseded. Usamos 'expired',
   * el status de cancelación EXISTENTE del engine (resumePendingExecution
   * marca 'expired' los pendings de una automation pausada), más la
   * razón en trigger_config y la desactivación de la automation como
   * segundo cinturón.
   */
  function seededTables(): FakeTables {
    return {
      automations: [
        {
          id: "auto-1",
          account_id: ACCOUNT,
          is_active: true,
          trigger_type: "time_based",
          trigger_config: { deal_id: "deal-1", schedule: "2026-12-14T14:00:00.000Z" },
        },
        {
          id: "auto-2",
          account_id: ACCOUNT,
          is_active: true,
          trigger_type: "time_based",
          trigger_config: { deal_id: "deal-1" },
        },
        {
          id: "auto-other",
          account_id: ACCOUNT,
          is_active: true,
          trigger_type: "time_based",
          trigger_config: { deal_id: "deal-2" },
        },
      ] as never[],
      automation_pending_executions: [
        { id: "p-1", automation_id: "auto-1", account_id: ACCOUNT, status: "pending", run_at: "2026-12-14T14:00:00.000Z" },
        { id: "p-2", automation_id: "auto-2", account_id: ACCOUNT, status: "pending", run_at: "2026-12-16T14:00:00.000Z" },
        { id: "p-done", automation_id: "auto-1", account_id: ACCOUNT, status: "done", run_at: "2026-12-10T14:00:00.000Z" },
        { id: "p-other", automation_id: "auto-other", account_id: ACCOUNT, status: "pending", run_at: "2026-12-15T14:00:00.000Z" },
      ] as never[],
    };
  }

  it("deal → won: pendings futuros a 'expired', automations desactivadas con razón, lo demás intacto", async () => {
    const tables = seededTables();
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    const res = await cancelCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      reason: "deal_won",
      now: NOW,
    });

    expect(res).toEqual({ canceledAutomations: 2, canceledPendings: 2 });

    const pendings = rows(tables, "automation_pending_executions");
    const byId = Object.fromEntries(pendings.map((p) => [p.id, p]));
    expect(byId["p-1"]!.status).toBe("expired");
    expect(byId["p-2"]!.status).toBe("expired");
    expect(byId["p-done"]!.status).toBe("done"); // histórico intacto
    expect(byId["p-other"]!.status).toBe("pending"); // otro deal intacto

    const autos = Object.fromEntries(rows(tables, "automations").map((a) => [a.id, a]));
    expect(autos["auto-1"]!.is_active).toBe(false);
    expect(autos["auto-2"]!.is_active).toBe(false);
    expect(autos["auto-other"]!.is_active).toBe(true);
    // Razón en trigger_config preservando las keys originales.
    const cfg = autos["auto-1"]!.trigger_config as Row;
    expect(cfg.deal_id).toBe("deal-1");
    expect(cfg.canceled).toBe("deal_won");
    expect(cfg.canceled_at).toBe(NOW.toISOString());
  });

  it("el drain del cron (status='pending' && run_at vencido) no ve las filas canceladas", async () => {
    const tables = seededTables();
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    await cancelCollectionReminders({ db, accountId: ACCOUNT, dealId: "deal-1", reason: "deal_won", now: NOW });

    // Réplica exacta del filtro del cron (/api/automations/cron):
    // .eq('status','pending').lte('run_at', now).
    const farFuture = "2027-01-01T00:00:00.000Z";
    const drainable = rows(tables, "automation_pending_executions").filter(
      (p) => p.status === "pending" && (p.run_at as string) <= farFuture,
    );
    expect(drainable.map((p) => p.id)).toEqual(["p-other"]);
  });

  it("deal sin automations de cobranza → ceros, no lanza", async () => {
    const tables = seededTables();
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    const res = await cancelCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-inexistente",
      reason: "deal_lost",
      now: NOW,
    });

    expect(res).toEqual({ canceledAutomations: 0, canceledPendings: 0 });
  });

  it("I2c FIX 4: borrar el deal (deal_deleted) → pendings cancelados y el cron no los drena", async () => {
    // deals borra en cascada filas ancladas por FK, pero las automations
    // de cobranza solo referencian el deal por JSONB (trigger_config) —
    // sin cancelación explícita los pendings huérfanos seguirían
    // enviando recordatorios de un deal que ya no existe.
    const tables = seededTables();
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    const res = await cancelCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      reason: "deal_deleted",
      now: NOW,
    });

    expect(res).toEqual({ canceledAutomations: 2, canceledPendings: 2 });
    const pendings = rows(tables, "automation_pending_executions");
    expect(pendings.find((p) => p.id === "p-1")!.status).toBe("expired");
    expect(pendings.find((p) => p.id === "p-2")!.status).toBe("expired");
    const cfg = rows(tables, "automations").find((a) => a.id === "auto-1")!
      .trigger_config as Row;
    expect(cfg.canceled).toBe("deal_deleted");

    // Drain del cron (status='pending' && run_at vencido): nada del deal.
    const drainable = pendings.filter(
      (p) => p.status === "pending" && (p.run_at as string) <= "2027-01-01T00:00:00.000Z",
    );
    expect(drainable.map((p) => p.id)).toEqual(["p-other"]);
  });

  it("driver roto → failed:true, NUNCA lanza (best-effort como el engine)", async () => {
    const db = {
      from: () => {
        throw new Error("driver boom");
      },
    } as unknown as SupabaseClient;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await cancelCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      reason: "deal_won",
      now: NOW,
    });

    expect(res).toEqual({ canceledAutomations: 0, canceledPendings: 0, failed: true });
    errorSpy.mockRestore();
  });
});

describe("scheduleCollectionReminders", () => {
  it("camino feliz CON payment link abierto: 3 automations + 3 steps + 3 pending dentro de la ventana legal", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.skipped).toEqual([]);
    expect(res.scheduled.map((s) => [s.kind, s.runAt.toISOString()])).toEqual([
      ["pre_due", "2026-12-14T14:00:00.000Z"],
      ["post_due_1", "2026-12-16T14:00:00.000Z"],
      ["post_due_3", "2026-12-18T14:00:00.000Z"],
    ]);

    // --- automations: time_based, activas, ancladas al deal ---
    const autos = rows(tables, "automations");
    expect(autos).toHaveLength(3);
    for (const a of autos) {
      expect(a.account_id).toBe(ACCOUNT);
      expect(a.user_id).toBe("user-1");
      expect(a.is_active).toBe(true);
      expect(a.trigger_type).toBe("time_based");
      expect((a.trigger_config as Row).deal_id).toBe("deal-1");
      expect((a.trigger_config as Row).timezone).toBe("America/Bogota");
    }

    // --- steps: un send_message por automation, con el link existente ---
    const steps = rows(tables, "automation_steps");
    expect(steps).toHaveLength(3);
    for (const s of steps) {
      expect(s.step_type).toBe("send_message");
      expect(s.position).toBe(0);
      expect(s.parent_step_id).toBeNull();
      expect((s.step_config as Row).text).toContain(paymentLinkUrl("gl-1"));
    }
    // Copy EN (locale pinneado por vitest.config.ts): título y fecha del
    // vencimiento formateada en la zona legal.
    expect((steps[0]!.step_config as Row).text).toContain("Asesoria diciembre");
    expect((steps[0]!.step_config as Row).text).toContain("Dec 15, 2026");

    // --- pending executions: el corazón del scheduling ---
    const pendings = rows(tables, "automation_pending_executions");
    expect(pendings).toHaveLength(3);
    for (const p of pendings) {
      expect(p.status).toBe("pending");
      expect(p.account_id).toBe(ACCOUNT);
      expect(p.user_id).toBe("user-1");
      expect(p.contact_id).toBe("contact-1");
      expect(p.next_step_position).toBe(0);
      expect(p.parent_step_id).toBeNull();
      expect(p.branch).toBeNull();
      expect(p.parked_step_id).toBeNull();
      expect(p.log_id).toBeNull();
      // INVARIANTE LEGAL: todo run_at dentro de la ventana de la Ley 2300.
      expect(isWithinLegalWindow(new Date(p.run_at as string))).toBe(true);
      const ctx = p.context as Row;
      expect(ctx.conversation_id).toBe("conv-1");
      expect((ctx.vars as Row).deal_id).toBe("deal-1");
      expect((ctx.vars as Row).payment_url).toBe(paymentLinkUrl("gl-1"));
    }
    expect(pendings.map((p) => p.run_at)).toEqual([
      "2026-12-14T14:00:00.000Z",
      "2026-12-16T14:00:00.000Z",
      "2026-12-18T14:00:00.000Z",
    ]);
  });

  it("SIN payment link: copy de instrucciones (sin URL de Wompi) y vars sin payment_url", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toHaveLength(3);
    const steps = rows(tables, "automation_steps");
    for (const s of steps) {
      const text = (s.step_config as Row).text as string;
      expect(text).not.toContain("checkout.wompi.co");
      expect(text.toLowerCase()).toContain("reply to this message");
    }
    for (const p of rows(tables, "automation_pending_executions")) {
      expect((p.context as Row).vars).toEqual(
        expect.not.objectContaining({ payment_url: expect.anything() }),
      );
    }
  });

  it("link de OTRO deal o ya pagado no se usa", async () => {
    const { db, tables } = setup([dealRow()], {
      payment_links: [
        linkRow({ deal_id: "otro-deal" }),
        linkRow({ gateway_link_id: "gl-viejo", status: "paid" }),
      ],
    });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toHaveLength(3);
    for (const s of rows(tables, "automation_steps")) {
      expect((s.step_config as Row).text).not.toContain("gl-viejo");
      expect((s.step_config as Row).text).not.toContain("otro-deal");
    }
  });

  it("deal ya WON → no programa nada (stop si deal won)", async () => {
    const { db, tables } = setup([dealRow({ status: "won" })]);

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([{ reason: "deal_won" }]);
    expect(rows(tables, "automations")).toHaveLength(0);
    expect(rows(tables, "automation_pending_executions")).toHaveLength(0);
  });

  it("deal LOST → no programa (cobrar un deal perdido es cobranza indebida)", async () => {
    const { db, tables } = setup([dealRow({ status: "lost" })]);

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([{ reason: "deal_lost" }]);
    expect(rows(tables, "automation_pending_executions")).toHaveLength(0);
  });

  it("deal inexistente o de otra cuenta → deal_not_found, sin writes", async () => {
    const { db, tables } = setup([dealRow({ account_id: "otra-cuenta" })]);

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res).toEqual({ scheduled: [], skipped: [{ reason: "deal_not_found" }] });
    expect(rows(tables, "automations")).toHaveLength(0);
  });

  it("deal sin contacto → no_contact (send_message necesita contacto)", async () => {
    const { db, tables } = setup([dealRow({ contact_id: null })]);

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res).toEqual({ scheduled: [], skipped: [{ reason: "no_contact" }] });
    expect(rows(tables, "automation_pending_executions")).toHaveLength(0);
  });

  it("dueDate inválida → invalid_due_date, no lanza", async () => {
    const { db, tables } = setup();

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "no-es-fecha",
      now: NOW,
    });

    expect(res).toEqual({ scheduled: [], skipped: [{ reason: "invalid_due_date" }] });
    expect(rows(tables, "automations")).toHaveLength(0);
  });

  it("dueDate como string ISO → funciona igual que Date", async () => {
    const { db } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-12-15T14:00:00.000Z",
      now: NOW,
    });

    expect(res.scheduled.map((s) => s.runAt.toISOString())).toEqual([
      "2026-12-14T14:00:00.000Z",
      "2026-12-16T14:00:00.000Z",
      "2026-12-18T14:00:00.000Z",
    ]);
  });

  it("idempotencia: segunda llamada sobre el mismo deal → already_scheduled, no duplica", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });
    const input = { db, accountId: ACCOUNT, dealId: "deal-1", dueDate: DUE, now: NOW };

    await scheduleCollectionReminders(input);
    const second = await scheduleCollectionReminders(input);

    expect(second).toEqual({ scheduled: [], skipped: [{ reason: "already_scheduled" }] });
    expect(rows(tables, "automation_pending_executions")).toHaveLength(3);
    expect(rows(tables, "automations")).toHaveLength(3);
  });

  it("slots en el pasado → skipped slot_in_past por recordatorio, sin writes para esos", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-11-20T14:00:00.000Z", // todo en el pasado
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([
      { kind: "pre_due", reason: "slot_in_past" },
      { kind: "post_due_1", reason: "slot_in_past" },
      { kind: "post_due_3", reason: "slot_in_past" },
    ]);
    expect(rows(tables, "automations")).toHaveLength(0);
  });

  it("best-effort: falla automation_pending_executions → no lanza, skipped por recordatorio Y limpia las automations huérfanas (FIX 3)", async () => {
    const tables: FakeTables = { deals: [dealRow()] as never[], payment_links: [linkRow()] as never[] };
    const db = createFakeDb(tables, new Set(["automation_pending_executions"])) as unknown as SupabaseClient;

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([
      { kind: "pre_due", reason: "pending_insert_failed" },
      { kind: "post_due_1", reason: "pending_insert_failed" },
      { kind: "post_due_3", reason: "pending_insert_failed" },
    ]);
    // FIX 3: sin cleanup quedarían 3 automations + 3 steps huérfanos
    // (nunca se ejecutan, ensucian la UI y traban la idempotencia).
    expect(rows(tables, "automations")).toHaveLength(0);
    expect(rows(tables, "automation_steps")).toHaveLength(0);
  });

  it("best-effort: falla la lectura del deal → deal_not_found, no lanza", async () => {
    const tables: FakeTables = { deals: [dealRow()] as never[] };
    const db = createFakeDb(tables, new Set(["deals"])) as unknown as SupabaseClient;

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res).toEqual({ scheduled: [], skipped: [{ reason: "deal_not_found" }] });
  });

  it("FIX 5(f): throw interno del driver → NO lanza, resultado internal_error", async () => {
    // Un driver cuyo from() explota de forma inesperada (no un {error}
    // de supabase): el contrato best-effort debe absorberlo.
    const db = {
      from: () => {
        throw new Error("driver boom");
      },
    } as unknown as SupabaseClient;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res).toEqual({ scheduled: [], skipped: [{ reason: "internal_error" }] });
    errorSpy.mockRestore();
  });

  it("MUTACIÓN que ignora la ventana → ROJO: el pre-recordatorio NUNCA cae en domingo", async () => {
    // Vencimiento martes: due-2d crudo = domingo 13-dic 14:00Z (ilegal).
    // Si alguien cambiara el scheduler por `due ± N días` sin pasar por
    // nextLegalSlot, este assert falla — el slot debe correrse al lunes.
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    const pre = res.scheduled.find((s) => s.kind === "pre_due")!;
    expect(pre.runAt.toISOString()).not.toBe("2026-12-13T14:00:00.000Z"); // domingo
    expect(pre.runAt.toISOString()).toBe("2026-12-14T14:00:00.000Z"); // lunes 09:00 Bogotá
    expect(isWithinLegalWindow(pre.runAt)).toBe(true);
    for (const p of rows(tables, "automation_pending_executions")) {
      expect(isWithinLegalWindow(new Date(p.run_at as string))).toBe(true);
    }
  });
});

describe("FIX 3: escrituras parciales + idempotencia pending-aware", () => {
  it("fallo en pending → la SEGUNDA llamada (db sana) programa completo", async () => {
    const tables: FakeTables = {
      deals: [dealRow()] as never[],
      payment_links: [linkRow()] as never[],
    };
    const dbBroken = createFakeDb(
      tables,
      new Set(["automation_pending_executions"]),
    ) as unknown as SupabaseClient;

    const first = await scheduleCollectionReminders({
      db: dbBroken,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });
    expect(first.scheduled).toEqual([]);

    // Mismas tablas, db sin fallo (el cleanup ya no aplica: no quedaron
    // huérfanos; igual la idempotencia pending-aware permitiría reprogramar).
    const dbOk = createFakeDb(tables) as unknown as SupabaseClient;
    const second = await scheduleCollectionReminders({
      db: dbOk,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(second.skipped).toEqual([]);
    expect(second.scheduled).toHaveLength(3);
    expect(rows(tables, "automations")).toHaveLength(3);
    expect(rows(tables, "automation_steps")).toHaveLength(3);
    expect(rows(tables, "automation_pending_executions")).toHaveLength(3);
  });

  it("fallo en automation_steps → limpia la automation huérfana de esa iteración", async () => {
    const tables: FakeTables = {
      deals: [dealRow()] as never[],
      payment_links: [linkRow()] as never[],
    };
    const db = createFakeDb(tables, new Set(["automation_steps"])) as unknown as SupabaseClient;

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped.map((s) => s.reason)).toEqual([
      "step_insert_failed",
      "step_insert_failed",
      "step_insert_failed",
    ]);
    // La automation creada antes del step fallido NO queda huérfana.
    expect(rows(tables, "automations")).toHaveLength(0);
  });

  it("MUTACIÓN idempotencia ciega → ROJO: automation existente SIN pendings es re-programable (no already_scheduled)", async () => {
    // Escenario real: escritura parcial cuyo cleanup falló, o cancel
    // previo (pendings 'expired'). Si el early-return de idempotencia
    // volviera a mirar SOLO automations, este test se pone rojo: el
    // deal quedaría lockeado sin recordatorios activos.
    const tables: FakeTables = {
      deals: [dealRow()] as never[],
      payment_links: [linkRow()] as never[],
      automations: [
        {
          id: "auto-huerfana",
          account_id: ACCOUNT,
          is_active: true,
          trigger_type: "time_based",
          trigger_config: { deal_id: "deal-1" },
        },
      ] as never[],
      automation_pending_executions: [
        // pending NO activo de la escritura parcial anterior:
        { id: "p-viejo", automation_id: "auto-huerfana", account_id: ACCOUNT, status: "failed", run_at: "2026-12-14T14:00:00.000Z" },
      ] as never[],
    };
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.skipped).toEqual([]);
    expect(res.scheduled).toHaveLength(3);
    const active = rows(tables, "automation_pending_executions").filter(
      (p) => p.status === "pending",
    );
    expect(active).toHaveLength(3);
  });

  it("con pendings 'pending' vivos la idempotencia SÍ bloquea (no-regresión)", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });
    const input = { db, accountId: ACCOUNT, dealId: "deal-1", dueDate: DUE, now: NOW };

    await scheduleCollectionReminders(input);
    const second = await scheduleCollectionReminders(input);

    expect(second).toEqual({ scheduled: [], skipped: [{ reason: "already_scheduled" }] });
    expect(rows(tables, "automation_pending_executions")).toHaveLength(3);
  });

  it("end-to-end: schedule → cancel (won) → re-schedule (deal reabierto)", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const first = await scheduleCollectionReminders({
      db, accountId: ACCOUNT, dealId: "deal-1", dueDate: DUE, now: NOW,
    });
    expect(first.scheduled).toHaveLength(3);

    const cancel = await cancelCollectionReminders({
      db, accountId: ACCOUNT, dealId: "deal-1", reason: "deal_won", now: NOW,
    });
    expect(cancel).toEqual({ canceledAutomations: 3, canceledPendings: 3 });

    // Canceladas = automations sin pendings activos → re-programable.
    const again = await scheduleCollectionReminders({
      db, accountId: ACCOUNT, dealId: "deal-1", dueDate: DUE, now: NOW,
    });
    expect(again.scheduled).toHaveLength(3);
    const active = rows(tables, "automation_pending_executions").filter(
      (p) => p.status === "pending",
    );
    expect(active).toHaveLength(3);
  });
});

describe("I2c FIX 2: concurrencia resuelta por el unique index (069)", () => {
  /** Fake db cuyo insert de automations devuelve 23505 — simula el
   *  segundo caller de la carrera perdiendo contra el unique partial
   *  index uq_automations_collections_reminder. Las lecturas
   *  (idempotency pre-check) sí ven las tablas reales del fake base. */
  function racingDb(tables: FakeTables) {
    const base = createFakeDb(tables);
    const uniqueErr = {
      code: "23505",
      message:
        'duplicate key value violates unique constraint "uq_automations_collections_reminder"',
    };
    return {
      from: (table: string) => {
        if (table !== "automations") return base.from(table);
        const reader: Record<string, unknown> = {};
        for (const m of ["select", "eq", "filter", "limit", "order"]) {
          reader[m] = () => reader;
        }
        reader.then = (resolve: (r: unknown) => unknown) =>
          Promise.resolve().then(() => resolve({ data: [], error: null, count: 0 }));
        reader.insert = () => ({
          select: () => ({ maybeSingle: async () => ({ data: null, error: uniqueErr }) }),
          then: (resolve: (r: unknown) => unknown) =>
            Promise.resolve().then(() => resolve({ data: null, error: uniqueErr })),
        });
        return reader;
      },
    } as unknown as SupabaseClient;
  }

  it("segundo caller recibe 23505 → already_scheduled, sin duplicar writes", async () => {
    const tables: FakeTables = {
      deals: [dealRow()] as never[],
      payment_links: [linkRow()] as never[],
    };
    const db = racingDb(tables);

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([{ reason: "already_scheduled" }]);
    // El perdedor de la carrera no escribe steps ni pendings propios.
    expect(rows(tables, "automation_steps")).toHaveLength(0);
    expect(rows(tables, "automation_pending_executions")).toHaveLength(0);
  });

  it("las automations creadas llevan el marker source='collections_reminder' (sin él, el índice parcial no las cubre)", async () => {
    const { db, tables } = setup([dealRow()], { payment_links: [linkRow()] });

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: DUE,
      now: NOW,
    });

    expect(res.scheduled).toHaveLength(3);
    for (const a of rows(tables, "automations")) {
      const cfg = a.trigger_config as Row;
      expect(cfg.source).toBe("collections_reminder");
      expect(cfg.deal_id).toBe("deal-1");
      expect(["pre_due", "post_due_1", "post_due_3"]).toContain(cfg.reminder);
    }
    // La tripleta (account, deal, reminder) es única → la granularidad
    // exacta del índice de 069.
    const keys = rows(tables, "automations").map(
      (a) => `${a.account_id}|${(a.trigger_config as Row).deal_id}|${(a.trigger_config as Row).reminder}`,
    );
    expect(new Set(keys).size).toBe(3);
  });
});
