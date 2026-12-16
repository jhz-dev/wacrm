/**
 * Ventana legal de cobranza — Ley 2300 de 2023 (Colombia), arts. 3 y 5.
 *
 * Las comunicaciones de cobranza solo están permitidas:
 *   - lunes a viernes, 07:00–19:00
 *   - sábados, 08:00–15:00
 *   - domingos: prohibidas
 *
 * La ventana se evalúa en la hora del DEUDOR. Fase 1: solo Colombia →
 * America/Bogota fijo (UTC-5 todo el año; sin DST desde 1992). Aun así
 * NINGUNA aritmética de este módulo asume el offset: toda conversión
 * Date ↔ hora-de-pared pasa por `Intl.DateTimeFormat` con la zona IANA
 * explícita, así que soportar la zona real de cada deudor es cambiar un
 * parámetro, no reescribir la lógica.
 *
 * Reglas duras:
 *   - Nada de UTC implícito ni del reloj local del server: los tests
 *     fijan instantes UTC y corren con TZ del proceso en UTC+14/+5:30.
 *   - Apertura INCLUSIVA, cierre EXCLUSIVO (un mensaje a las 19:00:00
 *     en punto ya está fuera; a las 18:59:59 todavía vale).
 *
 * Festivos: para America/Bogota también se excluyen los festivos
 * colombianos cargados en ./holidays (2026–2027). Un día festivo no
 * tiene ventana legal: isWithinLegalWindow → false y nextLegalSlot
 * salta al siguiente día hábil. Para otras zonas (timeZone explícita)
 * el calendario de festivos de Colombia no aplica.
 */

import { isColombianHoliday } from "./holidays";

/** Hora del deudor en Fase 1 (Colombia). Zona IANA explícita, siempre. */
export const COLLECTIONS_TIMEZONE = "America/Bogota";

/** Ventana de un día en minutos desde medianoche local: [open, close). */
interface DayWindow {
  open: number;
  close: number;
}

const WEEKDAY_WINDOW: DayWindow = { open: 7 * 60, close: 19 * 60 };
const SATURDAY_WINDOW: DayWindow = { open: 8 * 60, close: 15 * 60 };

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Ventana legal según día de la semana; domingo (0) no tiene. */
function windowFor(dayOfWeek: number): DayWindow | null {
  if (dayOfWeek === 0) return null;
  if (dayOfWeek === 6) return SATURDAY_WINDOW;
  return WEEKDAY_WINDOW;
}

/**
 * Día de pared (`dayStart` = medianoche de pared empaquetada como ms
 * UTC) es festivo colombiano? Solo aplica a la zona de Colombia.
 */
function isHolidayForTimeZone(dayStartWallMs: number, timeZone: string): boolean {
  if (timeZone !== COLLECTIONS_TIMEZONE) return false;
  const dateKey = new Date(dayStartWallMs).toISOString().slice(0, 10);
  return isColombianHoliday(dateKey);
}

/**
 * Campos de pared de `instant` en `timeZone`, empaquetados como ms desde
 * el epoch "como si fueran UTC": hacer getUTC* sobre el resultado lee la
 * hora de pared de la zona (patrón estándar para aritmética zoned sin
 * dependencias). Los milisegundos del instant se preservan.
 */
function wallClockMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24, // por si el ICU devuelve "24" en medianoche
    get("minute"),
    get("second"),
    instant.getMilliseconds(),
  );
}

/** Offset de la zona en `instant` (ms): pared - UTC. Bogotá → -5h. */
function offsetMs(instant: Date, timeZone: string): number {
  return wallClockMs(instant, timeZone) - instant.getTime();
}

/**
 * Hora de pared (ms como-si-UTC) → instant real. Corrección en dos
 * pasadas: el offset se evalúa en la estimación y se re-evalúa en el
 * resultado, para que la conversión sea exacta incluso si el instante
 * cae del otro lado de una transición de offset. Bogotá no tiene DST,
 * así que la segunda pasada siempre confirma la primera — pero la
 * aritmética no depende de ese hecho.
 */
function instantFromWallClock(wallMs: number, timeZone: string): Date {
  const first = wallMs - offsetMs(new Date(wallMs), timeZone);
  return new Date(wallMs - offsetMs(new Date(first), timeZone));
}

function assertValidDate(value: Date, fn: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${fn}: se esperaba un Date válido`);
  }
}

/**
 * ¿`at` cae dentro de la ventana legal de cobranza? Total: fecha
 * inválida → false (nunca lanza; los call sites de scheduling la usan
 * como aserción defensiva sobre datos que vienen de DB).
 */
export function isWithinLegalWindow(
  at: Date,
  timeZone: string = COLLECTIONS_TIMEZONE,
): boolean {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;
  const wall = wallClockMs(at, timeZone);
  const dayStart = Math.floor(wall / DAY_MS) * DAY_MS;
  if (isHolidayForTimeZone(dayStart, timeZone)) return false;
  const win = windowFor(new Date(dayStart).getUTCDay());
  if (!win) return false;
  const minuteOfDay = (wall - dayStart) / MINUTE_MS;
  return minuteOfDay >= win.open && minuteOfDay < win.close;
}

/**
 * Próximo instante válido para una comunicación de cobranza.
 *
 * Semántica exacta:
 *   - `from` ya está dentro de la ventana → devuelve `from` (copia con
 *     el mismo instante; la preferencia horaria NO lo mueve).
 *   - `from` antes de la apertura del mismo día → hoy a `preferredHour`
 *     si cae dentro de la ventana, si no a la apertura.
 *   - `from` después del cierre (o domingo) → próximo día con ventana:
 *     `preferredHour` si cae dentro de la ventana de ESE día, si no la
 *     apertura. Ej.: vie 19:30 → sáb 08:00; sáb 15:01 → lun 07:00;
 *     dom → lun 07:00.
 *   - `preferredHour` inválido (no entero, fuera de 0–23) → se ignora.
 *
 * Garantía post-condición (testeada con barrido de una semana): el
 * resultado SIEMPRE cumple `isWithinLegalWindow(slot) === true` y
 * `slot >= from`.
 */
export function nextLegalSlot(
  from: Date,
  preferredHour?: number,
  timeZone: string = COLLECTIONS_TIMEZONE,
): Date {
  assertValidDate(from, "nextLegalSlot");
  if (isWithinLegalWindow(from, timeZone)) return new Date(from.getTime());
  // `from` sobre un festivo cae acá: isWithinLegalWindow ya dio false.

  const preferred =
    typeof preferredHour === "number" &&
    Number.isInteger(preferredHour) &&
    preferredHour >= 0 &&
    preferredHour <= 23
      ? preferredHour
      : undefined;

  const wall = wallClockMs(from, timeZone);
  const day0 = Math.floor(wall / DAY_MS) * DAY_MS;

  // 21 días cubren con holgura puentes de festivos + fines de semana.
  for (let i = 0; i <= 21; i++) {
    const dayStart = day0 + i * DAY_MS;
    if (isHolidayForTimeZone(dayStart, timeZone)) continue; // festivo
    const win = windowFor(new Date(dayStart).getUTCDay());
    if (!win) continue; // domingo: sin ventana
    const open = dayStart + win.open * MINUTE_MS;
    const close = dayStart + win.close * MINUTE_MS;
    // Hoy después del cierre → el slot de hoy ya no existe; mañana.
    if (i === 0 && wall >= close) continue;
    // (i === 0 && wall < open) o día futuro: candidatear preferredHour.
    if (preferred !== undefined) {
      const candidate = dayStart + preferred * HOUR_MS;
      if (candidate >= open && candidate < close) {
        return instantFromWallClock(candidate, timeZone);
      }
    }
    return instantFromWallClock(open, timeZone);
  }
  // inalcanzable: no existen 22 días consecutivos sin ventana legal.
  throw new Error("nextLegalSlot: no se encontró slot legal en 21 días");
}

/**
 * Suma/resta días CALENDARIO en la zona dada (no días de 24h UTC):
 * mié 23:30 Bogotá + 1 día = jue 23:30 Bogotá, sin importar offsets.
 */
export function addDaysInTimeZone(
  from: Date,
  days: number,
  timeZone: string = COLLECTIONS_TIMEZONE,
): Date {
  assertValidDate(from, "addDaysInTimeZone");
  if (!Number.isInteger(days)) {
    throw new TypeError("addDaysInTimeZone: `days` debe ser entero");
  }
  return instantFromWallClock(
    wallClockMs(from, timeZone) + days * DAY_MS,
    timeZone,
  );
}

/** Fija la hora de pared (minutos/segundos/ms en cero) en la zona dada. */
export function atHourInTimeZone(
  from: Date,
  hour: number,
  timeZone: string = COLLECTIONS_TIMEZONE,
): Date {
  assertValidDate(from, "atHourInTimeZone");
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new TypeError("atHourInTimeZone: `hour` debe ser entero 0–23");
  }
  const wall = wallClockMs(from, timeZone);
  const dayStart = Math.floor(wall / DAY_MS) * DAY_MS;
  return instantFromWallClock(dayStart + hour * HOUR_MS, timeZone);
}

/**
 * Construye un instant desde partes de PARED (año/mes/día/hora/minuto
 * locales de la zona). Existe para las fechas date-only ('YYYY-MM-DD',
 * como `deals.expected_close_date`): `new Date('2026-12-15')` las
 * interpreta como medianoche UTC = 19:00 del día ANTERIOR en Bogotá,
 * corriendo todo el calendario de recordatorios un día para atrás.
 */
export function dateFromTimeZoneParts(
  parts: { year: number; month: number; day: number; hour?: number; minute?: number },
  timeZone: string = COLLECTIONS_TIMEZONE,
): Date {
  const wall = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
  );
  return instantFromWallClock(wall, timeZone);
}
