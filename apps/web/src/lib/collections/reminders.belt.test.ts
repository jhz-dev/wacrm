/**
 * FIX 5(g) — cinturón de ventana legal en scheduleCollectionReminders.
 *
 * nextLegalSlot ya garantiza slots legales; el `isWithinLegalWindow`
 * antes de cada insert es el ÚLTIMO cinturón (defensa en profundidad).
 * Para probarlo hay que violar la garantía a propósito: este archivo
 * mockea nextLegalSlot para que devuelva un domingo y verifica que el
 * scheduler se niegue a persistir.
 *
 * Mutación: si alguien borra el cinturón del loop de reminders.ts, los
 * pendings se escriben con run_at dominical y este test se pone ROJO.
 */
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

vi.mock("./schedule", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./schedule")>();
  return {
    ...actual,
    // Domingo 13-dic-2026 09:00 Bogotá = 14:00Z: SIEMPRE ilegal.
    nextLegalSlot: () => new Date("2026-12-13T14:00:00.000Z"),
  };
});

import {
  createFakeDb,
  type FakeTables,
} from "@/lib/flows/fake-db.test-helper";

import { scheduleCollectionReminders } from "./reminders";
import { isWithinLegalWindow } from "./schedule";

const ACCOUNT = "acct-1";

describe("cinturón isWithinLegalWindow antes de persistir run_at", () => {
  it("slot ilegal forzado → outside_legal_window ×3 y CERO writes", async () => {
    // Sanity: el slot mockeado es realmente ilegal (isWithinLegalWindow
    // NO está mockeado — viene del módulo real vía importOriginal).
    expect(isWithinLegalWindow(new Date("2026-12-13T14:00:00.000Z"))).toBe(false);

    const tables: FakeTables = {
      deals: [
        {
          id: "deal-1",
          account_id: ACCOUNT,
          user_id: "user-1",
          contact_id: "contact-1",
          conversation_id: null,
          title: "Asesoria",
          status: "open",
        },
      ] as never[],
      payment_links: [],
    };
    const db = createFakeDb(tables) as unknown as SupabaseClient;

    const res = await scheduleCollectionReminders({
      db,
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: new Date("2026-12-15T14:00:00.000Z"),
      now: new Date("2026-12-01T12:00:00.000Z"),
    });

    expect(res.scheduled).toEqual([]);
    expect(res.skipped).toEqual([
      { kind: "pre_due", reason: "outside_legal_window" },
      { kind: "post_due_1", reason: "outside_legal_window" },
      { kind: "post_due_3", reason: "outside_legal_window" },
    ]);
    // El cinturón corre ANTES de cualquier insert: ni automations ni
    // pendings ni steps.
    expect(tables.automations ?? []).toHaveLength(0);
    expect(tables.automation_steps ?? []).toHaveLength(0);
    expect(tables.automation_pending_executions ?? []).toHaveLength(0);
  });
});
