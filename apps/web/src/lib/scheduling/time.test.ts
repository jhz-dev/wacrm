import { describe, expect, it } from "vitest";

import {
  addDaysInTimeZone,
  addDaysToDateString,
  dateRangeContext,
  formatLocalDateTime,
  formatScheduleNowContext,
  isValidTimeZone,
  localDateString,
  localTimeOnDate,
  localTimeString,
  parseLocalDateString,
  parseLocalTimeString,
  parseSchedulingInstant,
  startOfLocalDay,
  timeStringToMinutes,
  tryWallClockToInstant,
  wallClockToInstant,
  wallClockParts,
  weekdayOfDateString,
} from "./time";

describe("scheduling/time — America/Bogota", () => {
  it("converts Bogota wall time to UTC (UTC-5, no DST)", () => {
    const instant = wallClockToInstant(
      { year: 2026, month: 12, day: 9, hour: 10, minute: 0 },
      "America/Bogota",
    );
    expect(instant.toISOString()).toBe("2026-12-09T15:00:00.000Z");
    expect(formatLocalDateTime(instant, "America/Bogota")).toBe("2026-12-09 10:00");
    expect(localDateString(instant, "America/Bogota")).toBe("2026-12-09");
    expect(localTimeString(instant, "America/Bogota")).toBe("10:00");
  });

  it("handles midnight without the ICU hour=24 quirk", () => {
    const instant = wallClockToInstant(
      { year: 2026, month: 12, day: 9, hour: 0, minute: 0 },
      "America/Bogota",
    );
    const parts = wallClockParts(instant, "America/Bogota");
    expect(parts.hour).toBe(0);
    expect(parts.date).toBe("2026-12-09");
    expect(parts.time).toBe("00:00");
    expect(parts.weekday).toBe(3);
  });

  it("validates IANA timezones", () => {
    expect(isValidTimeZone("America/Bogota")).toBe(true);
    expect(isValidTimeZone("Europe/Madrid")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });

  it("startOfLocalDay returns local midnight instant", () => {
    const start = startOfLocalDay("2026-12-09", "America/Bogota");
    expect(start?.toISOString()).toBe("2026-12-09T05:00:00.000Z");
  });

  it("dateRangeContext returns today + maxFutureDays in the zone", () => {
    const now = new Date("2026-12-09T15:00:00.000Z"); // 10:00 Bogota
    expect(dateRangeContext(now, "America/Bogota", 60)).toEqual({
      today: "2026-12-09",
      lastDate: "2027-02-07",
    });
  });
});

describe("scheduling/time — DST safety", () => {
  it("spring-forward non-existent local time returns null", () => {
    // America/New_York 2026-03-08 02:00 jumps to 03:00.
    expect(
      tryWallClockToInstant(
        { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        "America/New_York",
      ),
    ).toBeNull();
    expect(() =>
      wallClockToInstant(
        { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
        "America/New_York",
      ),
    ).toThrow(RangeError);

    expect(
      tryWallClockToInstant(
        { year: 2026, month: 3, day: 29, hour: 2, minute: 30 },
        "Europe/Madrid",
      ),
    ).toBeNull();
  });

  it("fall-back ambiguous local time resolves deterministically to the earlier instant", () => {
    // America/New_York 2026-11-01 01:30 occurs at 05:30Z (EDT) and 06:30Z (EST).
    const ny = wallClockToInstant(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
      "America/New_York",
    );
    expect(ny.toISOString()).toBe("2026-11-01T05:30:00.000Z");

    // Europe/Madrid 2026-10-25 02:30 occurs at 00:30Z (CEST) and 01:30Z (CET).
    const madrid = wallClockToInstant(
      { year: 2026, month: 10, day: 25, hour: 2, minute: 30 },
      "Europe/Madrid",
    );
    expect(madrid.toISOString()).toBe("2026-10-25T00:30:00.000Z");
  });

  it("addDaysInTimeZone preserves wall time across DST", () => {
    const before = new Date("2026-03-07T17:00:00.000Z"); // 12:00 EST
    const after = addDaysInTimeZone(before, 1, "America/New_York");
    expect(after.toISOString()).toBe("2026-03-08T16:00:00.000Z"); // 12:00 EDT
    expect(formatLocalDateTime(after, "America/New_York")).toBe("2026-03-08 12:00");
  });

  it("localTimeOnDate returns null for DST-gap wall times", () => {
    expect(localTimeOnDate("2026-03-08", "02:30", "America/New_York")).toBeNull();
    const valid = localTimeOnDate("2026-03-08", "03:30", "America/New_York");
    expect(valid?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });
});

describe("scheduling/time — parsing and date helpers", () => {
  it("parses local date/time strings and computes weekday", () => {
    expect(parseLocalDateString("2026-12-09")).toEqual({
      year: 2026,
      month: 12,
      day: 9,
    });
    expect(parseLocalDateString("2026-02-30")).toBeNull();
    expect(parseLocalTimeString("09:30")).toEqual({
      hour: 9,
      minute: 30,
      second: 0,
    });
    expect(parseLocalTimeString("9:30:15")).toEqual({
      hour: 9,
      minute: 30,
      second: 15,
    });
    expect(parseLocalTimeString("25:00")).toBeNull();
    expect(weekdayOfDateString("2026-12-09")).toBe(3); // Wednesday
    expect(addDaysToDateString("2026-12-31", 1)).toBe("2027-01-01");
    expect(timeStringToMinutes("09:30")).toBe(570);
    expect(timeStringToMinutes("24:00")).toBe(1440);
  });

  it("parseSchedulingInstant respects explicit offsets and naive business tz", () => {
    expect(
      parseSchedulingInstant("2026-12-09T15:00:00.000Z", "America/Bogota")?.toISOString(),
    ).toBe("2026-12-09T15:00:00.000Z");
    expect(
      parseSchedulingInstant("2026-12-09T10:00:00-05:00", "America/Bogota")?.toISOString(),
    ).toBe("2026-12-09T15:00:00.000Z");
    expect(
      parseSchedulingInstant("2026-12-09T10:00", "America/Bogota")?.toISOString(),
    ).toBe("2026-12-09T15:00:00.000Z");
    expect(parseSchedulingInstant("not-a-date", "America/Bogota")).toBeNull();
    expect(parseSchedulingInstant("2026-03-08T02:30", "America/New_York")).toBeNull();
  });

  it("formats the current date context for prompts", () => {
    const now = new Date("2026-12-18T19:30:00.000Z"); // Friday 14:30 Bogota
    expect(formatScheduleNowContext(now, "America/Bogota")).toBe(
      "Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)",
    );
  });
});
