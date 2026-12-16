/**
 * createCollectionLink × recordatorios de cobranza (T3B.5 FIX 1).
 *
 * El wiring productivo: tras crear el link EXITOSAMENTE, si el deal
 * asociado tiene expected_close_date (DATE 'YYYY-MM-DD'), se llama
 * scheduleCollectionReminders best-effort con el CLIENTE SERVICE-ROLE
 * del engine de automations (automation_pending_executions no tiene
 * políticas RLS de usuario — migration 006 — así que el cliente SSR de
 * la ruta no puede escribir ahí).
 *
 * Invariantes:
 *  - link creado + deal con fecha → pendings programados.
 *  - sin deal / sin fecha / link fallido → nada programado.
 *  - scheduling lanzando → el link IGUAL se crea (fail silencioso + log).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

const mocks = vi.hoisted(() => ({
  secrets: null as unknown,
  throwGateway: null as Error | null,
  adminDb: null as unknown,
  scheduleCalls: [] as Array<Record<string, unknown>>,
  // null → delega al scheduleCollectionReminders real (con now inyectado).
  scheduleImpl: null as null | ((input: unknown) => Promise<unknown>),
  realSchedule: null as null | ((input: unknown) => Promise<unknown>),
}));

vi.mock("./reminders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./reminders")>();
  mocks.realSchedule = actual.scheduleCollectionReminders as never;
  return {
    ...actual,
    scheduleCollectionReminders: async (input: Record<string, unknown>) => {
      mocks.scheduleCalls.push(input);
      if (mocks.scheduleImpl) return mocks.scheduleImpl(input);
      return actual.scheduleCollectionReminders({
        ...input,
        now: new Date("2026-12-01T12:00:00.000Z"),
      } as never);
    },
  };
});

vi.mock("@/lib/automations/admin-client", () => ({
  supabaseAdmin: () => mocks.adminDb,
}));

vi.mock("@/lib/wompi/byoa-config", () => ({
  getWompiSecrets: async () => mocks.secrets,
}));

vi.mock("@/lib/wompi/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wompi/client")>();
  return {
    ...actual,
    createWompiClient: () => ({
      createPaymentLink: async () => {
        if (mocks.throwGateway) throw mocks.throwGateway;
        return { id: "gl-9" };
      },
    }),
  };
});

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: vi.fn(),
}));

import { WompiApiError } from "@/lib/wompi/client";
import { sendMessageToConversation } from "@/lib/whatsapp/send-message";

import { createCollectionLink } from "./payment-links";

const ACCOUNT = "acct-1";
const CONTACT = "contact-1";

function dealRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "deal-1",
    account_id: ACCOUNT,
    user_id: "user-1",
    contact_id: CONTACT,
    conversation_id: "conv-1",
    title: "Asesoria diciembre",
    status: "open",
    expected_close_date: "2026-12-15",
    ...overrides,
  };
}

function setup(deal: Record<string, unknown> | null = dealRow()) {
  const tables: FakeTables = {
    contacts: [{ id: CONTACT, account_id: ACCOUNT }] as never[],
    deals: (deal ? [deal] : []) as never[],
    conversations: [],
    payment_links: [],
    automations: [],
    automation_steps: [],
    automation_pending_executions: [],
  };
  const db = createFakeDb(tables);
  mocks.adminDb = db; // mismo fake: el service-role y el caller comparten tablas
  return { db: db as never, tables };
}

const baseArgs = {
  accountId: ACCOUNT,
  contactId: CONTACT,
  dealId: "deal-1",
  amountCents: 5_000_00,
  name: "Abono diciembre",
};

const rows = (tables: FakeTables, name: string): Array<Record<string, unknown>> =>
  tables[name] ?? [];

beforeEach(() => {
  mocks.secrets = {
    status: "connected",
    privateKey: "priv_test",
    publicKey: "pub_test_x",
  };
  mocks.throwGateway = null;
  mocks.scheduleCalls = [];
  mocks.scheduleImpl = null;
  vi.mocked(sendMessageToConversation).mockReset();
  vi.mocked(sendMessageToConversation).mockResolvedValue({
    messageId: "m-1",
    whatsappMessageId: "wamid-1",
  });
});

describe("createCollectionLink → scheduleCollectionReminders", () => {
  it("link creado + deal con expected_close_date → recordatorios programados (vía service-role)", async () => {
    const { db, tables } = setup();

    const res = await createCollectionLink({ ...baseArgs, db });

    expect(res.status).toBe("created");
    expect(mocks.scheduleCalls).toHaveLength(1);
    expect(mocks.scheduleCalls[0]).toMatchObject({
      accountId: ACCOUNT,
      dealId: "deal-1",
      dueDate: "2026-12-15",
    });
    // El scheduling corre con el cliente admin del engine, no con el db
    // del caller (RLS: pending executions es service-role only).
    expect(mocks.scheduleCalls[0]!.db).toBe(mocks.adminDb);
    // Helper real contra el fake-db: la secuencia completa quedó escrita.
    expect(rows(tables, "automations")).toHaveLength(3);
    expect(rows(tables, "automation_steps")).toHaveLength(3);
    const pendings = rows(tables, "automation_pending_executions");
    expect(pendings).toHaveLength(3);
    expect(pendings.map((p) => p.run_at)).toEqual([
      "2026-12-14T14:00:00.000Z", // -2d cae domingo → lunes 09:00 Bogotá
      "2026-12-16T14:00:00.000Z",
      "2026-12-18T14:00:00.000Z",
    ]);
  });

  it("deal SIN expected_close_date → link creado, nada programado", async () => {
    const { db, tables } = setup(dealRow({ expected_close_date: null }));

    const res = await createCollectionLink({ ...baseArgs, db });

    expect(res.status).toBe("created");
    expect(mocks.scheduleCalls).toHaveLength(0);
    expect(rows(tables, "automations")).toHaveLength(0);
    expect(rows(tables, "automation_pending_executions")).toHaveLength(0);
  });

  it("sin dealId → link creado, nada programado", async () => {
    const { db, tables } = setup(null);

    const res = await createCollectionLink({ ...baseArgs, dealId: null, db });

    expect(res.status).toBe("created");
    expect(mocks.scheduleCalls).toHaveLength(0);
    expect(rows(tables, "automations")).toHaveLength(0);
  });

  it("scheduleCollectionReminders LANZA → el link igual se crea (best-effort, fail silencioso)", async () => {
    const { db, tables } = setup();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.scheduleImpl = async () => {
      throw new Error("boom");
    };

    const res = await createCollectionLink({ ...baseArgs, db });

    expect(res.status).toBe("created");
    expect(rows(tables, "payment_links")).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("gateway error → link NO creado y nada programado (el wiring es post-éxito)", async () => {
    const { db, tables } = setup();
    mocks.throwGateway = new WompiApiError(422, { error: "bad amount" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await createCollectionLink({ ...baseArgs, db });

    expect(res).toEqual({ status: "gateway_error" });
    expect(mocks.scheduleCalls).toHaveLength(0);
    expect(rows(tables, "automations")).toHaveLength(0);
    errorSpy.mockRestore();
  });

  it("replay por idempotencia → no re-programa recordatorios", async () => {
    const { db, tables } = setup();
    const requestId = "11111111-2222-3333-4444-555555555555";
    tables.payment_links.push({
      account_id: ACCOUNT,
      request_id: requestId,
      gateway_link_id: "gl-previo",
      sent_at: "2026-12-01T00:00:00Z",
    } as never);

    const res = await createCollectionLink({ ...baseArgs, requestId, db });

    expect(res.status).toBe("replayed");
    expect(mocks.scheduleCalls).toHaveLength(0);
  });
});

describe("createCollectionLink → appointment deposits (S6)", () => {
  const APPOINTMENT = "77777777-7777-4777-8777-777777777777";

  it("persists appointment_id, leaves deal_id null and skips deal reminders", async () => {
    const { db, tables } = setup(null);
    tables.appointments = [
      { id: APPOINTMENT, account_id: ACCOUNT, contact_id: CONTACT },
    ] as never[];
    const res = await createCollectionLink({
      db,
      accountId: ACCOUNT,
      contactId: CONTACT,
      appointmentId: APPOINTMENT,
      amountCents: 2_000_000,
      name: "Abono: Consulta",
      requestId: "22222222-3333-4444-8555-666666666666",
    });
    expect(res.status).toBe("created");
    expect(rows(tables, "payment_links")[0]).toMatchObject({
      appointment_id: APPOINTMENT,
      deal_id: null,
      request_id: "22222222-3333-4444-8555-666666666666",
    });
    expect(mocks.scheduleCalls).toHaveLength(0);
  });

  it("rejects an appointment from another account/contact without calling Wompi", async () => {
    const { db, tables } = setup(null);
    tables.appointments = [
      {
        id: APPOINTMENT,
        account_id: ACCOUNT,
        contact_id: "other-contact",
      },
    ] as never[];
    const res = await createCollectionLink({
      db,
      accountId: ACCOUNT,
      contactId: CONTACT,
      appointmentId: APPOINTMENT,
      amountCents: 2_000_000,
      name: "Abono: Consulta",
    });
    expect(res).toEqual({ status: "appointment_not_found" });
    expect(rows(tables, "payment_links")).toHaveLength(0);
    const invalid = await createCollectionLink({
      db,
      accountId: ACCOUNT,
      contactId: CONTACT,
      appointmentId: "not-a-uuid",
      amountCents: 2_000_000,
      name: "Abono: Consulta",
    });
    expect(invalid).toEqual({ status: "invalid_request_id" });
  });
});

describe("createCollectionLink — conversation over-limit send gate", () => {
  it("chat send to the conversation does not pass a quota bypass", async () => {
    const { db, tables } = setup();
    tables.conversations.push({
      id: "conv-1",
      account_id: ACCOUNT,
      contact_id: CONTACT,
    });
    const res = await createCollectionLink({
      ...baseArgs,
      db,
      conversationId: "conv-1",
      sendToChat: true,
    });

    expect(res.status).toBe("created");
    expect(sendMessageToConversation).toHaveBeenCalledTimes(1);
    const params = vi.mocked(sendMessageToConversation).mock.calls[0]?.[2] as
      unknown as Record<string, unknown> | undefined;
    expect(params).not.toHaveProperty("bypassConversationQuota");
    expect((res as { sent?: boolean }).sent).toBe(true);
  });

  it("keeps the created link with sent=false when the send core blocks on quota", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, tables } = setup();
    tables.conversations.push({
      id: "conv-1",
      account_id: ACCOUNT,
      contact_id: CONTACT,
    });
    vi.mocked(sendMessageToConversation).mockRejectedValueOnce(
      Object.assign(new Error("conversation limit reached"), {
        code: "conversation_quota_exceeded",
      }),
    );

    const res = await createCollectionLink({
      ...baseArgs,
      db,
      conversationId: "conv-1",
      sendToChat: true,
    });

    expect(res.status).toBe("created");
    expect((res as { sent?: boolean }).sent).toBe(false);
    expect(rows(tables, "payment_links")).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
