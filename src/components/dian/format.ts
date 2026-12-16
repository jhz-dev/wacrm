import { format } from "date-fns";

import { getDateLocale } from "@/i18n/date-locale";

export function formatDianDateTime(iso: string | null | undefined, locale: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return format(date, "PP p", { locale: getDateLocale(locale) });
  } catch {
    return iso;
  }
}

export function formatDianDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return iso.slice(0, 10);
}
