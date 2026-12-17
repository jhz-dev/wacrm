"use client";

// ============================================================
// Onboarding "WhatsApp templates" step.
//
// The container loads GET /api/whatsapp/templates/catalog for the
// current UI locale and lets an account admin select starter templates
// and submit them sequentially via POST /api/onboarding/templates.
// The pure TemplatesStepBody is exported separately so it can be
// tested with renderToStaticMarkup (no jsdom).
// ============================================================

import { useEffect, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { Check, LayoutTemplate, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { completeTemplatesStep } from "@/lib/onboarding/wizard";
import {
  MAX_TEMPLATE_CATALOG_SELECTION,
  renderTemplatePreview,
  validateCatalogSelection,
  type TemplateCatalogItem,
  type TemplateCatalogResponse,
  type TemplateSubmissionResult,
} from "@/lib/whatsapp/template-catalog";

export interface TemplatesStepBodyProps {
  catalog: TemplateCatalogResponse | null;
  loading?: boolean;
  loadError?: string | null;
  forbidden?: boolean;
  whatsappConnected: boolean;
  selected: string[];
  submitting?: boolean;
  results?: TemplateSubmissionResult[] | null;
  submitError?: string | null;
  marking?: boolean;
  markError?: string | null;
  onToggle: (slug: string) => void;
  onSubmit: () => void;
  onComplete: () => void;
  onSkip: () => void;
  onRetry: () => void;
}

export function TemplatesStepBody({
  catalog,
  loading = false,
  loadError = null,
  forbidden = false,
  whatsappConnected,
  selected,
  submitting = false,
  results = null,
  submitError = null,
  marking = false,
  markError = null,
  onToggle,
  onSubmit,
  onComplete,
  onSkip,
  onRetry,
}: TemplatesStepBodyProps) {
  const t = useTranslations("Onboarding.templates");
  const canSubmit = Boolean(catalog?.can_submit) && !forbidden;
  const needsAdmin = forbidden || (catalog !== null && !catalog.can_submit);
  const submitDisabled =
    selected.length === 0 ||
    !canSubmit ||
    !whatsappConnected ||
    submitting ||
    marking ||
    loading ||
    !catalog;

  const itemLabel = (slug: string) =>
    t.has(`items.${slug}.title`) ? t(`items.${slug}.title`) : slug;
  const itemDescription = (slug: string) =>
    t.has(`items.${slug}.description`) ? t(`items.${slug}.description`) : null;
  const categoryLabel = (category: string) =>
    t.has(`categories.${category}`) ? t(`categories.${category}`) : category;
  const statusLabel = (status: string | null) => {
    const key = status ?? "DRAFT";
    return t.has(`statuses.${key}`) ? t(`statuses.${key}`) : key;
  };

  return (
    <div className="space-y-4">
      {loadError ? (
        <div className="flex flex-col items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p role="alert" className="text-sm text-destructive">
            {loadError}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t("retry")}
          </Button>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          <span>{t("loading")}</span>
        </div>
      ) : null}

      {needsAdmin ? (
        <p
          role="status"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {t("needsAdmin")}
        </p>
      ) : null}

      {!whatsappConnected ? (
        <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
          <p role="status">{t("whatsappNotConnected")}</p>
          <Link
            href="/settings?tab=whatsapp"
            className="font-medium underline underline-offset-2"
          >
            {t("openWhatsappSettings")}
          </Link>
        </div>
      ) : null}

      {catalog && catalog.templates.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("empty")}</p>
      ) : null}

      {catalog && catalog.templates.length > 0 ? (
        <>
          <div className="space-y-3">
            {catalog.templates.map((item) => (
              <TemplateCard
                key={item.slug}
                item={item}
                selected={!item.account_template && selected.includes(item.slug)}
                disabled={Boolean(item.account_template) || submitting || marking}
                label={itemLabel(item.slug)}
                description={itemDescription(item.slug)}
                categoryLabel={categoryLabel(item.category)}
                statusLabel={statusLabel(item.account_template?.status ?? null)}
                previewLabel={t("previewLabel")}
                alreadyExistsLabel={t("alreadyExists")}
                onToggle={() => onToggle(item.slug)}
              />
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{t("selectedCount", { count: selected.length })}</span>
            <span>
              {t("limitHint", { max: MAX_TEMPLATE_CATALOG_SELECTION })}
            </span>
          </div>

          {submitError ? (
            <p role="alert" className="text-sm text-destructive">
              {submitError}
            </p>
          ) : null}

          {results && results.length > 0 ? (
            <div className="space-y-2 rounded-md border border-border p-3">
              <h3 className="text-sm font-medium text-foreground">
                {t("resultsTitle")}
              </h3>
              <ul className="space-y-1.5">
                {results.map((result) => {
                  const item = catalog.templates.find(
                    (template) => template.slug === result.slug,
                  );
                  const label = item
                    ? itemLabel(item.slug)
                    : result.slug;
                  return (
                    <li
                      key={result.slug}
                      className="flex flex-wrap items-start justify-between gap-2 text-xs"
                    >
                      <span className="font-medium text-foreground">{label}</span>
                      <span
                        className={cn(
                          result.ok ? "text-status-good" : "text-destructive",
                        )}
                      >
                        {t(`results.${result.status}`)}
                        {result.error ? `: ${result.error}` : ""}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              onClick={onSubmit}
              disabled={submitDisabled}
            >
              {submitting ? t("submitting") : t("submit")}
            </Button>
          </div>
        </>
      ) : null}

      {markError ? (
        <p role="alert" className="text-sm text-destructive">
          {markError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onSkip}
          disabled={submitting || marking}
        >
          {t("skipStep")}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={onComplete}
          disabled={submitting || marking}
        >
          {marking ? t("continuing") : t("continue")}
        </Button>
      </div>
    </div>
  );
}

function TemplateCard({
  item,
  selected,
  disabled,
  label,
  description,
  categoryLabel,
  statusLabel,
  previewLabel,
  alreadyExistsLabel,
  onToggle,
}: {
  item: TemplateCatalogItem;
  selected: boolean;
  disabled: boolean;
  label: string;
  description: string | null;
  categoryLabel: string;
  statusLabel: string;
  previewLabel: string;
  alreadyExistsLabel: string;
  onToggle: () => void;
}) {
  const preview = renderTemplatePreview(item.body_text, item.sample_values);
  const existing = item.account_template;

  return (
    <div
      className={cn(
        "rounded-xl border p-4 transition-colors",
        existing
          ? "border-border bg-muted/20 opacity-90"
          : selected
            ? "border-primary bg-primary/5"
            : "border-border hover:border-primary/40",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={selected}
        disabled={disabled}
        className="flex w-full items-start gap-3 text-left disabled:cursor-not-allowed"
      >
        <span
          className={cn(
            "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
            selected
              ? "border-primary bg-primary text-primary-foreground"
              : "border-border",
          )}
          aria-hidden
        >
          {selected ? <Check className="size-3" /> : null}
        </span>
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              <LayoutTemplate className="size-4 text-primary" aria-hidden />
              {label}
            </span>
            <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground">
              {categoryLabel}
            </span>
            {existing ? (
              <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
                {statusLabel}
              </span>
            ) : null}
          </span>
          {description ? (
            <span className="block text-xs text-muted-foreground">
              {description}
            </span>
          ) : null}
          {existing ? (
            <span className="block text-[11px] font-medium text-muted-foreground">
              {alreadyExistsLabel}
            </span>
          ) : null}
        </span>
      </button>

      <div className="mt-3 rounded-lg border border-border bg-background/60 p-3">
        <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {previewLabel}
        </p>
        <p className="whitespace-pre-wrap text-xs text-foreground">
          {preview}
        </p>
      </div>
    </div>
  );
}

export interface TemplatesStepProps {
  /** Preloaded catalog (used by SSR tests / previews). */
  initialCatalog?: TemplateCatalogResponse | null;
  initialSelected?: string[];
  whatsappConnected: boolean;
  onCompleted?: () => void;
}

export function TemplatesStep({
  initialCatalog = null,
  initialSelected = [],
  whatsappConnected,
  onCompleted,
}: TemplatesStepProps) {
  const t = useTranslations("Onboarding.templates");
  const locale = useLocale();

  const [catalog, setCatalog] = useState<TemplateCatalogResponse | null>(
    initialCatalog,
  );
  const [loading, setLoading] = useState<boolean>(!initialCatalog);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState<TemplateSubmissionResult[] | null>(
    null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCatalog) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setForbidden(false);

    (async () => {
      try {
        const res = await fetch(
          `/api/whatsapp/templates/catalog?locale=${encodeURIComponent(locale)}`,
        );
        if (cancelled) return;
        if (res.status === 403) {
          setForbidden(true);
          setCatalog(null);
          setLoading(false);
          return;
        }
        if (!res.ok) {
          let message = t("loadFailed");
          try {
            const body = (await res.json()) as { error?: unknown };
            if (typeof body?.error === "string" && body.error.length > 0) {
              message = body.error;
            }
          } catch {
            // non-JSON error body — keep the fallback
          }
          if (!cancelled) {
            setLoadError(message);
            setCatalog(null);
            setLoading(false);
          }
          return;
        }
        const data = (await res.json()) as TemplateCatalogResponse;
        if (!cancelled) {
          setCatalog(data);
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setLoadError(t("loadFailed"));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [initialCatalog, locale, reloadToken, t]);

  const handleToggle = (slug: string) => {
    const item = catalog?.templates.find((template) => template.slug === slug);
    if (!item || item.account_template) return;
    setSelected((prev) => {
      if (prev.includes(slug)) return prev.filter((s) => s !== slug);
      if (prev.length >= MAX_TEMPLATE_CATALOG_SELECTION) return prev;
      return [...prev, slug];
    });
  };

  const handleSubmit = async () => {
    const validation = validateCatalogSelection(selected);
    if (!validation.ok) {
      setSubmitError(t("submitFailed"));
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    setResults(null);
    try {
      const res = await fetch("/api/onboarding/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale, slugs: validation.slugs }),
      });
      if (!res.ok) {
        let message = t("submitFailed");
        try {
          const body = (await res.json()) as { error?: unknown };
          if (typeof body?.error === "string" && body.error.length > 0) {
            message = body.error;
          }
        } catch {
          // non-JSON error body — keep the fallback
        }
        setSubmitError(message);
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        results?: unknown;
      } | null;
      if (!data || !Array.isArray(data.results)) {
        setSubmitError(t("invalidResponse"));
        return;
      }
      setResults(data.results as TemplateSubmissionResult[]);
    } catch {
      setSubmitError(t("submitFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleComplete = async () => {
    setMarking(true);
    setMarkError(null);
    try {
      await completeTemplatesStep();
      onCompleted?.();
    } catch (err) {
      setMarkError(err instanceof Error ? err.message : t("completeFailed"));
    } finally {
      setMarking(false);
    }
  };

  return (
    <TemplatesStepBody
      catalog={catalog}
      loading={loading}
      loadError={loadError}
      forbidden={forbidden}
      whatsappConnected={whatsappConnected}
      selected={selected}
      submitting={submitting}
      results={results}
      submitError={submitError}
      marking={marking}
      markError={markError}
      onToggle={handleToggle}
      onSubmit={() => void handleSubmit()}
      onComplete={() => void handleComplete()}
      onSkip={() => void handleComplete()}
      onRetry={() => setReloadToken((token) => token + 1)}
    />
  );
}
