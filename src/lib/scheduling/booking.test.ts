import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  bookAppointment,
  cancelAppointment,
  createHold,
  deriveSchedulingRequestId,
  expireStaleHolds,
  listMyAppointments,
  rescheduleAppointment,
  schedulingErrorMessage,
  SCHEDULING_ERROR_MESSAGES,
} from "./booking";
import { resolveSchedulingSettings } from "./settings";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const SERVICE = "33333333-3333-4333-8333-333333333333";
const STAFF = "44444444-4444-4444-8444-444444444444";
const APPT = "55555555-5555-4555-8555-555555555555";

function fakeRpcDb(
  response: { data?: unknown; error?: { code?: string } | null },
  options: { service?: Record<string, unknown> | null } = {},
) {
  const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const db = {
    rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
      calls.push({ fn, params });
      return { data: response.data ?? null, error: response.error ?? null };
    }),
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data:
                table === "scheduling_services"
                  ? options.service ?? null
                  : null,
              error: null,
            }),
          }),
        }),
      }),
    }),
  };
  return { db: db as unknown as SupabaseClient, calls };
}

describe("deriveSchedulingRequestId", () => {
  const base = {
    accountId: ACCOUNT,
    inboundMessageId: "wamid-1",
    conversationId: "conv-1",
    contactId: CONTACT,
    tool: "book_appointment",
    args: { b: 2, a: { y: 1, x: 2 } },
  };

  it("is deterministic, order-insensitive for object keys and UUID-shaped", () => {
    const one = deriveSchedulingRequestId(base);
    const two = deriveSchedulingRequestId({
      ...base,
      args: { a: { x: 2, y: 1 }, b: 2 },
    });
    expect(one).toBe(two);
    expect(one).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("changes when tool, args, contact or turn identity changes", () => {
    const baseId = deriveSchedulingRequestId(base);
    expect(deriveSchedulingRequestId({ ...base, tool: "create_hold" })).not.toBe(baseId);
    expect(deriveSchedulingRequestId({ ...base, args: { b: 3, a: { y: 1, x: 2 } } })).not.toBe(baseId);
    expect(deriveSchedulingRequestId({ ...base, contactId: STAFF })).not.toBe(baseId);
    expect(deriveSchedulingRequestId({ ...base, inboundMessageId: "wamid-2" })).not.toBe(baseId);
    expect(deriveSchedulingRequestId({ ...base, conversationId: "conv-2" })).not.toBe(baseId);
  });
});

describe("Spanish error mapping", () => {
  it("maps known codes and falls back safely", () => {
    expect(SCHEDULING_ERROR_MESSAGES.slot_taken).toContain("acaba de ocuparse");
    expect(schedulingErrorMessage("slot_taken")).toBe(
      SCHEDULING_ERROR_MESSAGES.slot_taken,
    );
    expect(schedulingErrorMessage("policy_window")).toContain("política");
    expect(schedulingErrorMessage("unknown_code")).toBe(
      SCHEDULING_ERROR_MESSAGES.conflict,
    );
  });
});

describe("booking RPC wrappers", () => {
  const now = new Date("2026-12-14T14:00:00.000Z");

  it("createHold maps success and passes expected RPC params", async () => {
    const { db, calls } = fakeRpcDb({
      data: [
        {
          ok: true,
          error_code: null,
          appointment_id: APPT,
          expires_at: "2026-12-14T14:10:00.000Z",
        },
      ],
    });
    const result = await createHold(db, {
      accountId: ACCOUNT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      contactId: CONTACT,
      conversationId: "conv-1",
      source: "ai",
      idempotencyKey: "idem-1",
      now,
    });
    expect(result).toEqual({
      ok: true,
      appointmentId: APPT,
      expiresAt: "2026-12-14T14:10:00.000Z",
    });
    expect(calls[0].fn).toBe("scheduling_create_hold");
    expect(calls[0].params).toMatchObject({
      p_account_id: ACCOUNT,
      p_service_id: SERVICE,
      p_staff_id: STAFF,
      p_source: "ai",
      p_idempotency_key: "idem-1",
      p_now: now.toISOString(),
    });
  });

  it("createHold maps slot_taken to Spanish error", async () => {
    const { db } = fakeRpcDb({
      data: [{ ok: false, error_code: "slot_taken" }],
    });
    const result = await createHold(db, {
      accountId: ACCOUNT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      contactId: CONTACT,
      source: "ai",
    });
    expect(result).toEqual({
      ok: false,
      errorCode: "slot_taken",
      error: SCHEDULING_ERROR_MESSAGES.slot_taken,
    });
  });

  it("bookAppointment accepts object or array RPC rows and maps success", async () => {
    const row = {
      ok: true,
      error_code: null,
      appointment_id: APPT,
      status: "confirmed",
      expires_at: null,
      starts_at: "2026-12-15T15:00:00.000Z",
      ends_at: "2026-12-15T16:00:00.000Z",
      timezone: "America/Bogota",
      service_id: SERVICE,
      staff_id: STAFF,
      price_cents: 5000000,
    };
    const { db } = fakeRpcDb({ data: row });
    const result = await bookAppointment(db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: row.starts_at,
      holdId: "hold-1",
      source: "ai",
      notes: "nota operativa",
      idempotencyKey: "idem-book",
    });
    expect(result).toMatchObject({
      ok: true,
      appointmentId: APPT,
      status: "confirmed",
      timezone: "America/Bogota",
      priceCents: 5000000,
    });
  });

  it("bookAppointment maps hold_expired", async () => {
    const { db } = fakeRpcDb({
      data: [{ ok: false, error_code: "hold_expired" }],
    });
    const result = await bookAppointment(db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      holdId: APPT,
      source: "ai",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCode).toBe("hold_expired");
      expect(result.error).toContain("expiró");
    }
  });

  it("rescheduleAppointment and cancelAppointment map results and errors", async () => {
    const rescheduleDb = fakeRpcDb({
      data: [
        {
          ok: true,
          appointment_id: APPT,
          starts_at: "2026-12-16T15:00:00.000Z",
          ends_at: "2026-12-16T16:00:00.000Z",
          staff_id: STAFF,
          timezone: "America/Bogota",
          reschedule_count: 1,
        },
      ],
    });
    const rescheduled = await rescheduleAppointment(rescheduleDb.db, {
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: "2026-12-16T15:00:00.000Z",
      actorType: "ai",
      idempotencyKey: "idem-resched",
    });
    expect(rescheduled).toMatchObject({
      ok: true,
      appointmentId: APPT,
      rescheduleCount: 1,
    });

    const policyDb = fakeRpcDb({
      data: [{ ok: false, error_code: "policy_window" }],
    });
    const blocked = await rescheduleAppointment(policyDb.db, {
      accountId: ACCOUNT,
      appointmentId: APPT,
      startsAt: "2026-12-16T15:00:00.000Z",
      actorType: "ai",
    });
    expect(blocked).toMatchObject({ ok: false, errorCode: "policy_window" });

    const cancelDb = fakeRpcDb({
      data: [
        {
          ok: true,
          appointment_id: APPT,
          status: "cancelled",
          already_cancelled: true,
          cancelled_at: "2026-12-14T15:00:00.000Z",
        },
      ],
    });
    const cancelled = await cancelAppointment(cancelDb.db, {
      accountId: ACCOUNT,
      appointmentId: APPT,
      actorType: "ai",
      reason: "cliente desistió",
    });
    expect(cancelled).toMatchObject({
      ok: true,
      status: "cancelled",
      alreadyCancelled: true,
    });
  });

  it("expireStaleHolds returns the expired count", async () => {
    const { db } = fakeRpcDb({ data: 3 });
    await expect(expireStaleHolds(db, { accountId: ACCOUNT })).resolves.toEqual({
      ok: true,
      expired: 3,
    });
  });
});

describe("bookAppointment — deposit flow", () => {
  const now = new Date("2026-12-14T14:00:00.000Z");
  const depositService = {
    id: SERVICE,
    name: "Consulta",
    price_cents: 5_000_000,
    deposit_required: true,
    deposit_type: "fixed",
    deposit_value: 2_000_000,
  };
  const pendingRow = {
    ok: true,
    error_code: null,
    appointment_id: APPT,
    status: "pending_payment",
    expires_at: "2026-12-14T14:30:00.000Z",
    starts_at: "2026-12-15T15:00:00.000Z",
    ends_at: "2026-12-15T16:00:00.000Z",
    timezone: "America/Bogota",
    service_id: SERVICE,
    staff_id: STAFF,
    price_cents: 5_000_000,
    deposit_amount_cents: 2_000_000,
  };

  function depositDb(args: {
    service?: Record<string, unknown> | null;
    rpcData?: unknown;
    appointmentUpdateResult?: Record<string, unknown> | null;
  } = {}) {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const updates: Array<{ table: string; patch: Record<string, unknown> }> = [];
    const events: Record<string, unknown>[] = [];
    const db = {
      rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
        rpcCalls.push({ fn, params });
        return { data: args.rpcData ?? pendingRow, error: null };
      }),
      from(table: string) {
        if (table === "scheduling_services" && !args.service) {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            }),
          };
        }
        if (table === "scheduling_services") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: args.service ?? depositService,
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "appointments") {
          const builder = {
            update: (patch: Record<string, unknown>) => {
              updates.push({ table, patch });
              return builder;
            },
            eq: () => builder,
            is: () => builder,
            select: () => builder,
            maybeSingle: async () => ({
              data:
                args.appointmentUpdateResult === undefined
                  ? { id: APPT }
                  : args.appointmentUpdateResult,
              error: null,
            }),
          };
          return builder;
        }
        if (table === "appointment_events") {
          return {
            insert: async (row: Record<string, unknown>) => {
              events.push(row);
              return { error: null };
            },
          };
        }
        if (table === "appointment_reminders") {
          return {
            update: () => ({
              eq: () => ({
                eq: () => ({
                  in: async () => ({ error: null }),
                }),
              }),
            }),
          };
        }
        throw new Error(`unexpected table ${table}`);
      },
    };
    return {
      db: db as unknown as SupabaseClient,
      rpcCalls,
      updates,
      events,
    };
  }

  const availableDeps = (createLink: unknown) => ({
    env: { SCHEDULING_DEPOSITS_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
    hasCollectionsModule: async () => true,
    getWompiConnection: async () => ({
      status: "connected" as const,
      hasPrivateKey: true,
    }),
    createLink: createLink as never,
  });

  it("creates pending_payment with link + event and returns deposit snapshot", async () => {
    const fake = depositDb({ service: depositService });
    const createLink = vi.fn(async () => ({
      status: "created" as const,
      id: "99999999-9999-4999-8999-999999999999",
      url: "https://checkout.wompi.co/l/gw-1",
      gatewayLinkId: "gw-1",
      sent: true,
    }));
    const result = await bookAppointment(fake.db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      conversationId: "conv-1",
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      source: "ai",
      idempotencyKey: "idem-dep",
      now,
      depositDeps: availableDeps(createLink),
    });
    expect(result).toMatchObject({
      ok: true,
      appointmentId: APPT,
      status: "pending_payment",
      expiresAt: "2026-12-14T14:30:00.000Z",
      depositAmountCents: 2_000_000,
      depositPaymentLinkId: "99999999-9999-4999-8999-999999999999",
    });
    expect(fake.rpcCalls).toHaveLength(1);
    expect(createLink).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        contactId: CONTACT,
        appointmentId: APPT,
        amountCents: 2_000_000,
        name: "Abono: Consulta",
        sendToChat: true,
        dealId: null,
      }),
    );
    expect(fake.updates.some((u) => "deposit_payment_link_id" in u.patch)).toBe(
      true,
    );
    expect(fake.events.some((e) => e.event_type === "deposit_link_created")).toBe(
      true,
    );
  });

  it("fails closed with deposit_unavailable before RPC when gate is unavailable", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = depositDb({ service: depositService });
    const createLink = vi.fn();
    const result = await bookAppointment(fake.db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      source: "ai",
      now,
      depositDeps: {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasCollectionsModule: async () => true,
        getWompiConnection: async () => ({
          status: "connected",
          hasPrivateKey: true,
        }),
        createLink: createLink as never,
      },
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "deposit_unavailable",
    });
    expect(fake.rpcCalls).toHaveLength(0);
    expect(createLink).not.toHaveBeenCalled();
    expect(fake.updates).toHaveLength(0);
    log.mockRestore();
  });

  it("expires the pending appointment and frees the slot when link creation fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = depositDb({ service: depositService });
    const result = await bookAppointment(fake.db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      source: "ai",
      now,
      depositDeps: {
        env: { SCHEDULING_DEPOSITS_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasCollectionsModule: async () => true,
        getWompiConnection: async () => ({
          status: "connected",
          hasPrivateKey: true,
        }),
        createLink: async () => ({ status: "gateway_error" }),
      },
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "deposit_link_failed",
    });
    const expireUpdate = fake.updates.find(
      (u) => u.patch.status === "expired",
    );
    expect(expireUpdate?.patch).toMatchObject({
      cancel_reason: "deposit_link_failed",
      hold_expires_at: null,
    });
    expect(
      fake.events.some(
        (e) =>
          e.event_type === "expired" &&
          (e.payload as { reason?: string }).reason === "deposit_link_failed",
      ),
    ).toBe(true);
    warn.mockRestore();
  });

  it("uses percentage deposit amount from the RPC snapshot", async () => {
    const percentService = {
      ...depositService,
      deposit_type: "percent",
      deposit_value: 20,
    };
    const fake = depositDb({
      service: percentService,
      rpcData: {
        ...pendingRow,
        deposit_amount_cents: 1_000_000,
      },
    });
    const result = await bookAppointment(fake.db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      serviceId: SERVICE,
      staffId: STAFF,
      startsAt: "2026-12-15T15:00:00.000Z",
      source: "human",
      now,
      depositDeps: {
        env: { SCHEDULING_DEPOSITS_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasCollectionsModule: async () => true,
        getWompiConnection: async () => ({
          status: "connected",
          hasPrivateKey: true,
        }),
        createLink: async () => ({
          status: "replayed" as const,
          id: "99999999-9999-4999-8999-999999999999",
          url: "https://checkout.wompi.co/l/gw-1",
          gatewayLinkId: "gw-1",
          sent: false,
        }),
      },
    });
    expect(result).toMatchObject({
      ok: true,
      status: "pending_payment",
      depositAmountCents: 1_000_000,
    });
  });
});

interface FakeQueryBuilder {
  select: (...args: unknown[]) => FakeQueryBuilder;
  eq: (col: string, val: unknown) => FakeQueryBuilder;
  in: (col: string, val: unknown) => FakeQueryBuilder;
  gte: (col: string, val: unknown) => FakeQueryBuilder;
  order: (...args: unknown[]) => FakeQueryBuilder;
  limit: (n: number) => FakeQueryBuilder;
  then: PromiseLike<{ data: unknown; error: null }>["then"];
}

function fakeQueryDb(tables: Record<string, unknown[]>) {
  const calls: Array<{ table: string; filters: Array<[string, string, unknown]> }> = [];
  const db = {
    from(table: string) {
      const call = { table, filters: [] as Array<[string, string, unknown]> };
      calls.push(call);
      let rows = [...(tables[table] ?? [])];
      const builder: FakeQueryBuilder = {
        select: () => builder,
        eq: (col, val) => {
          call.filters.push(["eq", col, val]);
          rows = rows.filter((r) => (r as Record<string, unknown>)[col] === val);
          return builder;
        },
        in: (col, val) => {
          call.filters.push(["in", col, val]);
          const list = val as unknown[];
          rows = rows.filter((r) => list.includes((r as Record<string, unknown>)[col]));
          return builder;
        },
        gte: (col, val) => {
          call.filters.push(["gte", col, val]);
          rows = rows.filter(
            (r) => String((r as Record<string, unknown>)[col]) >= String(val),
          );
          return builder;
        },
        order: () => builder,
        limit: (n) => {
          rows = rows.slice(0, n);
          return builder;
        },
        then: (onfulfilled, onrejected) =>
          Promise.resolve({ data: rows, error: null }).then(onfulfilled, onrejected),
      };
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

describe("listMyAppointments", () => {
  it("scopes by account+contact, joins catalog and computes policy flags", async () => {
    const now = new Date("2026-12-14T14:00:00.000Z");
    const settings = resolveSchedulingSettings(
      {
        cancellation_window_hours: 2,
        reschedule_window_hours: 2,
        timezone: "America/Bogota",
      },
      ACCOUNT,
    );
    const farConfirmed = {
      id: APPT,
      account_id: ACCOUNT,
      contact_id: CONTACT,
      service_id: SERVICE,
      staff_id: STAFF,
      starts_at: "2026-12-14T20:00:00.000Z",
      ends_at: "2026-12-14T21:00:00.000Z",
      timezone: "America/Bogota",
      status: "confirmed",
      price_cents: 5000000,
      hold_expires_at: null,
    };
    const soonConfirmed = {
      ...farConfirmed,
      id: "66666666-6666-4666-8666-666666666666",
      starts_at: "2026-12-14T15:00:00.000Z",
      ends_at: "2026-12-14T16:00:00.000Z",
    };
    const expiredHold = {
      ...farConfirmed,
      id: "77777777-7777-4777-8777-777777777777",
      status: "held",
      hold_expires_at: "2026-12-14T13:00:00.000Z",
    };
    const { db, calls } = fakeQueryDb({
      appointments: [farConfirmed, soonConfirmed, expiredHold],
      scheduling_services: [
        { id: SERVICE, account_id: ACCOUNT, name: "Corte", duration_min: 60 },
      ],
      scheduling_staff: [{ id: STAFF, account_id: ACCOUNT, name: "Ana" }],
    });

    const result = await listMyAppointments(db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      now,
      settings,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.appointments).toHaveLength(2);
    expect(result.appointments[0]).toMatchObject({
      appointment_id: APPT,
      servicio: "Corte",
      staff_name: "Ana",
      inicio_local: "2026-12-14 15:00",
      timezone: "America/Bogota",
      status: "confirmed",
      duracion_min: 60,
      puede_cancelar: true,
      puede_reagendar: true,
    });
    expect(result.appointments[1]).toMatchObject({
      puede_cancelar: false,
      puede_reagendar: false,
    });

    const contactsQuery = calls.find((c) => c.table === "appointments")!;
    expect(contactsQuery.filters).toEqual(
      expect.arrayContaining([
        ["eq", "account_id", ACCOUNT],
        ["eq", "contact_id", CONTACT],
        ["in", "status", ["held", "pending_payment", "confirmed"]],
      ]),
    );
  });

  it("returns empty list without querying catalog when no appointments", async () => {
    const { db, calls } = fakeQueryDb({ appointments: [] });
    const result = await listMyAppointments(db, {
      accountId: ACCOUNT,
      contactId: CONTACT,
      settings: resolveSchedulingSettings({}, ACCOUNT),
    });
    expect(result).toEqual({ ok: true, appointments: [] });
    expect(calls).toHaveLength(1);
  });
});
