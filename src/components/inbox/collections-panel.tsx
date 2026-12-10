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
// Montos: el input es texto libre en PESOS (separadores ES:
// "90.000,50") y se convierte a CENTAVOS enteros con el helper puro
// `pesosToCents` (src/lib/collections/amounts) recién al enviar; la
// ruta revalida entero > 0. Nunca se manejan decimales de peso en
// el alambre.
// ============================================================

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, Copy, DollarSign, X } from "lucide-react";
import { toast } from "sonner";

import { RequireModule } from "@/components/auth/require-module";
import { Button } from "@/components/ui/button";
import { hasMinRole } from "@/lib/auth/roles";
import { pesosToCents } from "@/lib/collections/amounts";
import { useAuth } from "@/hooks/use-auth";
import { contactHandle } from "@/lib/whatsapp/wa-identity";
import type { Contact, Deal } from "@/types";

interface CollectionsPanelProps {
  contact: Contact | null;
  /** Deals del contacto ya cargados por el sidebar (evita refetch). */
  deals: Deal[];
  /** Conversación activa — destino del envío automático del link. */
  conversationId: string | null;
}

interface CreatedLink {
  url: string;
  sent: boolean;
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

function CollectionsPanelInner({ contact, deals, conversationId }: CollectionsPanelProps) {
  const t = useTranslations("Collections.panel");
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
        | { url?: string; sent?: boolean; error?: string }
        | null;
      if (!res.ok || !data?.url) {
        toast.error(data?.error ?? t("createFailed"));
        return;
      }
      setResult({ url: data.url, sent: data.sent === true });
      setOpen(false);
      toast.success(data.sent ? t("sentToChat") : t("created"));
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
        </div>
      )}
    </div>
  );
}
