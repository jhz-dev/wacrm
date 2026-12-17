import { describe, expect, it } from "vitest";

import { computeAvailability } from "./availability";
import { resolveSchedulingSettings } from "./settings";
import type {
  AvailabilityAppointment,
  AvailabilityStaffInput,
  ComputeAvailabilityInput,
  SchedulingAvailabilityRule,
  SchedulingService,
  SchedulingTimeOff,
} from "./types";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const STAFF_A = "22222222-2222-4222-8222-222222222222";
const STAFF_B = "33333333-3333-4333-8333-333333333333";

const MONDAY_2026_12_14 = "2026-12-14";

function settings(overrides: Record<string, unknown> = {}) {
  return resolveSchedulingSettings(
    {
      slot_interval_min: 30,
      min_notice_min: 60,
      max_future_days: 60,
      ...overrides,
    },
    ACCOUNT,
  );
}

function service(overrides: Partial<SchedulingService> = {}) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    duration_min: 60,
    buffer_before_min: 0,
    buffer_after_min: 0,
    capacity: 1,
    active: true,
    ...overrides,
  };
}

function staff(overrides: Partial<AvailabilityStaffInput> = {}): AvailabilityStaffInput {
  return {
    id: STAFF_A,
    name: "Ana",
    timezone: "America/Bogota",
    active: true,
    ...overrides,
  };
}

function rule(overrides: Partial<SchedulingAvailabilityRule> = {}) {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    account_id: ACCOUNT,
    staff_id: STAFF_A,
    weekday: 1,
    start_local: "09:00",
    end_local: "12:00",
    valid_from: null,
    valid_to: null,
    ...overrides,
  };
}

function baseInput(
  overrides: Partial<ComputeAvailabilityInput> = {},
): ComputeAvailabilityInput {
  return {
    service: service(),
    staff: [staff()],
    rules: [rule()],
    timeOff: [],
    appointments: [],
    busyBlocks: [],
    settings: settings(),
    now: new Date("2026-12-14T14:00:00.000Z"), // Monday 09:00 Bogota
    rangeStartDate: MONDAY_2026_12_14,
    rangeEndDate: MONDAY_2026_12_14,
    ...overrides,
  };
}

function times(input: ComputeAvailabilityInput): string[] {
  const result = computeAvailability(input);
  if (!result.ok) throw new Error(`unexpected error ${result.error_code}`);
  return result.slots.map((s) => s.local_time);
}

describe("computeAvailability — basic weekly rules", () => {
  it("generates 30-min slots inside a Monday 09-12 window with 60-min notice", () => {
    const result = computeAvailability(baseInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timezone).toBe("America/Bogota");
    expect(result.slots.map((s) => s.start_local)).toEqual([
      "2026-12-14 10:00",
      "2026-12-14 10:30",
      "2026-12-14 11:00",
    ]);
    expect(result.slots.map((s) => s.starts_at)).toEqual([
      "2026-12-14T15:00:00.000Z",
      "2026-12-14T15:30:00.000Z",
      "2026-12-14T16:00:00.000Z",
    ]);
    expect(result.slots[0]).toMatchObject({
      local_date: "2026-12-14",
      local_time: "10:00",
      staff_id: STAFF_A,
      staff_name: "Ana",
    });
  });

  it("hourly service yields starts every 30 min while end fits in window", () => {
    expect(times(baseInput({ settings: settings({ min_notice_min: 0 }) }))).toEqual([
      "09:00",
      "09:30",
      "10:00",
      "10:30",
      "11:00",
    ]);
  });

  it("returns no slots for a day without rules", () => {
    const result = computeAvailability(
      baseInput({
        now: new Date("2026-12-15T14:00:00.000Z"),
        rangeStartDate: "2026-12-15",
        rangeEndDate: "2026-12-15",
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.slots).toEqual([]);
  });

  it("merges multiple rules on the same day and honors valid_from/valid_to", () => {
    const result = computeAvailability(
      baseInput({
        settings: settings({ min_notice_min: 0 }),
        rules: [
          rule({ id: "a", start_local: "09:00", end_local: "10:00" }),
          rule({ id: "b", start_local: "14:00", end_local: "16:00" }),
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slots.map((s) => s.local_time)).toEqual([
      "09:00",
      "14:00",
      "14:30",
      "15:00",
    ]);

    const expiredRule = computeAvailability(
      baseInput({
        rules: [rule({ valid_to: "2026-12-13" })],
      }),
    );
    expect(expiredRule.ok).toBe(true);
    if (expiredRule.ok) expect(expiredRule.slots).toEqual([]);
  });
});

describe("computeAvailability — buffers, time-off, busy and appointments", () => {
  it("buffers around the candidate block overlapping confirmed appointments", () => {
    const appointment: AvailabilityAppointment = {
      staff_id: STAFF_A,
      starts_at: "2026-12-14T15:00:00.000Z", // 10:00 Bogota
      ends_at: "2026-12-14T16:00:00.000Z",
      blocked_starts_at: "2026-12-14T15:00:00.000Z",
      blocked_ends_at: "2026-12-14T16:00:00.000Z",
      status: "confirmed",
    };
    const result = computeAvailability(
      baseInput({
        service: service({
          duration_min: 30,
          buffer_before_min: 15,
          buffer_after_min: 15,
        }),
        settings: settings({ slot_interval_min: 15, min_notice_min: 0 }),
        appointments: [appointment],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const localTimes = result.slots.map((s) => s.local_time);
    expect(localTimes).toContain("09:00");
    expect(localTimes).toContain("11:15");
    expect(localTimes).not.toContain("11:00");
    expect(localTimes).not.toContain("09:30");
    expect(localTimes).not.toContain("10:00");
    expect(localTimes).not.toContain("10:30");
  });

  it("time_off block removes overlapping starts and block boundary remains free", () => {
    const block: SchedulingTimeOff = {
      id: "66666666-6666-4666-8666-666666666666",
      account_id: ACCOUNT,
      staff_id: STAFF_A,
      kind: "block",
      starts_at: "2026-12-14T15:00:00.000Z", // 10:00 Bogota
      ends_at: "2026-12-14T16:00:00.000Z", // 11:00
      reason: null,
    };
    expect(
      times(
        baseInput({
          settings: settings({ min_notice_min: 0 }),
          timeOff: [block],
        }),
      ),
    ).toEqual(["09:00", "11:00"]);
  });

  it("time_off kind=extra adds a one-off availability window", () => {
    const extra: SchedulingTimeOff = {
      id: "77777777-7777-4777-8777-777777777777",
      account_id: ACCOUNT,
      staff_id: STAFF_A,
      kind: "extra",
      starts_at: "2026-12-20T19:00:00.000Z", // Sunday 14:00 Bogota
      ends_at: "2026-12-20T21:00:00.000Z", // 16:00
      reason: null,
    };
    const result = computeAvailability(
      baseInput({
        settings: settings({ min_notice_min: 0 }),
        now: new Date("2026-12-20T12:00:00.000Z"), // Sunday 07:00 Bogota
        rules: [],
        timeOff: [extra],
        rangeStartDate: "2026-12-20",
        rangeEndDate: "2026-12-20",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slots.map((s) => s.local_time)).toEqual(["14:00", "14:30", "15:00"]);
  });

  it("external busy blocks remove overlapping slots", () => {
    const result = computeAvailability(
      baseInput({
        settings: settings({ min_notice_min: 0 }),
        busyBlocks: [
          {
            staff_id: STAFF_A,
            starts_at: "2026-12-14T15:00:00.000Z",
            ends_at: "2026-12-14T16:00:00.000Z",
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slots.map((s) => s.local_time)).toEqual(["09:00", "11:00"]);
  });

  it("ignores expired holds but blocks active holds, pending_payment and confirmed", () => {
    const expiredHold: AvailabilityAppointment = {
      staff_id: STAFF_A,
      starts_at: "2026-12-14T15:00:00.000Z",
      ends_at: "2026-12-14T16:00:00.000Z",
      status: "held",
      hold_expires_at: "2026-12-14T13:00:00.000Z",
    };
    expect(
      times(
        baseInput({
          settings: settings({ min_notice_min: 0 }),
          appointments: [expiredHold],
        }),
      ),
    ).toContain("10:00");

    const activeHold: AvailabilityAppointment = {
      ...expiredHold,
      hold_expires_at: "2026-12-14T14:30:00.000Z",
    };
    const withActive = times(
      baseInput({
        settings: settings({ min_notice_min: 0 }),
        appointments: [activeHold],
      }),
    );
    expect(withActive).not.toContain("10:00");
    expect(withActive).not.toContain("09:30");
    expect(withActive).not.toContain("10:30");

    const cancelled: AvailabilityAppointment = {
      ...activeHold,
      status: "cancelled",
    };
    expect(
      times(baseInput({ settings: settings({ min_notice_min: 0 }), appointments: [cancelled] })),
    ).toContain("10:00");

    const pendingExpired: AvailabilityAppointment = {
      ...activeHold,
      status: "pending_payment",
      hold_expires_at: "2026-12-14T13:00:00.000Z",
    };
    expect(
      times(
        baseInput({
          settings: settings({ min_notice_min: 0 }),
          appointments: [pendingExpired],
        }),
      ),
    ).toContain("10:00");
  });
});

describe("computeAvailability — DST and limits", () => {
  it("skips non-existent local times across America/New_York spring forward", () => {
    const result = computeAvailability(
      baseInput({
        service: service({ duration_min: 30 }),
        staff: [staff({ timezone: "America/New_York" })],
        rules: [
          rule({ weekday: 0, start_local: "01:00", end_local: "04:00" }),
        ],
        settings: settings({
          timezone: "America/New_York",
          slot_interval_min: 30,
          min_notice_min: 0,
          max_future_days: 365,
        }),
        now: new Date("2026-03-08T05:00:00.000Z"), // 00:00 EST
        rangeStartDate: "2026-03-08",
        rangeEndDate: "2026-03-08",
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.timezone).toBe("America/New_York");
    const localTimes = result.slots.map((s) => s.local_time);
    expect(localTimes).toEqual(["01:00", "01:30", "03:00", "03:30"]);
    expect(result.slots.map((s) => s.starts_at)).toEqual([
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:30:00.000Z",
    ]);
  });

  it("fails closed for capacity > 1 and blocked calendars", () => {
    const classes = computeAvailability(
      baseInput({ service: service({ capacity: 5 }) }),
    );
    expect(classes).toMatchObject({ ok: false, error_code: "classes_not_supported" });

    const blocked = computeAvailability(
      baseInput({ staff: [staff({ calendarBlocked: true })] }),
    );
    expect(blocked).toMatchObject({ ok: false, error_code: "calendar_unavailable" });

    const multi = computeAvailability(
      baseInput({
        staff: [
          staff({ id: STAFF_A, calendarBlocked: true }),
          staff({ id: STAFF_B, name: "Beto" }),
        ],
      }),
    );
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.slots.every((s) => s.staff_id === STAFF_B)).toBe(true);
    }
  });

  it("enforces min notice, max future days and range limits", () => {
    const late = computeAvailability(
      baseInput({
        now: new Date("2026-12-14T16:45:00.000Z"), // 11:45 Bogota
        settings: settings({ min_notice_min: 60 }),
      }),
    );
    expect(late.ok).toBe(true);
    if (late.ok) expect(late.slots).toEqual([]);

    const beyond = computeAvailability(
      baseInput({
        settings: settings({ max_future_days: 1 }),
        rangeStartDate: "2026-12-16",
        rangeEndDate: "2026-12-16",
      }),
    );
    expect(beyond).toMatchObject({ ok: false, error_code: "invalid_range" });

    const past = computeAvailability(
      baseInput({
        rangeStartDate: "2026-12-13",
        rangeEndDate: "2026-12-13",
      }),
    );
    expect(past).toMatchObject({ ok: false, error_code: "date_in_past" });

    const tooLong = computeAvailability(
      baseInput({
        settings: settings({ max_future_days: 60 }),
        rangeStartDate: "2026-12-14",
        rangeEndDate: "2026-12-22",
        maxRangeDays: 7,
      }),
    );
    expect(tooLong).toMatchObject({ ok: false, error_code: "range_too_long" });
  });

  it("merges multiple staff sorted by start then staff id with truncation", () => {
    const result = computeAvailability(
      baseInput({
        staff: [staff({ id: STAFF_A }), staff({ id: STAFF_B, name: "Beto" })],
        rules: [
          rule({ id: "r1", staff_id: STAFF_A }),
          rule({ id: "r2", staff_id: STAFF_B }),
        ],
        maxSlots: 2,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.total).toBe(6);
    expect(result.truncated).toBe(true);
    expect(result.slots).toHaveLength(2);
    expect(result.slots.map((s) => `${s.local_time}/${s.staff_id}`)).toEqual([
      `10:00/${STAFF_A}`,
      `10:00/${STAFF_B}`,
    ]);
  });
});
