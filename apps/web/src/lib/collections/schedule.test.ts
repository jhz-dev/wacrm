/**
 * Ventana legal de cobranza — Ley 2300 de 2023 (Colombia), arts. 3 y 5.
 *
 * Fechas FIJAS, todas expresadas como instantes UTC. America/Bogota es
 * UTC-5 todo el año (Colombia no observa DST desde 1992), así que la
 * hora de pared Bogotá = UTC - 5h. Ej.: 2026-12-09T15:00Z = miércoles
 * 10:00 en Bogotá.
 *
 * Casos frontera cubiertos:
 *  - 07:00 lun-vie inclusivo / 19:00 exclusivo; 08:00 sáb inclusivo /
 *    15:00 exclusivo; domingo cerrado.
 *  - vie 19:30 → sáb 08:00; sáb 15:01 → lun 07:00; dom → lun 07:00
 *    (los tres ejemplos del brief de la tarea).
 *  - preferredHour dentro/fuera de la ventana del día destino.
 *  - FESTIVOS: los festivos colombianos cargados (holidays.ts, 2026–2027)
 *    no tienen ventana legal; nextLegalSlot salta al siguiente día hábil.
 *  - Independencia del reloj local del server: mismos resultados con
 *    TZ del proceso en UTC+14 y UTC+5:30.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  COLLECTIONS_TIMEZONE,
  addDaysInTimeZone,
  atHourInTimeZone,
  dateFromTimeZoneParts,
  isWithinLegalWindow,
  nextLegalSlot,
} from "./schedule";

// ------------------------------------------------------------
// Instantes fijos (UTC) → hora de pared Bogotá entre comentarios
// ------------------------------------------------------------
const WED_05_00 = new Date("2026-12-09T10:00:00.000Z"); // mié 05:00
const WED_07_00 = new Date("2026-12-09T12:00:00.000Z"); // mié 07:00 (apertura)
const WED_06_59 = new Date("2026-12-09T11:59:59.000Z"); // mié 06:59:59
const WED_10_00 = new Date("2026-12-09T15:00:00.000Z"); // mié 10:00
const WED_18_59_59 = new Date("2026-12-09T23:59:59.000Z"); // mié 18:59:59
const WED_19_00 = new Date("2026-12-10T00:00:00.000Z"); // mié 19:00 (cierre)
const THU_07_00 = new Date("2026-12-10T12:00:00.000Z"); // jue 07:00

const FRI_19_30 = new Date("2026-12-12T00:30:00.000Z"); // vie 19:30
const SAT_07_59 = new Date("2026-12-12T12:59:00.000Z"); // sáb 07:59
const SAT_08_00 = new Date("2026-12-12T13:00:00.000Z"); // sáb 08:00 (apertura)
const SAT_14_59 = new Date("2026-12-12T19:59:00.000Z"); // sáb 14:59
const SAT_15_00 = new Date("2026-12-12T20:00:00.000Z"); // sáb 15:00 (cierre)
const SAT_15_01 = new Date("2026-12-12T20:01:00.000Z"); // sáb 15:01

const SUN_12_00 = new Date("2026-12-13T17:00:00.000Z"); // dom 12:00

const MON_06_59 = new Date("2026-12-14T11:59:00.000Z"); // lun 06:59
const MON_07_00 = new Date("2026-12-14T12:00:00.000Z"); // lun 07:00

// Festivo colombiano: lunes 8 de diciembre de 2026 = Inmaculada Concepción.
const HOLIDAY_MON_10_00 = new Date("2026-12-08T15:00:00.000Z"); // lun 10:00
// Festivo trasladado: lunes 12 de enero de 2026 = Reyes Magos.
const HOLIDAY_REYES_10_00 = new Date("2026-01-12T15:00:00.000Z"); // lun 10:00
const TUE_AFTER_REYES_07_00 = new Date("2026-01-13T12:00:00.000Z"); // mar 07:00

describe("COLLECTIONS_TIMEZONE", () => {
  it("está fijada explícitamente a America/Bogota (Fase 1: hora del deudor = Colombia)", () => {
    expect(COLLECTIONS_TIMEZONE).toBe("America/Bogota");
  });
});

describe("isWithinLegalWindow", () => {
  it.each([
    ["mié 07:00 exacto (apertura inclusiva)", WED_07_00, true],
    ["mié 06:59:59 (antes de apertura)", WED_06_59, false],
    ["mié 10:00 (mitad de ventana)", WED_10_00, true],
    ["mié 18:59:59 (justo antes del cierre)", WED_18_59_59, true],
    ["mié 19:00 exacto (cierre exclusivo)", WED_19_00, false],
    ["sáb 07:59 (antes de apertura sabatina)", SAT_07_59, false],
    ["sáb 08:00 exacto (apertura sabatina inclusiva)", SAT_08_00, true],
    ["sáb 14:59 (justo antes del cierre sabatino)", SAT_14_59, true],
    ["sáb 15:00 exacto (cierre sabatino exclusivo)", SAT_15_00, false],
    ["dom 12:00 (domingo siempre cerrado)", SUN_12_00, false],
    ["lun 06:59 (antes de apertura)", MON_06_59, false],
    ["lun 07:00 exacto (apertura inclusiva)", MON_07_00, true],
    ["vie 19:30 (después del cierre)", FRI_19_30, false],
  ] as Array<[string, Date, boolean]>)("%s → %s", (_label, at, expected) => {
    expect(isWithinLegalWindow(at)).toBe(expected);
  });

  it("DOMINGO: ningún instante del día está dentro de la ventana", () => {
    // Barrido horario completo del domingo 2026-12-13 (Bogotá).
    for (let hour = 0; hour < 24; hour++) {
      const at = new Date(Date.UTC(2026, 11, 13, hour + 5, 30));
      expect(isWithinLegalWindow(at), `dom ${hour}:30 Bogotá`).toBe(false);
    }
  });

  it("FESTIVO colombiano: el lunes 8-dic-2026 (Inmaculada Concepción) no tiene ventana legal", () => {
    expect(isWithinLegalWindow(HOLIDAY_MON_10_00)).toBe(false);
    // Barrido horario del festivo completo: ningún instante es legal.
    for (let hour = 0; hour < 24; hour++) {
      const at = new Date(Date.UTC(2026, 11, 8, hour + 5, 30));
      expect(isWithinLegalWindow(at), `festivo ${hour}:30 Bogotá`).toBe(false);
    }
  });

  it("festivo trasladado (lunes 12-ene-2026, Reyes) tampoco tiene ventana legal", () => {
    expect(isWithinLegalWindow(HOLIDAY_REYES_10_00)).toBe(false);
  });

  it("una zona distinta de America/Bogota no aplica festivos colombianos", () => {
    // Misma fecha/hora de pared en UTC: fuera de festivos CO.
    expect(isWithinLegalWindow(new Date("2026-12-08T15:00:00.000Z"), "UTC")).toBe(true);
  });

  it("fecha inválida → false (función total, no lanza)", () => {
    expect(isWithinLegalWindow(new Date("no-es-fecha"))).toBe(false);
  });
});

describe("nextLegalSlot", () => {
  it("instante ya válido → devuelve el MISMO instante (no saltea a la próxima apertura)", () => {
    expect(nextLegalSlot(WED_10_00).toISOString()).toBe(WED_10_00.toISOString());
    expect(nextLegalSlot(SAT_14_59).toISOString()).toBe(SAT_14_59.toISOString());
  });

  it("ejemplo del brief: vie 19:30 → sáb 08:00", () => {
    expect(nextLegalSlot(FRI_19_30).toISOString()).toBe(SAT_08_00.toISOString());
  });

  it("ejemplo del brief: sáb 15:01 → lun 07:00 (salta el domingo completo)", () => {
    expect(nextLegalSlot(SAT_15_01).toISOString()).toBe(MON_07_00.toISOString());
  });

  it("ejemplo del brief: domingo → lun 07:00", () => {
    expect(nextLegalSlot(SUN_12_00).toISOString()).toBe(MON_07_00.toISOString());
  });

  it("festivo lunes 8-dic-2026 10:00 → martes 9-dic 07:00", () => {
    expect(nextLegalSlot(HOLIDAY_MON_10_00).toISOString()).toBe(
      "2026-12-09T12:00:00.000Z",
    );
  });

  it("festivo lunes 12-ene-2026 con preferredHour 9 → martes 13-ene 09:00", () => {
    expect(nextLegalSlot(HOLIDAY_REYES_10_00, 9).toISOString()).toBe(
      "2026-01-13T14:00:00.000Z",
    );
    expect(nextLegalSlot(HOLIDAY_REYES_10_00).toISOString()).toBe(
      TUE_AFTER_REYES_07_00.toISOString(),
    );
  });

  it("festivo viernes 3-abr-2026 (Viernes Santo) → sábado 4-abr 09:00 (sábado no es festivo)", () => {
    const goodFriday = new Date("2026-04-03T15:00:00.000Z"); // vie 10:00 Bogotá
    expect(nextLegalSlot(goodFriday, 9).toISOString()).toBe(
      "2026-04-04T14:00:00.000Z", // sáb 09:00 Bogotá
    );
  });

  it("cierre exacto mié 19:00 → jue 07:00", () => {
    expect(nextLegalSlot(WED_19_00).toISOString()).toBe(THU_07_00.toISOString());
  });

  it("cierre sabatino exacto 15:00 → lun 07:00", () => {
    expect(nextLegalSlot(SAT_15_00).toISOString()).toBe(MON_07_00.toISOString());
  });

  it("madrugada del mismo día (mié 05:00) → mié 07:00, no salta de día", () => {
    expect(nextLegalSlot(WED_05_00).toISOString()).toBe(WED_07_00.toISOString());
  });

  describe("preferredHour", () => {
    it("vie 19:30 con preferredHour 10 → sáb 10:00 (dentro de la ventana sabatina)", () => {
      expect(nextLegalSlot(FRI_19_30, 10).toISOString()).toBe("2026-12-12T15:00:00.000Z");
    });

    it("sáb 15:01 con preferredHour 10 → lun 10:00", () => {
      expect(nextLegalSlot(SAT_15_01, 10).toISOString()).toBe("2026-12-14T15:00:00.000Z");
    });

    it("domingo con preferredHour 10 → lun 10:00", () => {
      expect(nextLegalSlot(SUN_12_00, 10).toISOString()).toBe("2026-12-14T15:00:00.000Z");
    });

    it("mié 05:00 con preferredHour 10 → mié 10:00 (mismo día)", () => {
      expect(nextLegalSlot(WED_05_00, 10).toISOString()).toBe("2026-12-09T15:00:00.000Z");
    });

    it("preferredHour 20 (fuera de TODA ventana) → cae a la apertura del día", () => {
      expect(nextLegalSlot(FRI_19_30, 20).toISOString()).toBe(SAT_08_00.toISOString());
      expect(nextLegalSlot(WED_05_00, 20).toISOString()).toBe(WED_07_00.toISOString());
    });

    it("preferredHour 16 un sábado (fuera de la ventana sabatina 8-15) → sáb 08:00", () => {
      expect(nextLegalSlot(FRI_19_30, 16).toISOString()).toBe(SAT_08_00.toISOString());
    });

    it("preferredHour 6 (antes de cualquier apertura) → apertura del día", () => {
      expect(nextLegalSlot(FRI_19_30, 6).toISOString()).toBe(SAT_08_00.toISOString());
    });

    it("preferredHour inválido (25, 1.5, NaN) → se ignora, apertura del día", () => {
      expect(nextLegalSlot(FRI_19_30, 25).toISOString()).toBe(SAT_08_00.toISOString());
      expect(nextLegalSlot(FRI_19_30, 1.5).toISOString()).toBe(SAT_08_00.toISOString());
      expect(nextLegalSlot(FRI_19_30, Number.NaN).toISOString()).toBe(SAT_08_00.toISOString());
    });

    it("instante ya válido + preferredHour → devuelve `from` sin alterar (la preferencia solo aplica al AVANZAR)", () => {
      expect(nextLegalSlot(WED_10_00, 16).toISOString()).toBe(WED_10_00.toISOString());
    });
  });

  it("nunca devuelve un instante fuera de la ventana legal (barrido de una semana completa, hora a hora)", () => {
    // 7 días × 24 instantes: el resultado SIEMPRE debe ser legal y ≥ from.
    const start = Date.UTC(2026, 11, 7, 0, 0); // lun 7-dic 00:00 UTC
    for (let i = 0; i < 7 * 24; i++) {
      const from = new Date(start + i * 3_600_000);
      const slot = nextLegalSlot(from);
      expect(slot.getTime(), `from=${from.toISOString()}`).toBeGreaterThanOrEqual(from.getTime());
      expect(isWithinLegalWindow(slot), `slot=${slot.toISOString()}`).toBe(true);
    }
  });

  it("fecha inválida → TypeError (programador, no dato de usuario)", () => {
    expect(() => nextLegalSlot(new Date("nope"))).toThrow(TypeError);
  });
});

describe("independencia del reloj local del server (timezone explícita)", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each(["Pacific/Kiritimati", "Asia/Kolkata", "UTC"])(
    "TZ=%s → mismos resultados (nada de UTC implícito ni reloj local)",
    (tz) => {
      process.env.TZ = tz;
      expect(isWithinLegalWindow(WED_10_00)).toBe(true);
      expect(isWithinLegalWindow(WED_19_00)).toBe(false);
      expect(nextLegalSlot(FRI_19_30).toISOString()).toBe(SAT_08_00.toISOString());
      expect(nextLegalSlot(SAT_15_01).toISOString()).toBe(MON_07_00.toISOString());
      expect(nextLegalSlot(SUN_12_00).toISOString()).toBe(MON_07_00.toISOString());
    },
  );
});

describe("dateFromTimeZoneParts (FIX 4: fechas date-only sin new Date(string) crudo)", () => {
  it("2026-12-15 12:00 Bogotá → 2026-12-15T17:00Z (instant desde partes de PARED)", () => {
    expect(
      dateFromTimeZoneParts({ year: 2026, month: 12, day: 15, hour: 12 }).toISOString(),
    ).toBe("2026-12-15T17:00:00.000Z");
  });

  it("sin hora → medianoche de pared en la zona (05:00Z para Bogotá)", () => {
    expect(
      dateFromTimeZoneParts({ year: 2026, month: 12, day: 15 }).toISOString(),
    ).toBe("2026-12-15T05:00:00.000Z");
  });

  it("respeta zona explícita distinta (UTC)", () => {
    expect(
      dateFromTimeZoneParts({ year: 2026, month: 12, day: 15, hour: 12 }, "UTC").toISOString(),
    ).toBe("2026-12-15T12:00:00.000Z");
  });
});

describe("addDaysInTimeZone / atHourInTimeZone (aritmética de día de PARED, no de UTC)", () => {
  it("mié 23:30 Bogotá + 1 día → jue 23:30 Bogotá (preserva la hora de pared)", () => {
    const wedLate = new Date("2026-12-10T04:30:00.000Z"); // mié 23:30 Bogotá
    expect(addDaysInTimeZone(wedLate, 1).toISOString()).toBe("2026-12-11T04:30:00.000Z");
  });

  it("días negativos: mié 23:30 - 2 días → lun 23:30 Bogotá", () => {
    const wedLate = new Date("2026-12-10T04:30:00.000Z");
    expect(addDaysInTimeZone(wedLate, -2).toISOString()).toBe("2026-12-08T04:30:00.000Z");
  });

  it("+0 días devuelve el mismo instante", () => {
    expect(addDaysInTimeZone(WED_10_00, 0).toISOString()).toBe(WED_10_00.toISOString());
  });

  it("atHourInTimeZone fija la hora de pared y cero minutos/segundos", () => {
    const wedLate = new Date("2026-12-10T04:30:45.123Z"); // mié 23:30:45.123 Bogotá
    expect(atHourInTimeZone(wedLate, 9).toISOString()).toBe("2026-12-09T14:00:00.000Z"); // mié 09:00
  });

  it("fecha inválida → TypeError", () => {
    expect(() => addDaysInTimeZone(new Date("nope"), 1)).toThrow(TypeError);
    expect(() => atHourInTimeZone(new Date("nope"), 9)).toThrow(TypeError);
  });
});
