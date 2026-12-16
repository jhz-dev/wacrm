import { describe, expect, it } from "vitest";

import {
  canCancelAppointment,
  canCompleteAppointment,
  canMarkNoShow,
  canRescheduleAppointment,
  formatCopFromCents,
  getAgendaRange,
  getAgendaRangeInstants,
  groupAppointmentsByDate,
  localDateToDate,
  moveAgendaDate,
  statusBadgeClass,
  todayInTimeZone,
} from "./agenda";

describe("agenda range helpers", () => {
  it("day range is the selected local date and week range is Monday→Sunday", () => {
    expect(getAgendaRange("2026-12-16", "day")).toEqual({
      startDate: "2026-12-16",
      endDate: "2026-12-16",
    });
    expect(getAgendaRange("2026-12-16", "week")).toEqual({
      startDate: "2026-12-14",
      endDate: "2026-12-20",
    });
    // Sunday belongs to the week starting the previous Monday.
    expect(getAgendaRange("2026-12-20", "week")).toEqual({
      startDate: "2026-12-14",
      endDate: "2026-12-20",
    });
  });

  it("converts local day bounds to UTC instants using the business timezone", () => {
    const range = getAgendaRangeInstants(
      "2026-12-16",
      "day",
      "America/Bogota",
    );
    expect(range?.from).toBe("2026-12-16T05:00:00.000Z");
    expect(range?.to).toBe("2026-12-17T04:59:59.999Z");
  });

  it("moves by day or week and computes today in the timezone", () => {
    expect(moveAgendaDate("2026-12-16", "day", 1)).toBe("2026-12-17");
    expect(moveAgendaDate("2026-12-16", "week", -1)).toBe("2026-12-09");
    expect(
      todayInTimeZone("America/Bogota", new Date("2026-12-16T02:00:00.000Z")),
    ).toBe("2026-12-15");
  });

  it("groups appointments by local business date, sorted by start", () => {
    const groups = groupAppointmentsByDate(
      [
        { id: "late", starts_at: "2026-12-17T15:00:00.000Z" },
        { id: "night-before", starts_at: "2026-12-17T02:00:00.000Z" },
        { id: "morning", starts_at: "2026-12-16T15:00:00.000Z" },
      ],
      "America/Bogota",
    );
    expect(groups.map((group) => group.date)).toEqual([
      "2026-12-16",
      "2026-12-17",
    ]);
    expect(groups[0]?.items.map((item) => item.id)).toEqual([
      "morning",
      "night-before",
    ]);
    expect(groups[1]?.items.map((item) => item.id)).toEqual(["late"]);
  });

  it("parses local dates for date-fns and handles invalid input", () => {
    const date = localDateToDate("2026-12-16");
    expect(date?.getFullYear()).toBe(2026);
    expect(date?.getMonth()).toBe(11);
    expect(date?.getDate()).toBe(16);
    expect(localDateToDate("nope")).toBeNull();
  });
});

describe("agenda status and formatting helpers", () => {
  it("gates transitions by appointment status", () => {
    expect(canRescheduleAppointment("confirmed")).toBe(true);
    expect(canRescheduleAppointment("held")).toBe(false);
    expect(canCancelAppointment("confirmed")).toBe(true);
    expect(canCancelAppointment("pending_payment")).toBe(true);
    expect(canCancelAppointment("completed")).toBe(false);
    expect(canCompleteAppointment("confirmed")).toBe(true);
    expect(canCompleteAppointment("cancelled")).toBe(false);
    expect(canMarkNoShow("confirmed")).toBe(true);
  });

  it("maps statuses to badge classes and formats COP prices", () => {
    expect(statusBadgeClass("confirmed")).toContain("text-primary");
    expect(statusBadgeClass("cancelled")).toContain("text-muted-foreground");
    const cop = formatCopFromCents(9000000);
    expect(cop).toContain("90.000");
    expect(formatCopFromCents(null)).toBeNull();
  });
});
