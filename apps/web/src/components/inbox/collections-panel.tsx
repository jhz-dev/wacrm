"use client";

// ============================================================
// CollectionsPanel — botón/panel "Cobrar" del inbox (M4/E3B).
//
// Patrón de paneles del contact-sidebar: una sección con encabezado
// uppercase + acción. Gated por módulo con `RequireModule`
// (collections) — espejo cliente del `requireModule` de la ruta — y
// por rol admin (la RLS de payment_links, 065, solo deja insertar a
// admins; no mostramos un CTA que el backend rechazaría con 403).
//
// Flujo: monto prellenado desde el deal abierto del contacto (si
// existe) y nombre default desde el contacto; al crear, POST a
// /api/wompi/payment-links que además envía la URL al chat de la
// conversación (texto plano vía el core del composer). La respuesta
// trae `sent`: si el envío falló igual mostramos el link con copiar
// manual — el link creado no se pierde por un fallo de Meta.
//
// Ciclo de vida (migración 105): la lista de links del contacto trae
// `status`, `expires_at` y `cancelled_at`; los links `open` vigentes
// muestran vencimiento y botón Cancelar (POST .../[id]/cancel). La
// expiración local es perezosa: GET ya reporta `expired` cuando venció.
//
// Montos: el input es texto libre en PESOS (separadores ES:
// "90.000,50") y se convierte a CENTAVOS enteros con el helper puro
// `pesosToCents` (src/lib/collections/amounts) recién al enviar; la
// ruta revalida entero > 0. Nunca se manejan decimales de peso en
// el alambre.
// ============================================================

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Check, Copy, DollarSign, X } from "lucide-react";
import { toast } from "sonner";

import { RequireModule } from "@/components/auth/require-module";
import { Button } from "@/components/ui/button";
import { hasMinRole } from "@/lib/auth/roles";
import { pesosToCents } from "@/lib/collections/amounts";
import { getEffectivePaymentLinkStatus } from "@/lib/collections/lifecycle";
import { useAuth } from "@/hooks/use-auth";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import type { Contact, Deal } from "@/types";

import { ManualPaymentPanel } from "./manual-payment-panel";

interface CollectionsPanelProps {
  contact: Contact | null;
  /** Deals del contacto ya cargados por el sidebar (evita refetch). */
  deals: Deal[];
  /** Conversación activa — destino del envío automático del link. */
  conversationId: string | null;
}

interface CreatedLink {
  id?: string;
  url: string;
  sent: boolean;
  expiresAt?: string | null;
}

export interface PaymentLinkListItem {
  id: string;
  contact_id?: string | null;
  deal_id?: string | null;
  name: string;
  amount_cents: number;
  currency?: string | null;
  status: string;
  expires_at?: string | null;
  cancelled_at?: string | null;
  created_at?: string | null;
}

export function CollectionsPanel(props: CollectionsPanelProps) {
  const { accountRole } = useAuth();
  const canCollect = accountRole ? hasMinRole(accountRole, "admin") : false;
  return (
    <RequireModule module="collections">
      {canCollect ? <CollectionsPanelInner {...props} /> : null}
    </RequireModule>
  );
}

function formatLinkAmount(
  amountCents: number,
  currency: string | null | undefined,
  locale: string,
): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: currency || "COP",
      maximumFractionDigits: 0,
    }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toLocaleString(locale)} COP`;
  }
}

function formatLinkExpiry(iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "America/Bogota",
  }).format(date);
}

export function PaymentLinksList({
  links,
  onCancel,
  cancellingId = null,
  canCancel = true,
  now,
}: {
  links: PaymentLinkListItem[];
  onCancel: (id: string) => void | Promise<void>;
  cancellingId?: string | null;
  canCancel?: boolean;
  /** Clock seam for SSR/tests. */
  now?: Date;
}) {
  const t = useTranslations("Collections.panel");
  const locale = useLocale();
  const clock = now ?? new Date();
  const statusLabel = (status: string): string => {
    switch (status) {
      case "open":
        return t("statusOpen");
      case "paid":
        return t("statusPaid");
      case "expired":
        return t("statusExpired");
      case "cancelled":
        return t("statusCancelled");
      default:
        return status;
    }
  };
  if (links.length === 0) return null;
  return (
    <div className="mt-2 space-y-1.5">
      <p className="px-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
        {t("linksTitle")}
      </p>
      {links.map((link) => {
        const effective = getEffectivePaymentLinkStatus(link, clock);
        const isOpen = effective === "open";
        const expiryLabel = formatLinkExpiry(link.expires_at, locale);
        return (
          <div
            key={link.id}
            className="rounded-lg bg-muted px-2.5 py-2 text-xs"
            data-link-status={effective}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate font-medium text-foreground">
                {link.name}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {formatLinkAmount(link.amount_cents, link.currency, locale)}
              </span>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                <span className="font-medium">{statusLabel(effective)}</span>
                {isOpen && expiryLabel
                  ? ` · ${t("expiresAt", { date: expiryLabel })}`
                  : null}
              </span>
              {isOpen && canCancel && (
                <button
                  type="button"
                  onClick={() => void onCancel(link.id)}
                  disabled={cancellingId === link.id}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-red-400 transition-colors hover:bg-background hover:text-red-300 disabled:opacity-50"
                >
                  {cancellingId === link.id
                    ? t("cancelling")
                    : t("cancelLink")}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function CollectionsPanelInner({ contact, deals, conversationId }: CollectionsPanelProps) {
  const t = useTranslations("Collections.panel");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [dealId, setDealId] = useState<string | null>(null);
  const [name, setName] = useState("");
  /** Idempotencia (067): UNO por apertura de formulario — reintentos
   *  del mismo submit (doble click, retry de red) reusan la key y la
   *  ruta devuelve el link existente en vez de crear otro cobro. */
  const [requestId, setRequestId] = useState<string | null>(null);
  const [result, setResult] = useState<CreatedLink | null>(null);
  const [copied, setCopied] = useState(false);
  const [links, setLinks] = useState<PaymentLinkListItem[]>([]);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const contactId = contact?.id ?? null;
  const loadLinks = useCallback(async () => {
    if (!contactId) return;
    try {
      const res = await fetch("/api/wompi/payment-links?limit=50");
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as
        | { links?: PaymentLinkListItem[] }
        | null;
      if (res.ok && Array.isArray(data?.links)) {
        setLinks(data.links.filter((l) => l.contact_id === contactId));
      }
    } catch {
      // Lista best-effort: un fallo de red no rompe el formulario.
    }
  }, [contactId]);

  useEffect(() => {
    void loadLinks();
  }, [loadLinks]);

  if (!contact) return null;

  const displayName = contact.name?.trim() || contactHandle(contact);

  const handleOpen = () => {
    // Prefill: deal abierto del contacto (monto en pesos) + nombre del
    // contacto. `value` es NUMERIC(12,2); redondeamos a pesos enteros.
    const openDeal = deals.find((d) => (d.status ?? "open") === "open");
    setDealId(openDeal?.id ?? null);
    setAmount(openDeal ? String(Math.max(0, Math.round(Number(openDeal.value) || 0))) : "");
    setName(displayName);
    setRequestId(crypto.randomUUID());
    setResult(null);
    setCopied(false);
    setOpen(true);
  };

  const handleSubmit = async () => {
    // Conversión a centavos en helper PURO testeado (src/lib/collections/
    // amounts): acepta separadores ES ("90.000,50"), redondeo medio
    // arriba; null → entrada inválida. La ruta revalida entero > 0.
    const cents = pesosToCents(amount);
    if (cents === null) {
      toast.error(t("invalidAmount"));
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/wompi/payment-links", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactId: contact.id,
          dealId: dealId ?? undefined,
          amountCents: cents,
          name: name.trim() || displayName,
          conversationId: conversationId ?? undefined,
          requestId: requestId ?? undefined,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { id?: string; url?: string; sent?: boolean; expiresAt?: string | null; error?: string }
        | null;
      if (!res.ok || !data?.url) {
        toast.error(data?.error ?? t("createFailed"));
        return;
      }
      setResult({
        id: data.id,
        url: data.url,
        sent: data.sent === true,
        expiresAt: data.expiresAt ?? null,
      });
      setOpen(false);
      toast.success(data.sent ? t("sentToChat") : t("created"));
      void loadLinks();
    } catch {
      toast.error(t("createFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCancelLink = async (id: string) => {
    setCancellingId(id);
    try {
      const res = await fetch(`/api/wompi/payment-links/${id}/cancel`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => null)) as
        | { cancelledAt?: string; error?: string }
        | null;
      if (!res.ok) {
        toast.error(data?.error ?? t("cancelLinkFailed"));
        return;
      }
      setLinks((prev) =>
        prev.map((link) =>
          link.id === id
            ? {
                ...link,
                status: "cancelled",
                cancelled_at: data?.cancelledAt ?? new Date().toISOString(),
              }
            : link,
        ),
      );
      if (result?.id === id) setResult(null);
      toast.success(t("linkCancelled"));
    } catch {
      toast.error(t("cancelLinkFailed"));
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <DollarSign className="h-3 w-3" />
          {t("title")}
        </div>
        {!open && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={handleOpen}
          >
            {t("open")}
          </Button>
        )}
      </div>

      {open && (
        <div className="mt-2 space-y-2 rounded-lg bg-muted p-3">
          <label className="block">
            <span className="text-xs text-muted-foreground">{t("amountLabel")}</span>
            <input
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="90.000"
              autoFocus
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-primary/50"
            />
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground">{t("nameLabel")}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("namePlaceholder")}
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-primary/50"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setOpen(false)}
              disabled={busy}
            >
              <X className="mr-1 h-3 w-3" />
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              className="h-7 bg-primary px-2 text-xs hover:bg-primary/90"
              onClick={() => void handleSubmit()}
              disabled={busy || !amount}
            >
              {busy ? t("creating") : t("submit")}
            </Button>
          </div>
        </div>
      )}

      {result && (
        <div className="mt-2 rounded-lg bg-muted p-3">
          {!result.sent && (
            <p className="text-xs text-amber-500">{t("notSent")}</p>
          )}
          <div className="mt-1 flex items-center gap-2">
            <a
              href={result.url}
              target="_blank"
              rel="noopener noreferrer"
              className="min-w-0 flex-1 truncate text-xs text-primary underline"
            >
              {result.url}
            </a>
            <button
              type="button"
              onClick={() => void handleCopy()}
              aria-label={t("copy")}
              title={t("copy")}
              style={{ cursor: "pointer" }}
              className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-background"
            >
              {copied ? (
                <Check className="h-3 w-3 text-primary" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
            </button>
          </div>
          {result.expiresAt && (
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t("statusOpen")} ·{" "}
              {t("expiresAt", {
                date: formatLinkExpiry(result.expiresAt, locale),
              })}
            </p>
          )}
        </div>
      )}

      <PaymentLinksList
        links={links.slice(0, 5)}
        onCancel={handleCancelLink}
        cancellingId={cancellingId}
      />

      <ManualPaymentPanel
        contact={contact}
        deals={deals}
        conversationId={conversationId}
      />
    </div>
  );
}
