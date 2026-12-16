/**
 * Festivos colombianos 2026–2027 (holidays.ts).
 * Fijan al menos los casos conocidos y el lookup O(1).
 */
import { describe, expect, it } from "vitest";

import {
  colombianHolidaysForYear,
  isColombianHoliday,
} from "./holidays";

describe("holidays — Colombia 2026–2027", () => {
  it("incluye 2026 y 2027 con 18 festivos cada año", () => {
    expect(colombianHolidaysForYear(2026)).toHaveLength(18);
    expect(colombianHolidaysForYear(2027)).toHaveLength(18);
    expect(colombianHolidaysForYear(2030)).toEqual([]);
  });

  it("reconoce festivos fijos, trasladados y de Pascua", () => {
    for (const key of [
      "2026-01-01", // Año Nuevo
      "2026-01-12", // Reyes trasladado
      "2026-04-02", // Jueves Santo
      "2026-04-03", // Viernes Santo
      "2026-12-08", // Inmaculada
      "2026-12-25", // Navidad
      "2027-03-25", // Jueves Santo
      "2027-03-26", // Viernes Santo
      "2027-07-05", // San Pedro trasladado
      "2027-11-15", // Independencia de Cartagena trasladada
    ]) {
      expect(isColombianHoliday(key), key).toBe(true);
    }
  });

  it("no marca días hábiles normales", () => {
    for (const key of ["2026-12-09", "2026-12-15", "2027-01-04"]) {
      expect(isColombianHoliday(key), key).toBe(false);
    }
  });
});
