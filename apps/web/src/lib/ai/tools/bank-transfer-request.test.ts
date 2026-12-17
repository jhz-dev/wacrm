import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  bankTransferEnabled: vi.fn(),
  createManualPaymentRequest: vi.fn(),
}));

vi.mock("@/lib/payments/gate", () => ({
  bankTransferEnabledForAccount: h.bankTransferEnabled,
}));

vi.mock("@/lib/payments/manual-payments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payments/manual-payments")>();
  return { ...actual, createManualPaymentRequest: h.createManualPaymentRequest };
});

import { MAX_AMOUNT_CENTS } from "@/lib/payments/validation";

import {
  BANK_TRANSFER_REQUEST_TOOL,
  deriveBankTransferRequestId,
  executeCreateBankTransferRequest,
  type BankTransferRequestToolDeps,
} from "./bank-transfer-request";

const DEPS: BankTransferRequestToolDeps = {
  db: { from: vi.fn() } as never,
  accountId: "acc-1",
  conversationId: "conv-1",
  contactId: "contact-1",
  senderUserId: "user-owner",
  inboundMessageId: "wamid.inbound-1",
};

const CREATED_REQUEST = {
  status: "created" as const,
  request: { id: "req-1" },
  sent: true,
  instructionsText: "Hola...",
};

beforeEach(() => {
  h.bankTransferEnabled.mockReset();
  h.createManualPaymentRequest.mockReset();
  h.bankTransferEnabled.mockResolvedValue(true);
  h.createManualPaymentRequest.mockResolvedValue(CREATED_REQUEST);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("BANK_TRANSFER_REQUEST_TOOL definition", () => {
  it("exposes the minimal schema", () => {
    expect(BANK_TRANSFER_REQUEST_TOOL.name).toBe("create_bank_transfer_request");
    expect(BANK_TRANSFER_REQUEST_TOOL.parameters.type).toBe("object");
    expect(BANK_TRANSFER_REQUEST_TOOL.parameters.properties.amount_cents).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: MAX_AMOUNT_CENTS,
    });
    expect(BANK_TRANSFER_REQUEST_TOOL.parameters.required).toEqual(["amount_cents"]);
    expect(BANK_TRANSFER_REQUEST_TOOL.parameters.properties.name).toBeDefined();
  });
});

describe("executeCreateBankTransferRequest — gating + validation", () => {
  it("rejects unknown tool names", async () => {
    const res = await executeCreateBankTransferRequest(DEPS, "other_tool", {
      amount_cents: 5000,
    });
    expect(res).toMatchObject({ ok: false });
    expect(h.createManualPaymentRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", {}],
    ["zero", { amount_cents: 0 }],
    ["negative", { amount_cents: -100 }],
    ["decimal", { amount_cents: 10.5 }],
    ["too large", { amount_cents: MAX_AMOUNT_CENTS + 1 }],
    ["not numeric", { amount_cents: "abc" }],
  ])("rejects invalid amount (%s) without touching the core", async (_label, args) => {
    const res = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      args,
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/monto/i);
    expect(h.createManualPaymentRequest).not.toHaveBeenCalled();
  });

  it("accepts digit strings and fails closed when gate is off or throws", async () => {
    h.bankTransferEnabled.mockResolvedValueOnce(false);
    const denied = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: "5000" },
    );
    expect(denied).toMatchObject({ ok: false });
    expect(String((denied as { error: string }).error)).toMatch(/no está habilitada/i);
    expect(h.createManualPaymentRequest).not.toHaveBeenCalled();

    h.bankTransferEnabled.mockRejectedValueOnce(new Error("db down"));
    const thrown = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(thrown).toMatchObject({ ok: false });
    expect(h.createManualPaymentRequest).not.toHaveBeenCalled();
  });

  it("checks flag+feature server-side with account/user context", async () => {
    await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(h.bankTransferEnabled).toHaveBeenCalledWith("acc-1", {
      userId: "user-owner",
    });
  });

  it("stops when a newer inbound arrived", async () => {
    const res = await executeCreateBankTransferRequest(
      { ...DEPS, hasNewerInbound: async () => true },
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(res).toMatchObject({ ok: false });
    expect(h.createManualPaymentRequest).not.toHaveBeenCalled();
  });
});

describe("executeCreateBankTransferRequest — core wiring + results", () => {
  it("calls createManualPaymentRequest with sendToChat=true and default account, deterministic requestId", async () => {
    const res = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000, name: "  Abono diciembre  " },
    );
    expect(res).toEqual({
      ok: true,
      request_id: "req-1",
      monto: expect.stringContaining("50"),
      enviado_al_chat: true,
    });
    expect(h.createManualPaymentRequest).toHaveBeenCalledWith({
      db: DEPS.db,
      accountId: "acc-1",
      userId: "user-owner",
      contactId: "contact-1",
      conversationId: "conv-1",
      amountCents: 5000,
      concept: "Abono diciembre",
      requestId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      ),
      sendToChat: true,
    });
  });

  it("uses a default concept when name is omitted and derives stable requestIds per turn/args", async () => {
    await executeCreateBankTransferRequest(DEPS, "create_bank_transfer_request", {
      amount_cents: 5000,
    });
    const call = h.createManualPaymentRequest.mock.calls[0][0] as {
      concept: string;
      requestId: string;
    };
    expect(call.concept).toBe("Pago por transferencia");
    expect(call.requestId).toBe(
      deriveBankTransferRequestId(DEPS, {
        contactId: "contact-1",
        amountCents: 5000,
        name: "Pago por transferencia",
      }),
    );
    const same = deriveBankTransferRequestId(DEPS, {
      contactId: "contact-1",
      amountCents: 5000,
      name: "Pago por transferencia",
    });
    const differentAmount = deriveBankTransferRequestId(DEPS, {
      contactId: "contact-1",
      amountCents: 6000,
      name: "Pago por transferencia",
    });
    expect(call.requestId).toBe(same);
    expect(differentAmount).not.toBe(call.requestId);
  });

  it("replay returns ok with sent state; send failure maps enviado_al_chat:false", async () => {
    h.createManualPaymentRequest.mockResolvedValueOnce({
      ...CREATED_REQUEST,
      status: "replayed",
      sent: false,
    });
    const res = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(res).toEqual({
      ok: true,
      request_id: "req-1",
      monto: expect.stringContaining("50"),
      enviado_al_chat: false,
    });
  });

  it("maps config_required to an ES error without failing", async () => {
    h.createManualPaymentRequest.mockResolvedValueOnce({
      status: "config_required",
    });
    const res = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(res).toMatchObject({ ok: false });
    expect(String((res as { error: string }).error)).toMatch(/cuenta bancaria/i);
  });

  it.each([
    "contact_not_found",
    "conversation_not_found",
    "deal_not_found",
    "bank_account_not_found",
    "save_failed",
    "invalid_amount",
    "amount_too_large",
    "invalid_concept",
    "invalid_request_id",
  ])("maps %s failure to {ok:false}", async (status) => {
    h.createManualPaymentRequest.mockResolvedValueOnce({ status });
    const res = await executeCreateBankTransferRequest(
      DEPS,
      "create_bank_transfer_request",
      { amount_cents: 5000 },
    );
    expect(res).toMatchObject({ ok: false });
    expect(typeof (res as { error: string }).error).toBe("string");
  });
});
