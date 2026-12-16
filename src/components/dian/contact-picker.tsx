"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, Search } from "lucide-react";

import { Input } from "@/components/ui/input";
import { contactSearchFilter } from "@/lib/contacts/search-filter";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

export interface DianContactOption {
  id: string;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

export function dianContactOptionLabel(
  contact: DianContactOption,
  fallback: string,
): string {
  const name = contact.name?.trim();
  if (name && contact.phone) return `${name} · ${contact.phone}`;
  return name || contact.phone || fallback;
}

interface ContactPickerProps {
  selected: DianContactOption | null;
  onSelect: (contact: DianContactOption | null) => void;
  disabled?: boolean;
}

/** RLS-scoped contact search (same browser Supabase pattern as inbox/agenda). */
export function ContactPicker({
  selected,
  onSelect,
  disabled = false,
}: ContactPickerProps) {
  const t = useTranslations("Dian.invoices.create");
  const [search, setSearch] = useState("");
  const [contacts, setContacts] = useState<DianContactOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        (async () => {
          setLoading(true);
          setFailed(false);
          try {
            const supabase = createClient();
            let query = supabase
              .from("contacts")
              .select("id, name, phone, email")
              .order("name", { ascending: true })
              .limit(50);
            const filter = contactSearchFilter(search);
            if (filter) query = query.or(filter);
            const { data, error } = await query;
            if (cancelled) return;
            if (error) {
              setFailed(true);
              setContacts([]);
              return;
            }
            setContacts(
              (
                (data ?? []) as Array<{
                  id: string;
                  name: string | null;
                  phone: string | null;
                  email?: string | null;
                }>
              ).map((row) => ({
                id: row.id,
                name: row.name,
                phone: row.phone,
                email: row.email ?? null,
              })),
            );
          } catch {
            if (!cancelled) {
              setFailed(true);
              setContacts([]);
            }
          } finally {
            if (!cancelled) setLoading(false);
          }
        })();
      },
      search.trim() === "" ? 0 : 250,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search]);

  return (
    <div className="space-y-2">
      {selected ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-foreground">
          <span className="min-w-0 truncate">
            {dianContactOptionLabel(
              selected,
              t("contactSelectedFallback", { id: selected.id }),
            )}
          </span>
          {!disabled ? (
            <button
              type="button"
              onClick={() => onSelect(null)}
              className="text-xs font-medium text-primary hover:underline"
            >
              {t("contactClear")}
            </button>
          ) : null}
        </div>
      ) : null}
      {!disabled ? (
        <>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t("contactSearchPlaceholder")}
              className="pl-8"
              aria-label={t("contactSearchPlaceholder")}
            />
          </div>
          {failed ? (
            <p role="alert" className="text-xs text-destructive">
              {t("contactError")}
            </p>
          ) : loading ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              {t("contactLoading")}
            </p>
          ) : contacts.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("contactNone")}</p>
          ) : (
            <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border p-1">
              {contacts.map((contact) => (
                <li key={contact.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(contact)}
                    className={cn(
                      "w-full rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted",
                      selected?.id === contact.id
                        ? "bg-primary/10 text-primary"
                        : "text-foreground",
                    )}
                  >
                    {dianContactOptionLabel(
                      contact,
                      t("contactSelectedFallback", { id: contact.id }),
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
