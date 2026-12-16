/**
 * Festivos colombianos — calendario estático 2026–2027.
 *
 * Se usan para que la ventana legal de cobranza (Ley 2300 de 2023)
 * tampoco programe envíos en días festivos nacionales. Las fechas
 * siguen la Ley 51 de 1983 (Emiliani): los festivos de ciertos días se
 * trasladan al lunes siguiente; Jueves y Viernes Santo dependen de la
 * Pascua.
 *
 * VERIFICAR OFICIAL: calendario cargado en dic-2026 con las fechas
 * oficiales publicadas para 2026 y 2027. Al agregar un año nuevo hay
 * que revisarlo contra el calendario oficial del Gobierno antes de
 * desplegar. Este módulo es la única fuente de verdad: agregar/ajustar
 * años acá actualiza schedule.ts y los recordatorios automáticamente.
 *
 * Formato clave: 'YYYY-MM-DD' en hora de pared America/Bogota.
 */

const HOLIDAYS_BY_YEAR: Readonly<Record<number, readonly string[]>> = {
  2026: [
    "2026-01-01", // Año Nuevo
    "2026-01-12", // Reyes Magos (trasladado)
    "2026-03-23", // San José (trasladado)
    "2026-04-02", // Jueves Santo
    "2026-04-03", // Viernes Santo
    "2026-05-01", // Día del Trabajo
    "2026-05-18", // Ascensión (trasladada)
    "2026-06-08", // Corpus Christi (trasladado)
    "2026-06-15", // Sagrado Corazón (trasladado)
    "2026-06-29", // San Pedro y San Pablo
    "2026-07-20", // Independencia
    "2026-08-07", // Batalla de Boyacá
    "2026-08-17", // Asunción (trasladada)
    "2026-10-12", // Día de la Raza
    "2026-11-02", // Todos los Santos (trasladado)
    "2026-11-16", // Independencia de Cartagena (trasladada)
    "2026-12-08", // Inmaculada Concepción
    "2026-12-25", // Navidad
  ],
  2027: [
    "2027-01-01", // Año Nuevo
    "2027-01-11", // Reyes Magos (trasladado)
    "2027-03-22", // San José (trasladado)
    "2027-03-25", // Jueves Santo
    "2027-03-26", // Viernes Santo
    "2027-05-01", // Día del Trabajo
    "2027-05-10", // Ascensión (trasladada)
    "2027-05-31", // Corpus Christi (trasladado)
    "2027-06-07", // Sagrado Corazón (trasladado)
    "2027-07-05", // San Pedro y San Pablo (trasladado)
    "2027-07-20", // Independencia
    "2027-08-07", // Batalla de Boyacá
    "2027-08-16", // Asunción (trasladada)
    "2027-10-18", // Día de la Raza (trasladado)
    "2027-11-01", // Todos los Santos
    "2027-11-15", // Independencia de Cartagena (trasladada)
    "2027-12-08", // Inmaculada Concepción
    "2027-12-25", // Navidad
  ],
};

/** Set precomputado de claves 'YYYY-MM-DD' para lookup O(1). */
const HOLIDAY_SET: ReadonlySet<string> = new Set(
  Object.values(HOLIDAYS_BY_YEAR).flat(),
);

/** Días festivos colombianos cargados para un año (vacío si no está). */
export function colombianHolidaysForYear(year: number): readonly string[] {
  return HOLIDAYS_BY_YEAR[year] ?? [];
}

/** ¿La fecha de pared 'YYYY-MM-DD' es festivo colombiano cargado? */
export function isColombianHoliday(dateKey: string): boolean {
  return HOLIDAY_SET.has(dateKey);
}
