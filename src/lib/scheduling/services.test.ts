import { describe, expect, it } from "vitest";

import { validateServiceInput } from "./services";
import { validateSchedulingSettings } from "./settings";

const base = {
  name: "Consulta",
  duration_min: 30,
  price_cents: 5_000_000,
};

describe("validateServiceInput — deposit rules", () => {
  it("accepts fixed and percent deposits and normalizes disabled deposits", () => {
    const fixed = validateServiceInput({
      ...base,
      deposit_required: true,
      deposit_type: "fixed",
      deposit_value: 2_000_000,
    });
    expect(fixed).toMatchObject({
      ok: true,
      value: {
        deposit_required: true,
        deposit_type: "fixed",
        deposit_value: 2_000_000,
      },
    });
    const percent = validateServiceInput({
      ...base,
      deposit_required: true,
      deposit_type: "percent",
      deposit_value: 20,
    });
    expect(percent).toMatchObject({
      ok: true,
      value: {
        deposit_required: true,
        deposit_type: "percent",
        deposit_value: 20,
      },
    });
    const disabled = validateServiceInput({
      ...base,
      deposit_required: false,
      deposit_type: "fixed",
      deposit_value: 2_000_000,
    });
    expect(disabled).toMatchObject({
      ok: true,
      value: { deposit_required: false, deposit_value: null },
    });
  });

  it("rejects invalid deposit rules fail-closed", () => {
    const noValue = validateServiceInput({
      ...base,
      deposit_required: true,
      deposit_type: "fixed",
      deposit_value: null,
    });
    expect(noValue.ok).toBe(false);
    const badType = validateServiceInput({
      ...base,
      deposit_required: true,
      deposit_type: "bogus" as never,
      deposit_value: 100,
    });
    expect(badType.ok).toBe(false);
    const badPercent = validateServiceInput({
      ...base,
      deposit_required: true,
      deposit_type: "percent",
      deposit_value: 101,
    });
    expect(badPercent.ok).toBe(false);
    const noPrice = validateServiceInput({
      ...base,
      price_cents: null,
      deposit_required: true,
      deposit_type: "percent",
      deposit_value: 20,
    });
    expect(noPrice.ok).toBe(false);
  });
});

describe("validateSchedulingSettings — deposit hold", () => {
  it("defaults to 30 minutes and enforces 5..1440", () => {
    expect(validateSchedulingSettings({})).toMatchObject({
      ok: true,
      value: { deposit_hold_minutes: 30 },
    });
    expect(
      validateSchedulingSettings({ deposit_hold_minutes: 5 }).ok,
    ).toBe(true);
    expect(
      validateSchedulingSettings({ deposit_hold_minutes: 1440 }).ok,
    ).toBe(true);
    expect(
      validateSchedulingSettings({ deposit_hold_minutes: 4 }).ok,
    ).toBe(false);
    expect(
      validateSchedulingSettings({ deposit_hold_minutes: 1441 }).ok,
    ).toBe(false);
  });
});
