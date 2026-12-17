import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(),
  hasFeature: vi.fn(),
  getCurrentAccount: vi.fn(),
}));

vi.mock("@/lib/feature-flags/server", () => ({
  isFeatureEnabled: h.isFeatureEnabled,
  hasFeature: h.hasFeature,
}));

vi.mock("@/lib/auth/account", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/account")>();
  return { ...actual, getCurrentAccount: h.getCurrentAccount };
});

import { ForbiddenError, UnauthorizedError } from "@/lib/auth/account";

import {
  bankTransferEnabledForAccount,
  receiptReviewEnabledForAccount,
  requireManualPaymentsContext,
  requireReceiptReviewContext,
} from "./gate";

const CTX = {
  supabase: {},
  userId: "user-1",
  accountId: "acc-1",
  role: "admin" as const,
  account: { id: "acc-1", name: "Test" },
};

beforeEach(() => {
  h.isFeatureEnabled.mockReset();
  h.hasFeature.mockReset();
  h.getCurrentAccount.mockReset();
});

describe("bankTransferEnabledForAccount", () => {
  it("is fail-closed when the flag is off and skips the entitlement RPC", async () => {
    h.isFeatureEnabled.mockResolvedValue(false);
    await expect(
      bankTransferEnabledForAccount("acc-1", { userId: "user-1" }),
    ).resolves.toBe(false);
    expect(h.isFeatureEnabled).toHaveBeenCalledWith(
      "payments_bank_transfer_enabled",
      { accountId: "acc-1", userId: "user-1" },
    );
    expect(h.hasFeature).not.toHaveBeenCalled();
  });

  it("requires both flag and feature", async () => {
    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(true);
    await expect(bankTransferEnabledForAccount("acc-1")).resolves.toBe(true);
    expect(h.hasFeature).toHaveBeenCalledWith("acc-1", "payments.bank_transfer");

    h.hasFeature.mockResolvedValue(false);
    await expect(bankTransferEnabledForAccount("acc-1")).resolves.toBe(false);
  });

  it("fails closed on thrown errors and empty account", async () => {
    h.isFeatureEnabled.mockRejectedValue(new Error("boom"));
    await expect(bankTransferEnabledForAccount("acc-1")).resolves.toBe(false);
    await expect(bankTransferEnabledForAccount("")).resolves.toBe(false);
  });

  it("receipt review uses its own flag + feature", async () => {
    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(true);
    await expect(receiptReviewEnabledForAccount("acc-1")).resolves.toBe(true);
    expect(h.isFeatureEnabled).toHaveBeenCalledWith(
      "payments_receipt_review_enabled",
      { accountId: "acc-1" },
    );
    expect(h.hasFeature).toHaveBeenCalledWith("acc-1", "payments.receipt_review");
  });
});

describe("requireManualPaymentsContext", () => {
  it("propagates unauthorized and enforces min role", async () => {
    h.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    await expect(requireManualPaymentsContext("viewer")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );

    h.getCurrentAccount.mockResolvedValue({ ...CTX, role: "agent" });
    await expect(requireManualPaymentsContext("admin")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(h.isFeatureEnabled).not.toHaveBeenCalled();
  });

  it("denies when feature or flag is off", async () => {
    h.getCurrentAccount.mockResolvedValue(CTX);
    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(false);
    await expect(requireManualPaymentsContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    h.isFeatureEnabled.mockResolvedValue(false);
    await expect(requireManualPaymentsContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("returns the account context when role + feature + flag pass", async () => {
    h.getCurrentAccount.mockResolvedValue(CTX);
    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(true);
    await expect(requireManualPaymentsContext("admin")).resolves.toEqual(CTX);
    expect(h.isFeatureEnabled).toHaveBeenCalledWith(
      "payments_bank_transfer_enabled",
      { accountId: "acc-1", userId: "user-1" },
    );
  });
});

describe("requireReceiptReviewContext", () => {
  it("propagates unauthorized and enforces min role", async () => {
    h.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    await expect(requireReceiptReviewContext("viewer")).rejects.toBeInstanceOf(
      UnauthorizedError,
    );

    h.getCurrentAccount.mockResolvedValue({ ...CTX, role: "agent" });
    await expect(requireReceiptReviewContext("admin")).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(h.isFeatureEnabled).not.toHaveBeenCalled();
  });

  it("gates on receipt_review feature + flag and returns ctx when allowed", async () => {
    h.getCurrentAccount.mockResolvedValue(CTX);
    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(false);
    await expect(requireReceiptReviewContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    h.isFeatureEnabled.mockResolvedValue(false);
    h.hasFeature.mockResolvedValue(true);
    await expect(requireReceiptReviewContext("viewer")).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    h.isFeatureEnabled.mockResolvedValue(true);
    h.hasFeature.mockResolvedValue(true);
    await expect(requireReceiptReviewContext("admin")).resolves.toEqual(CTX);
    expect(h.isFeatureEnabled).toHaveBeenCalledWith(
      "payments_receipt_review_enabled",
      { accountId: "acc-1", userId: "user-1" },
    );
    expect(h.hasFeature).toHaveBeenCalledWith("acc-1", "payments.receipt_review");
  });
});
