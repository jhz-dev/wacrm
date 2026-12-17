import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeTables } from "@/lib/flows/fake-db.test-helper";

const h = vi.hoisted(() => ({
  send: vi.fn(),
}));

vi.mock("@/lib/whatsapp/send-message", () => ({
  sendMessageToConversation: h.send,
}));

import {
  buildManualPaymentInstructionsEs,
  cancelManualRequest,
  createManualPaymentRequest,
  getManualRequest,
  listManualRequests,
  MAX_AMOUNT_CENTS,
} from "./manual-payments";

const ACCOUNT_A = "acc-a";
const ACCOUNT_B = "acc-b";
const CONTACT_A = "c-a";
const CONTACT_B = "c-b";
const CONV_A = "conv-a";
const CONV_B = "conv-b";
const DEAL_A = "deal-a";
const DEAL_B = "deal-b";
const BANK_A = "bank-a";
const BANK_B = "bank-b";
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";

function bankRow(overrides: Record<string, unknown> = {}) {
  return {
    id: BANK_A,
    account_id: ACCOUNT_A,
    label: "Ahorros principal",
    bank_name: "Bancolombia",
    account_type: "savings",
    account_number: "1234567890",
    id_type: "cc",
    id_number: "1020304050",
    holder_name: "Comercio SAS",
    bre_b_key: "bre-b-a",
    is_default: true,
    created_by_user_id: "user-1",
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setup(
  overrides: Partial<FakeTables> = {},
): { db: SupabaseClient; tables: FakeTables } {
  const tables: FakeTables = {
    contacts: [
      { id: CONTACT_A, account_id: ACCOUNT_A },
      { id: CONTACT_B, account_id: ACCOUNT_B },
    ],
    deals: [
      { id: DEAL_A, account_id: ACCOUNT_A, contact_id: CONTACT_A },
      { id: DEAL_B, account_id: ACCOUNT_B, contact_id: CONTACT_B },
    ],
    conversations: [
      { id: CONV_A, account_id: ACCOUNT_A, contact_id: CONTACT_A },
      { id: CONV_B, account_id: ACCOUNT_B, contact_id: CONTACT_B },
    ],
    account_bank_accounts: [bankRow()],
    manual_payment_requests: [],
    ...overrides,
  };
  return { db: createFakeDb(tables) as unknown as SupabaseClient, tables };
}

const BASE_ARGS = {
  accountId: ACCOUNT_A,
  userId: "user-1",
  contactId: CONTACT_A,
  conversationId: CONV_A,
  amountCents: 5_000_000,
  concept: "Abono de diciembre",
};

beforeEach(() => {
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: "m-1", whatsappMessageId: "wamid-1" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("buildManualPaymentInstructionsEs", () => {
  it("includes COP amount, concept, bank/account/holder/ID and optional Bre-B", () => {
    const text = buildManualPaymentInstructionsEs({
      amountCents: 5_000_000,
      concept: "Abono de diciembre",
      bank: {
        bankAccountId: BANK_A,
        label: "Ahorros principal",
        bankName: "Bancolombia",
        accountType: "savings",
        accountNumber: "1234567890",
        idType: "cc",
        idNumber: "1020304050",
        holderName: "Comercio SAS",
        breBKey: "bre-b-a",
      },
    });
    expect(text).toContain("50.000");
    expect(text).toContain("Abono de diciembre");
    expect(text).toContain("Bancolombia");
    expect(text).toContain("Ahorros");
    expect(text).toContain("1234567890");
    expect(text).toContain("Comercio SAS");
    expect(text).toContain("Cédula 1020304050");
    expect(text).toContain("Llave Bre-B: bre-b-a");
    expect(text).toMatch(/comprobante/i);

    const noBreB = buildManualPaymentInstructionsEs({
      amountCents: 100,
      concept: "Test",
      bank: {
        bankAccountId: BANK_A,
        label: "X",
        bankName: "Banco",
        accountType: "checking",
        accountNumber: "1234",
        idType: "nit",
        idNumber: "900123456",
        holderName: "Empresa",
        breBKey: null,
      },
    });
    expect(noBreB).not.toContain("Bre-B");
    expect(noBreB).toContain("Corriente");
    expect(noBreB).toContain("NIT 900123456");
  });
});

describe("createManualPaymentRequest", () => {
  it("validates amount, concept and requestId defensively", async () => {
    const { db } = setup();
    expect(
      await createManualPaymentRequest({ ...BASE_ARGS, db, amountCents: 0 }),
    ).toEqual({ status: "invalid_amount" });
    expect(
      await createManualPaymentRequest({ ...BASE_ARGS, db, amountCents: 12.5 }),
    ).toEqual({ status: "invalid_amount" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        amountCents: MAX_AMOUNT_CENTS + 1,
      }),
    ).toEqual({ status: "amount_too_large" });
    expect(
      await createManualPaymentRequest({ ...BASE_ARGS, db, concept: "   " }),
    ).toEqual({ status: "invalid_concept" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        concept: "x".repeat(101),
      }),
    ).toEqual({ status: "invalid_concept" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        requestId: "not-a-uuid",
      }),
    ).toEqual({ status: "invalid_request_id" });
  });

  it("requires at least one bank account configured", async () => {
    const { db } = setup({ account_bank_accounts: [] });
    const result = await createManualPaymentRequest({ ...BASE_ARGS, db });
    expect(result).toEqual({ status: "config_required" });
  });

  it("creates a pending request with snapshot, sends instructions and marks sent_at", async () => {
    const { db, tables } = setup();
    const result = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      dealId: DEAL_A,
      sendToChat: true,
    });
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.sent).toBe(true);
    expect(result.request).toMatchObject({
      accountId: ACCOUNT_A,
      contactId: CONTACT_A,
      conversationId: CONV_A,
      dealId: DEAL_A,
      bankAccountId: BANK_A,
      amountCents: 5_000_000,
      currency: "COP",
      concept: "Abono de diciembre",
      status: "pending",
      createdByUserId: "user-1",
    });
    expect(result.request.bankAccountSnapshot).toMatchObject({
      bankAccountId: BANK_A,
      bankName: "Bancolombia",
      accountNumber: "1234567890",
      holderName: "Comercio SAS",
      breBKey: "bre-b-a",
    });
    expect(result.request.sentAt).toBeTruthy();
    expect(result.instructionsText).toContain("1234567890");
    expect(tables.manual_payment_requests).toHaveLength(1);
    expect(tables.manual_payment_requests[0].sent_at).toBeTruthy();
    expect(tables.manual_payment_requests[0].expires_at).toBeTruthy();

    expect(h.send).toHaveBeenCalledWith(db, ACCOUNT_A, {
      conversationId: CONV_A,
      messageType: "text",
      contentText: result.instructionsText,
      senderId: "user-1",
    });
  });

  it("resolves the contact conversation when none is provided and never creates chats", async () => {
    const { db } = setup();
    const result = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      conversationId: null,
      sendToChat: true,
    });
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.request.conversationId).toBe(CONV_A);
    expect(h.send).toHaveBeenCalledTimes(1);

    h.send.mockClear();
    const noConv = setup({ conversations: [] });
    const createdNoConv = await createManualPaymentRequest({
      ...BASE_ARGS,
      db: noConv.db,
      conversationId: null,
      sendToChat: true,
    });
    expect(createdNoConv.status).toBe("created");
    if (createdNoConv.status !== "created") return;
    expect(createdNoConv.sent).toBe(false);
    expect(createdNoConv.request.conversationId).toBeNull();
    expect(h.send).not.toHaveBeenCalled();
  });

  it("keeps the request when the WhatsApp send fails (sent:false)", async () => {
    const { db, tables } = setup();
    h.send.mockRejectedValueOnce(new Error("meta down"));
    const result = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      sendToChat: true,
    });
    expect(result.status).toBe("created");
    if (result.status !== "created") return;
    expect(result.sent).toBe(false);
    expect(result.request.sentAt).toBeNull();
    expect(result.instructionsText).toContain("Bancolombia");
    expect(tables.manual_payment_requests).toHaveLength(1);
    expect(tables.manual_payment_requests[0].sent_at).toBeNull();
  });

  it("replays by (account_id, request_id) without resending or duplicating", async () => {
    const { db, tables } = setup();
    const first = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      requestId: REQUEST_ID,
      sendToChat: true,
    });
    expect(first.status).toBe("created");
    const second = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      requestId: REQUEST_ID,
      sendToChat: true,
    });
    expect(second.status).toBe("replayed");
    if (first.status !== "created" || second.status !== "replayed") return;
    expect(second.request.id).toBe(first.request.id);
    expect(second.sent).toBe(true);
    expect(second.instructionsText).toBe(first.instructionsText);
    expect(tables.manual_payment_requests).toHaveLength(1);
    expect(h.send).toHaveBeenCalledTimes(1);

    // Snapshot survives later bank account edits/delete.
    tables.account_bank_accounts[0].bank_name = "Otro banco";
    const third = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      requestId: REQUEST_ID,
      sendToChat: true,
    });
    expect(third.status).toBe("replayed");
    if (third.status !== "replayed") return;
    expect(third.instructionsText).toContain("Bancolombia");
  });

  it("enforces tenancy for contact, deal and conversation", async () => {
    const { db } = setup();
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        contactId: CONTACT_B,
      }),
    ).toEqual({ status: "contact_not_found" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        dealId: DEAL_B,
      }),
    ).toEqual({ status: "deal_not_found" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        conversationId: CONV_B,
      }),
    ).toEqual({ status: "conversation_not_found" });
    expect(
      await createManualPaymentRequest({
        ...BASE_ARGS,
        db,
        bankAccountId: BANK_B,
      }),
    ).toEqual({ status: "bank_account_not_found" });
  });

  it("explicit bankAccountId must belong to the account; otherwise default/oldest is used", async () => {
    const { db } = setup({
      account_bank_accounts: [
        bankRow({ id: "bank-old", label: "Old", is_default: false, created_at: "2026-12-01T00:00:00.000Z" }),
        bankRow({ id: BANK_A, label: "Default", is_default: true, created_at: "2026-12-02T00:00:00.000Z" }),
        bankRow({ id: BANK_B, account_id: ACCOUNT_B, label: "Other", is_default: true }),
      ],
    });
    const explicit = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      bankAccountId: "bank-old",
    });
    expect(explicit.status).toBe("created");
    if (explicit.status === "created") {
      expect(explicit.request.bankAccountId).toBe("bank-old");
      expect(explicit.request.bankAccountSnapshot.label).toBe("Old");
    }
    const fallback = await createManualPaymentRequest({ ...BASE_ARGS, db });
    expect(fallback.status).toBe("created");
    if (fallback.status === "created") {
      expect(fallback.request.bankAccountId).toBe(BANK_A);
    }
  });
});

describe("list/get/cancel manual requests", () => {
  it("lists filtered by account/contact/conversation/status, newest first and scoped", async () => {
    const { db } = setup();
    const first = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      concept: "Primero",
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await createManualPaymentRequest({
      ...BASE_ARGS,
      db,
      concept: "Segundo",
    });
    expect(first.status).toBe("created");
    expect(second.status).toBe("created");
    const listed = await listManualRequests(db, {
      accountId: ACCOUNT_A,
      contactId: CONTACT_A,
    });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.requests.map((r) => r.concept)).toEqual(["Segundo", "Primero"]);

    const otherAccount = await listManualRequests(db, { accountId: ACCOUNT_B });
    expect(otherAccount.ok && otherAccount.requests).toEqual([]);

    const pending = await listManualRequests(db, {
      accountId: ACCOUNT_A,
      status: "confirmed",
    });
    expect(pending.ok && pending.requests).toEqual([]);
  });

  it("gets by account scope and cancels only pending requests", async () => {
    const { db } = setup();
    const created = await createManualPaymentRequest({ ...BASE_ARGS, db });
    expect(created.status).toBe("created");
    if (created.status !== "created") return;
    const id = created.request.id;

    const own = await getManualRequest(db, ACCOUNT_A, id);
    expect(own.ok && own.request?.id).toBe(id);
    const foreign = await getManualRequest(db, ACCOUNT_B, id);
    expect(foreign).toEqual({ ok: true, request: null });

    const cancelForeign = await cancelManualRequest(db, {
      accountId: ACCOUNT_B,
      id,
    });
    expect(cancelForeign).toEqual({ ok: false, status: "not_found" });

    const cancelled = await cancelManualRequest(db, {
      accountId: ACCOUNT_A,
      id,
    });
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.request.status).toBe("cancelled");
    expect(cancelled.request.cancelledAt).toBeTruthy();

    const again = await cancelManualRequest(db, {
      accountId: ACCOUNT_A,
      id,
    });
    expect(again).toEqual({ ok: false, status: "invalid_status" });
  });
});
