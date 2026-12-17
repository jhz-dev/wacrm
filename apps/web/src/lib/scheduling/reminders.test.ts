import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const h = vi.hoisted(() => ({
  sendMessageToConversation: vi.fn(),
}));

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: h.sendMessageToConversation,
}));

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

import {
  REMINDER_MAX_ATTEMPTS,
  REMINDER_RETRY_BASE_MS,
  buildReminderMessage,
  buildReminderTemplateParams,
  cancelPendingReminders,
  claimReminder,
  computeReminderSchedule,
  deliverReminder,
  expireStaleHoldsForCron,
  expireStaleHoldsForCronDetailed,
  hasOpenServiceWindow,
  processDueReminders,
  reminderRetryDelayMs,
  rescheduleAppointmentReminders,
  scheduleAppointmentReminders,
} from "./reminders";
import { createPortalLink } from "./portal-token";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const SERVICE = "33333333-3333-4333-8333-333333333333";
const STAFF = "44444444-4444-4444-8444-444444444444";
const APPT = "55555555-5555-4555-8555-555555555555";
const CONV = "66666666-6666-4666-8666-666666666666";
const REMINDER = "77777777-7777-4777-8777-777777777777";
const SECRET = "test-portal-secret-0123456789abcdef0123456789abcdef";

const NOW = new Date("2026-12-18T12:00:00.000Z"); // 07:00 Bogota
const STARTS = "2026-12-19T14:00:00.000Z"; // 09:00 Bogota

const SETTINGS = {
  account_id: ACCOUNT,
  timezone: "America/Bogota",
  slot_interval_min: 15,
  min_notice_min: 60,
  max_future_days: 60,
  hold_ttl_min: 10,
  deposit_hold_minutes: 30,
  reminders_enabled: true,
  reminder_offsets_min: [1440, 120],
  reminder_template_name: null as string | null,
  reminder_template_language: null as string | null,
  cancellation_window_hours: 2,
  reschedule_window_hours: 2,
  cancellation_policy_text: null,
  portal_enabled: true,
  auto_confirm: true,
};

function baseTables(overrides: Partial<FakeTables> = {}): FakeTables {
  return {
    scheduling_settings: [{ ...SETTINGS }],
    appointments: [
      {
        id: APPT,
        account_id: ACCOUNT,
        contact_id: CONTACT,
        conversation_id: CONV,
        service_id: SERVICE,
        staff_id: STAFF,
        starts_at: STARTS,
        ends_at: "2026-12-19T15:00:00.000Z",
        timezone: "America/Bogota",
        status: "confirmed",
        price_cents: 5_000_000,
      },
    ],
    scheduling_services: [
      { id: SERVICE, account_id: ACCOUNT, name: "Corte de cabello" },
    ],
    scheduling_staff: [
      { id: STAFF, account_id: ACCOUNT, name: "Ana Gómez" },
    ],
    contacts: [
      { id: CONTACT, account_id: ACCOUNT, name: "Sofía Pérez" },
    ],
    conversations: [
      {
        id: CONV,
        account_id: ACCOUNT,
        contact_id: CONTACT,
        last_inbound_at: new Date(NOW.getTime() - 60 * 60 * 1000).toISOString(),
        created_at: "2026-12-01T00:00:00.000Z",
      },
    ],
    appointment_reminders: [
      {
        id: REMINDER,
        account_id: ACCOUNT,
        appointment_id: APPT,
        offset_minutes: 120,
        run_at: new Date(NOW.getTime() - 60_000).toISOString(),
        status: "pending",
        attempts: 0,
        sent_at: null,
        message_id: null,
        error: null,
        updated_at: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    ],
    appointment_events: [],
    message_templates: [],
    ...overrides,
  };
}

function mockSendOk(messageId = "wamid.rem-1") {
  h.sendMessageToConversation.mockResolvedValue({
    messageId: "db-msg-1",
    whatsappMessageId: messageId,
  });
}

beforeEach(() => {
  h.sendMessageToConversation.mockReset();
  mockSendOk();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("reminder pure helpers", () => {
  it("computes offset rows skipping past runs, deduping and ignoring invalid offsets", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const rows = computeReminderSchedule(
      "2026-12-19T14:00:00.000Z",
      [1440, 120, 120, 0, -5, 1.5, 121, 20160],
      now,
    );
    expect(rows).toEqual([
      { offset_minutes: 1440, run_at: "2026-12-18T14:00:00.000Z" },
      { offset_minutes: 121, run_at: "2026-12-19T11:59:00.000Z" },
      { offset_minutes: 120, run_at: "2026-12-19T12:00:00.000Z" },
    ]);
  });

  it("returns empty for invalid dates", () => {
    expect(computeReminderSchedule("not-a-date", [120], NOW)).toEqual([]);
  });

  it("detects the 24h WhatsApp service window", () => {
    expect(
      hasOpenServiceWindow(new Date(NOW.getTime() - 23 * 3_600_000).toISOString(), NOW),
    ).toBe(true);
    expect(
      hasOpenServiceWindow(new Date(NOW.getTime() - 24 * 3_600_000).toISOString(), NOW),
    ).toBe(false);
    expect(hasOpenServiceWindow(null, NOW)).toBe(false);
    expect(
      hasOpenServiceWindow(new Date(NOW.getTime() - 10 * 3_600_000).toISOString(), NOW),
    ).toBe(true);
  });

  it("builds reminder text with local time and signed portal link, no notes", () => {
    const text = buildReminderMessage({
      serviceName: "Corte de cabello",
      staffName: "Ana Gómez",
      startsAt: STARTS,
      timezone: "America/Bogota",
      portalUrl: "https://app.test/b/token",
    });
    expect(text).toContain("Recordatorio de tu cita");
    expect(text).toContain("Corte de cabello");
    expect(text).toContain("Ana Gómez");
    expect(text).toContain("2026-12-19 09:00");
    expect(text).toContain("America/Bogota");
    expect(text).toContain("https://app.test/b/token");
    expect(text).toContain("Responde para confirmar");
  });

  it("maps template positional and named params", () => {
    expect(
      buildReminderTemplateParams("Hola {{1}}, {{2}} el {{3}}: {{4}}", {
        contactName: "Sofía",
        serviceName: "Corte",
        localLabel: "2026-12-19 09:00",
        portalUrl: "https://app.test/b/t",
      }),
    ).toEqual(["Sofía", "Corte", "2026-12-19 09:00", "https://app.test/b/t"]);

    expect(
      buildReminderTemplateParams(
        "Hola {{customer_name}}, {{service_name}} {{date_time}} {{portal_url}}",
        {
          contactName: "",
          serviceName: "Corte",
          localLabel: "2026-12-19 09:00",
          portalUrl: "https://app.test/b/t",
        },
      ),
    ).toEqual([
      "Hola",
      "2026-12-19 09:00",
      "https://app.test/b/t",
      "Corte",
    ]);
  });

  it("exposes bounded retry backoff", () => {
    expect(reminderRetryDelayMs(1)).toBe(REMINDER_RETRY_BASE_MS);
    expect(reminderRetryDelayMs(2)).toBe(REMINDER_RETRY_BASE_MS * 2);
  });
});

describe("reminder schedule/reset/cancel DB helpers", () => {
  function fakeUpsertDb() {
    const calls: Array<{ op: string; table: string; payload: unknown; options?: unknown }> = [];
    const db = {
      from(table: string) {
        const builder = {
          upsert: async (payload: unknown, options?: unknown) => {
            calls.push({ op: "upsert", table, payload, options });
            return { error: null };
          },
          update: (payload: unknown) => {
            const chain = {
              eq: () => chain,
              in: () => chain,
              select: async () => {
                calls.push({ op: "cancel", table, payload });
                const count = Array.isArray(payload) ? payload.length : 1;
                return { data: Array.from({ length: count }, (_, i) => ({ id: `r-${i}` })), error: null };
              },
            };
            return chain;
          },
        };
        return builder;
      },
    };
    return { db: db as unknown as SupabaseClient, calls };
  }

  it("schedules only future offsets with idempotent upsert", async () => {
    const { db, calls } = fakeUpsertDb();
    const now = new Date("2026-12-18T12:00:00.000Z");
    const count = await scheduleAppointmentReminders(db, {
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: STARTS,
      offsets: [1440, 120],
      now,
    });
    expect(count).toBe(2);
    expect(calls[0]).toMatchObject({
      op: "upsert",
      table: "appointment_reminders",
      options: { onConflict: "appointment_id,offset_minutes", ignoreDuplicates: true },
    });
  });

  it("cancels pending/sending rows before resetting on reschedule", async () => {
    const { db, calls } = fakeUpsertDb();
    const now = new Date("2026-12-18T12:00:00.000Z");
    const count = await rescheduleAppointmentReminders(db, {
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: "2026-12-20T14:00:00.000Z",
      offsets: [1440, 120],
      now,
    });
    expect(count).toBe(2);
    expect(calls.map((c) => c.op)).toEqual(["cancel", "upsert"]);
    expect(calls[1].options).toEqual({ onConflict: "appointment_id,offset_minutes" });
  });

  it("cancelPendingReminders reports affected rows", async () => {
    const { db } = fakeUpsertDb();
    await expect(
      cancelPendingReminders(db, { accountId: ACCOUNT, appointmentId: APPT, now: NOW }),
    ).resolves.toBe(1);
  });
});

describe("processDueReminders — delivery and retries", () => {
  it("sends freeform text inside 24h window, stores sent metadata + event", async () => {
    const tables = baseTables();
    const db = createFakeDb(tables);
    const env = {
      SCHEDULING_PORTAL_SECRET: SECRET,
      NEXT_PUBLIC_SITE_URL: "https://app.test",
    } as unknown as NodeJS.ProcessEnv;
    const counters = await processDueReminders(db as unknown as SupabaseClient, {
      now: NOW,
      env,
    });
    expect(counters).toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
      retried: 0,
      requeued: 0,
    });
    const call = h.sendMessageToConversation.mock.calls[0];
    expect(call?.[1]).toBe(ACCOUNT);
    expect(call?.[2]).toMatchObject({
      conversationId: CONV,
      messageType: "text",
      senderId: null,
      bypassConversationQuota: true,
    });
    const text = (call?.[2] as { contentText: string }).contentText;
    expect(text).toContain("Corte de cabello");
    expect(text).toContain("Ana Gómez");
    expect(text).toMatch(/https:\/\/app\.test\/b\//);

    const row = tables.appointment_reminders[0] as Record<string, unknown>;
    expect(row.status).toBe("sent");
    expect(row.attempts).toBe(1);
    expect(row.sent_at).toBe(NOW.toISOString());
    expect(row.message_id).toBe("wamid.rem-1");
    expect(row.error).toBeNull();
    const events = tables.appointment_events as Array<Record<string, unknown>>;
    expect(events.at(-1)).toMatchObject({
      event_type: "reminder_sent",
      actor_type: "system",
      payload: { offset_minutes: 120 },
    });
  });

  it("skips outside window without template and never sends freeform", async () => {
    const tables = baseTables();
    (tables.conversations[0] as Record<string, unknown>).last_inbound_at =
      new Date(NOW.getTime() - 25 * 3_600_000).toISOString();
    const db = createFakeDb(tables);
    const counters = await processDueReminders(db as unknown as SupabaseClient, {
      now: NOW,
    });
    expect(counters.skipped).toBe(1);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    const row = tables.appointment_reminders[0] as Record<string, unknown>;
    expect(row.status).toBe("skipped");
    expect(row.error).toBe("no_template_outside_window");
    const events = tables.appointment_events as Array<Record<string, unknown>>;
    expect(events.at(-1)).toMatchObject({
      event_type: "reminder_skipped",
      payload: { reason: "no_template_outside_window" },
    });
  });

  it("uses approved Utility template outside window", async () => {
    const tables = baseTables();
    (tables.conversations[0] as Record<string, unknown>).last_inbound_at =
      new Date(NOW.getTime() - 25 * 3_600_000).toISOString();
    (tables.scheduling_settings[0] as Record<string, unknown>).reminder_template_name =
      "appointment_reminder";
    tables.message_templates = [
      {
        id: "tpl-1",
        user_id: "user-1",
        account_id: ACCOUNT,
        name: "appointment_reminder",
        category: "Utility",
        language: "es",
        status: "APPROVED",
        body_text: "Hola {{1}}, recuerda {{2}} el {{3}}: {{4}}",
      },
    ];
    const db = createFakeDb(tables);
    const counters = await processDueReminders(db as unknown as SupabaseClient, {
      now: NOW,
      env: {
        SCHEDULING_PORTAL_SECRET: SECRET,
        NEXT_PUBLIC_SITE_URL: "https://app.test",
      } as unknown as NodeJS.ProcessEnv,
    });
    expect(counters.sent).toBe(1);
    const call = h.sendMessageToConversation.mock.calls[0];
    expect(call?.[2]).toMatchObject({
      conversationId: CONV,
      messageType: "template",
      templateName: "appointment_reminder",
      templateLanguage: "es",
      senderId: null,
      bypassConversationQuota: true,
    });
    const params = (call?.[2] as { templateParams: string[] }).templateParams;
    expect(params[0]).toBe("Sofía Pérez");
    expect(params[1]).toBe("Corte de cabello");
    expect(params[2]).toBe("2026-12-19 09:00");
    expect(params[3]).toMatch(/^https:\/\/app\.test\/b\//);
  });

  it("skips outside window if template is not approved or not Utility", async () => {
    for (const tpl of [
      { category: "Utility", status: "PENDING" },
      { category: "Marketing", status: "APPROVED" },
    ]) {
      h.sendMessageToConversation.mockClear();
      const tables = baseTables();
      (tables.conversations[0] as Record<string, unknown>).last_inbound_at =
        new Date(NOW.getTime() - 25 * 3_600_000).toISOString();
      (tables.scheduling_settings[0] as Record<string, unknown>).reminder_template_name =
        "appointment_reminder";
      tables.message_templates = [
        {
          id: "tpl-1",
          user_id: "user-1",
          account_id: ACCOUNT,
          name: "appointment_reminder",
          language: "es",
          body_text: "Hola {{1}}",
          ...tpl,
        },
      ];
      const db = createFakeDb(tables);
      const counters = await processDueReminders(db as unknown as SupabaseClient, {
        now: NOW,
      });
      expect(counters.skipped).toBe(1);
      expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    }
  });

  it("skips reminders for appointments that are no longer confirmed", async () => {
    const tables = baseTables();
    (tables.appointments[0] as Record<string, unknown>).status = "cancelled";
    const db = createFakeDb(tables);
    const counters = await processDueReminders(db as unknown as SupabaseClient, {
      now: NOW,
    });
    expect(counters.skipped).toBe(1);
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
    expect((tables.appointment_reminders[0] as Record<string, unknown>).error).toBe(
      "appointment_not_confirmed",
    );
  });

  it("retries failures with backoff and marks failed after max attempts", async () => {
    h.sendMessageToConversation.mockRejectedValue(
      Object.assign(new Error("meta down for +573001112233"), { code: "meta_error" }),
    );
    const tables = baseTables();
    const db = createFakeDb(tables);
    const dbClient = db as unknown as SupabaseClient;

    let now = NOW;
    let counters = await processDueReminders(dbClient, { now });
    expect(counters.retried).toBe(1);
    let row = tables.appointment_reminders[0] as Record<string, unknown>;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.error).toBe("meta_error");
    expect(row.run_at).toBe(new Date(now.getTime() + REMINDER_RETRY_BASE_MS).toISOString());

    now = new Date(NOW.getTime() + 6 * 60_000);
    counters = await processDueReminders(dbClient, { now });
    expect(counters.retried).toBe(1);
    row = tables.appointment_reminders[0] as Record<string, unknown>;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(2);

    now = new Date(NOW.getTime() + 20 * 60_000);
    counters = await processDueReminders(dbClient, { now });
    expect(counters.failed).toBe(1);
    row = tables.appointment_reminders[0] as Record<string, unknown>;
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(REMINDER_MAX_ATTEMPTS);
    expect(h.sendMessageToConversation).toHaveBeenCalledTimes(3);
  });

  it("claim is conditional on pending status (prevents double send)", async () => {
    const tables = baseTables();
    const db = createFakeDb(tables) as unknown as SupabaseClient;
    await expect(
      claimReminder(db, {
        id: REMINDER,
        accountId: ACCOUNT,
        attempts: 0,
        now: NOW,
      }),
    ).resolves.toBe(true);
    await expect(
      claimReminder(db, {
        id: REMINDER,
        accountId: ACCOUNT,
        attempts: 0,
        now: NOW,
      }),
    ).resolves.toBe(false);
    expect((tables.appointment_reminders[0] as Record<string, unknown>).attempts).toBe(1);
  });

  it("requeues stale sending rows from crashed workers", async () => {
    const tables = baseTables();
    (tables.appointment_reminders[0] as Record<string, unknown>).status = "sending";
    (tables.appointment_reminders[0] as Record<string, unknown>).updated_at =
      new Date(NOW.getTime() - 20 * 60_000).toISOString();
    const db = createFakeDb(tables);
    const counters = await processDueReminders(db as unknown as SupabaseClient, {
      now: NOW,
    });
    expect(counters.requeued).toBe(1);
    expect(counters.sent).toBe(1);
  });

  it("does not log PII/PHI on send failure", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    h.sendMessageToConversation.mockRejectedValue(
      Object.assign(new Error("fallo 3001234567"), { code: "meta_error" }),
    );
    const db = createFakeDb(baseTables());
    await processDueReminders(db as unknown as SupabaseClient, { now: NOW });
    const logged = log.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("meta_error");
    expect(logged).not.toContain("3001234567");
    log.mockRestore();
  });
});

describe("deliverReminder + expireStaleHoldsForCron", () => {
  it("skips when there is no conversation", async () => {
    const tables = baseTables({ conversations: [] });
    const db = createFakeDb(tables);
    const outcome = await deliverReminder(
      db as unknown as SupabaseClient,
      { account_id: ACCOUNT, appointment_id: APPT, offset_minutes: 120 },
      { now: NOW },
    );
    expect(outcome).toEqual({ kind: "skipped", reason: "no_conversation" });
    expect(h.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it("portal link builder respects secret/site env (no broken link)", () => {
    expect(
      createPortalLink({
        accountId: ACCOUNT,
        appointmentId: APPT,
        startsAt: STARTS,
        portalEnabled: true,
        now: NOW,
        env: {
          SCHEDULING_PORTAL_SECRET: SECRET,
          NEXT_PUBLIC_SITE_URL: "https://x.test",
        } as unknown as NodeJS.ProcessEnv,
      })?.url,
    ).toContain("https://x.test/b/");
  });

  it("expires stale holds per account and cancels their pending reminders", async () => {
    const ACCOUNT_B = "99999999-9999-4999-8999-999999999999";
    const APPT_B = "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const tables = baseTables();
    tables.appointments.push(
      {
        id: "88888888-8888-4888-8888-888888888888",
        account_id: ACCOUNT,
        status: "held",
        hold_expires_at: new Date(NOW.getTime() - 60_000).toISOString(),
      },
      {
        id: APPT_B,
        account_id: ACCOUNT_B,
        status: "pending_payment",
        hold_expires_at: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    );
    tables.appointment_reminders.push({
      id: "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      account_id: ACCOUNT_B,
      appointment_id: APPT_B,
      offset_minutes: 120,
      run_at: new Date(NOW.getTime() + 60_000).toISOString(),
      status: "pending",
      attempts: 0,
    });
    const db = createFakeDb(tables);
    (db as unknown as { rpc: unknown }).rpc = vi.fn(
      async (_fn: string, params: { p_account_id: string }) => ({
        data: params.p_account_id === ACCOUNT ? 2 : 1,
        error: null,
      }),
    );
    const expired = await expireStaleHoldsForCron(db as unknown as SupabaseClient, {
      now: NOW,
    });
    expect(expired).toBe(3);
    const reminders = tables.appointment_reminders as Array<Record<string, unknown>>;
    expect(reminders.find((r) => r.id === "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbbb")?.status).toBe(
      "cancelled",
    );
    // The unrelated confirmed appointment's reminder was not touched.
    expect(reminders.find((r) => r.id === REMINDER)?.status).toBe("pending");
  });

  it("detailed cron expiry separates deposits_expired from held holds", async () => {
    const tables = baseTables();
    tables.appointments.push(
      {
        id: "88888888-8888-4888-8888-888888888888",
        account_id: ACCOUNT,
        status: "held",
        hold_expires_at: new Date(NOW.getTime() - 60_000).toISOString(),
      },
      {
        id: "99999999-9999-4999-8999-999999999999",
        account_id: ACCOUNT,
        status: "pending_payment",
        hold_expires_at: new Date(NOW.getTime() - 60_000).toISOString(),
      },
    );
    const db = createFakeDb(tables);
    (db as unknown as { rpc: unknown }).rpc = vi.fn(async () => ({
      data: 2,
      error: null,
    }));
    await expect(
      expireStaleHoldsForCronDetailed(db as unknown as SupabaseClient, {
        now: NOW,
      }),
    ).resolves.toEqual({ expired_holds: 2, deposits_expired: 1 });
  });
});
