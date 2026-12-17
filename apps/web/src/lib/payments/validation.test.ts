import { describe, expect, it } from "vitest";

import {
  MAX_AMOUNT_CENTS,
  parseManualAmountCents,
  validateBankAccountInput,
  validateManualConcept,
} from "./validation";

const VALID = {
  label: "  Ahorros principal  ",
  bankName: " Bancolombia ",
  accountType: "savings",
  accountNumber: "1234 5678-90",
  idType: "cc",
  idNumber: "1.020.304.050",
  holderName: " Comercio SAS ",
  breBKey: "  @comercio  ",
  isDefault: true,
};

describe("validateBankAccountInput", () => {
  it("normalizes trims and digit-only fields", () => {
    const result = validateBankAccountInput(VALID);
    expect(result).toEqual({
      ok: true,
      value: {
        label: "Ahorros principal",
        bankName: "Bancolombia",
        accountType: "savings",
        accountNumber: "1234567890",
        idType: "cc",
        idNumber: "1020304050",
        holderName: "Comercio SAS",
        breBKey: "@comercio",
        isDefault: true,
      },
    });
  });

  it("empty Bre-B key becomes null", () => {
    const result = validateBankAccountInput({ ...VALID, breBKey: "   " });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.breBKey).toBeNull();
  });

  it.each([
    ["invalid_label", { ...VALID, label: " " }],
    ["invalid_label", { ...VALID, label: "x".repeat(101) }],
    ["invalid_bank_name", { ...VALID, bankName: "" }],
    ["invalid_account_type", { ...VALID, accountType: "crypto" }],
    ["invalid_account_number", { ...VALID, accountNumber: "123" }],
    ["invalid_account_number", { ...VALID, accountNumber: "12ab56" }],
    ["invalid_account_number", { ...VALID, accountNumber: "1".repeat(41) }],
    ["invalid_id_type", { ...VALID, idType: "pp" }],
    ["invalid_id_number", { ...VALID, idNumber: "1234" }],
    ["invalid_id_number", { ...VALID, idNumber: "123456789012345678901" }],
    ["invalid_holder_name", { ...VALID, holderName: "X" }],
    ["invalid_holder_name", { ...VALID, holderName: "x".repeat(151) }],
    ["invalid_bre_b_key", { ...VALID, breBKey: "ab" }],
    ["invalid_bre_b_key", { ...VALID, breBKey: "x".repeat(101) }],
  ])("rejects %s", (code, input) => {
    expect(validateBankAccountInput(input)).toEqual({ ok: false, code });
  });
});

describe("manual payment helpers", () => {
  it("parses positive integer cents including digit strings", () => {
    expect(parseManualAmountCents(5000000)).toBe(5000000);
    expect(parseManualAmountCents("5000000")).toBe(5000000);
    expect(parseManualAmountCents(0)).toBeNull();
    expect(parseManualAmountCents(-1)).toBeNull();
    expect(parseManualAmountCents(10.5)).toBeNull();
    expect(parseManualAmountCents("abc")).toBeNull();
    expect(MAX_AMOUNT_CENTS).toBe(2_147_483_647);
  });

  it("validates concepts 1..100 after trim", () => {
    expect(validateManualConcept("  Abono diciembre ")).toBe("Abono diciembre");
    expect(validateManualConcept("")).toBeNull();
    expect(validateManualConcept("   ")).toBeNull();
    expect(validateManualConcept("x".repeat(101))).toBeNull();
  });
});
