import { describe, expect, it } from "vitest";

import {
  centsToPriceInput,
  isoToWallClockInput,
  parsePriceInput,
  parseReminderOffsets,
  validatePolicyFields,
  validateRuleRows,
  validateServiceFields,
  validateStaffFields,
  validateTimeOffFields,
  wallClockInputToIso,
  type PolicyFormFields,
  type ServiceFormFields,
} from "./form-helpers";

describe("price and offset helpers", () => {
  it("parses COP prices and empty/invalid values", () => {
    expect(parsePriceInput("")).toEqual({ ok: true, cents: null });
    expect(parsePriceInput("0")).toEqual({ ok: true, cents: 0 });
    expect(parsePriceInput("90.000")).toEqual({ ok: true, cents: 9000000 });
    expect(parsePriceInput("90.000,50")).toEqual({ ok: true, cents: 9000050 });
    expect(parsePriceInput("abc")).toEqual({ ok: false });
    expect(centsToPriceInput(9000000)).toBe("90000");
    expect(centsToPriceInput(null)).toBe("");
  });

  it("parses reminder offsets with bounds", () => {
    expect(parseReminderOffsets("1440, 120")).toEqual([1440, 120]);
    expect(parseReminderOffsets("")).toEqual([]);
    expect(parseReminderOffsets("4")).toBeNull();
    expect(parseReminderOffsets("20161")).toBeNull();
    expect(parseReminderOffsets("1,2,3,4,5,6")).toBeNull();
    expect(parseReminderOffsets("10, abc")).toBeNull();
  });
});

describe("wall-clock conversions", () => {
  it("converts datetime-local values in the business timezone", () => {
    expect(wallClockInputToIso("2026-12-16T09:00", "America/Bogota")).toBe(
      "2026-12-16T14:00:00.000Z",
    );
    expect(isoToWallClockInput("2026-12-16T14:00:00.000Z", "America/Bogota")).toBe(
      "2026-12-16T09:00",
    );
    expect(wallClockInputToIso("bad", "America/Bogota")).toBeNull();
  });
});

describe("form validation", () => {
  const validService: ServiceFormFields = {
    name: "Consulta",
    description: "",
    durationMin: "30",
    bufferBeforeMin: "0",
    bufferAfterMin: "10",
    price: "90000",
    locationMode: "in_person",
    locationText: "",
    depositRequired: false,
    depositType: "fixed",
    depositValue: "",
  };

  it("validates service fields", () => {
    expect(validateServiceFields(validService)).toEqual({
      ok: true,
      priceCents: 9000000,
      depositRequired: false,
      depositType: "fixed",
      depositValue: null,
    });
    const invalid = validateServiceFields({
      ...validService,
      name: "  ",
      durationMin: "2",
      bufferBeforeMin: "-1",
      price: "abc",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors).toEqual(
        expect.arrayContaining(["name", "duration", "buffers", "price"]),
      );
    }
  });

  it("validates staff fields and rule rows", () => {
    expect(
      validateStaffFields({
        name: "Ana",
        title: "",
        timezone: "America/Bogota",
      }),
    ).toEqual({ ok: true });
    expect(
      validateStaffFields({ name: "", title: "", timezone: "Nope/Zone" }).ok,
    ).toBe(false);
    expect(
      validateRuleRows([
        { weekday: 1, start_local: "09:00", end_local: "12:00" },
      ]),
    ).toEqual({ ok: true });
    expect(
      validateRuleRows([
        { weekday: 1, start_local: "12:00", end_local: "09:00" },
      ]).ok,
    ).toBe(false);
  });

  it("validates time-off start/end and reason", () => {
    const ok = validateTimeOffFields(
      {
        staffId: "staff-1",
        kind: "block",
        startsLocal: "2026-12-20T09:00",
        endsLocal: "2026-12-20T12:00",
        reason: "Vacaciones",
      },
      "America/Bogota",
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.startsAt).toBe("2026-12-20T14:00:00.000Z");
    }
    expect(
      validateTimeOffFields(
        {
          staffId: "",
          kind: "block",
          startsLocal: "2026-12-20T12:00",
          endsLocal: "2026-12-20T09:00",
          reason: "",
        },
        "America/Bogota",
      ).ok,
    ).toBe(false);
  });

  it("validates policy fields including timezone and offsets", () => {
    const valid: PolicyFormFields = {
      timezone: "America/Bogota",
      slotIntervalMin: "15",
      minNoticeMin: "60",
      maxFutureDays: "60",
      holdTtlMin: "10",
      depositHoldMin: "30",
      reminderOffsets: "1440, 120",
      reminderTemplateName: "",
      reminderTemplateLanguage: "",
      cancellationWindowHours: "2",
      rescheduleWindowHours: "2",
      cancellationPolicyText: "",
    };
    expect(validatePolicyFields(valid)).toEqual({
      ok: true,
      offsets: [1440, 120],
    });
    const bad = validatePolicyFields({
      ...valid,
      timezone: "Bad/Zone",
      slotIntervalMin: "1",
      minNoticeMin: "-1",
      maxFutureDays: "0",
      holdTtlMin: "99",
      depositHoldMin: "2",
      reminderOffsets: "abc",
      cancellationWindowHours: "200",
      rescheduleWindowHours: "-1",
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toContain("timezone");
      expect(bad.errors).toContain("offsets");
      expect(bad.errors).toContain("slotInterval");
      expect(bad.errors).toContain("depositHold");
    }
  });

  it("validates fixed and percent service deposits", () => {
    const fixed = validateServiceFields({
      ...validService,
      depositRequired: true,
      depositType: "fixed",
      depositValue: "20000",
    });
    expect(fixed).toMatchObject({
      ok: true,
      depositRequired: true,
      depositType: "fixed",
      depositValue: 2000000,
    });
    const percent = validateServiceFields({
      ...validService,
      depositRequired: true,
      depositType: "percent",
      depositValue: "20",
    });
    expect(percent).toMatchObject({
      ok: true,
      depositRequired: true,
      depositType: "percent",
      depositValue: 20,
    });
    const badPercent = validateServiceFields({
      ...validService,
      depositRequired: true,
      depositType: "percent",
      depositValue: "150",
    });
    expect(badPercent.ok).toBe(false);
    if (!badPercent.ok) expect(badPercent.errors).toContain("deposit");
    const noPrice = validateServiceFields({
      ...validService,
      price: "",
      depositRequired: true,
      depositType: "percent",
      depositValue: "10",
    });
    expect(noPrice.ok).toBe(false);
    if (!noPrice.ok) expect(noPrice.errors).toContain("deposit");
    const badFixed = validateServiceFields({
      ...validService,
      depositRequired: true,
      depositType: "fixed",
      depositValue: "0",
    });
    expect(badFixed.ok).toBe(false);
  });
});
