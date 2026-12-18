"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Check, LayoutTemplate, Loader2, Sparkles } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { templateStatusConfig } from "@/lib/template-status";
import {
  MAX_TEMPLATE_CATALOG_SELECTION,
  renderTemplatePreview,
  validateCatalogSelection,
  type TemplateCatalogResponse,
  type TemplateSubmissionResult,
} from "@/lib/whatsapp/template-catalog";
import type { MessageTemplateStatus, TemplateSampleValues } from "@/types";

export interface SuggestedTemplatesBodyProps {
  catalog: TemplateCatalogResponse | null;
  loading?: boolean;
  loadError?: string | null;
  forbidden?: boolean;
  selected: string[];
  submitting?: boolean;
  results?: TemplateSubmissionResult[] | null;
  resultLabels?: Record<string, string> | null;
  submitError?: string | null;
  onToggle: (slug: string) => void;
  onSubmit: () => void;
  onRetry: () => void;
}

export function SuggestedTemplatesBody({
  catalog,
  loading = false,
  loadError = null,
  forbidden = false,
  selected,
  submitting = false,
  results = null,
  resultLabels = null,
  submitError = null,
  onToggle,
  onSubmit,
  onRetry,
}: SuggestedTemplatesBodyProps) {
  const t = useTranslations("Settings.templates.suggested");
  const tCat = useTranslations("Onboarding.templates");
  const canSubmit = Boolean(catalog?.can_submit) && !forbidden;
  const submitDisabled =
    selected.length === 0 ||
    !canSubmit ||
    submitting ||
    loading ||
    !catalog;
  const suggestions = catalog?.suggestions ?? [];
  const succeeded = new Set(
    (results ?? []).filter((result) => result.ok).map((result) => result.slug),
  );

  const itemLabel = (slug: string) =>
    tCat.has(`items.${slug}.title`) ? tCat(`items.${slug}.title`) : slug;
  const itemDescription = (slug: string) =>
    tCat.has(`items.${slug}.description`)
      ? tCat(`items.${slug}.description`)
      : null;
  const categoryLabel = (category: string) =>
    tCat.has(`categories.${category}`) ? tCat(`categories.${category}`) : category;
  const statusLabel = (status: string) =>
    tCat.has(`statuses.${status}`) ? tCat(`statuses.${status}`) : status;
  const resultLabel = (slug: string) => {
    if (catalog?.templates.some((item) => item.slug === slug)) {
      return itemLabel(slug);
    }
    const suggestion = suggestions.find((item) => item.slug === slug);
    if (suggestion) return suggestion.title;
    return slug;
  };
  const hasContent =
    !forbidden &&
    ((catalog !== null && catalog.templates.length > 0) ||
      suggestions.length > 0);

  return (
    <div className="space-y-4" data-suggested-templates>
      <div>
        <h3 className="text-sm font-semibold text-foreground">
          {t("title")}
        </h3>
        <p className="mt-1 max-w-[62ch] text-xs leading-relaxed text-muted-foreground">
          {t("description")}
        </p>
      </div>

      {loadError ? (
        <div className="flex flex-col items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <p role="alert" className="text-xs text-destructive">
            {loadError}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {tCat("retry")}
          </Button>
        </div>
      ) : null}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          <span>{tCat("loading")}</span>
        </div>
      ) : null}

      {forbidden || (catalog !== null && !catalog.can_submit) ? (
        <p
          role="status"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          {t("adminsOnly")}
        </p>
      ) : null}

      {!forbidden && suggestions.length > 0 ? (
        <section className="space-y-3" aria-labelledby="settings-ai-suggestions">
          <div>
            <h4
              id="settings-ai-suggestions"
              className="flex items-center gap-1.5 text-sm font-medium text-foreground"
            >
              <Sparkles className="size-4 text-primary" aria-hidden />
              {tCat("aiTitle")}
            </h4>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {tCat("aiHint")}
            </p>
          </div>
          <div className="grid gap-3 xl:grid-cols-2">
            {suggestions.map((item) => {
              const done = succeeded.has(item.slug);
              return (
                <SuggestedTemplateCard
                  key={`ai-${item.slug}`}
                  bodyText={item.body_text}
                  sampleValues={item.sample_values}
                  selected={!done && selected.includes(item.slug)}
                  disabled={done || submitting}
                  existing={false}
                  label={item.title}
                  description={item.description}
                  categoryLabel={categoryLabel(item.category)}
                  statusLabel={done ? tCat("results.submitted") : null}
                  statusTone={done ? "PENDING" : null}
                  previewLabel={tCat("previewLabel")}
                  alreadyExistsLabel={tCat("alreadyExists")}
                  onToggle={() => onToggle(item.slug)}
                />
              );
            })}
          </div>
        </section>
      ) : null}

      {catalog && catalog.templates.length === 0 && suggestions.length === 0 ? (
        <p className="text-xs text-muted-foreground">{tCat("empty")}</p>
      ) : null}

      {!forbidden && catalog && catalog.templates.length > 0 ? (
        <section className="space-y-3">
          {suggestions.length > 0 ? (
            <h4 className="text-sm font-medium text-foreground">
              {tCat("generalTitle")}
            </h4>
          ) : null}
          <div className="grid gap-3 xl:grid-cols-2">
            {catalog.templates.map((item) => {
              const existing = item.account_template;
              const statusKey = (existing?.status ?? "DRAFT") as MessageTemplateStatus;
              return (
                <SuggestedTemplateCard
                  key={item.slug}
                  bodyText={item.body_text}
                  sampleValues={item.sample_values}
                  selected={!existing && selected.includes(item.slug)}
                  disabled={Boolean(existing) || submitting}
                  existing={Boolean(existing)}
                  label={itemLabel(item.slug)}
                  description={itemDescription(item.slug)}
                  categoryLabel={categoryLabel(item.category)}
                  statusLabel={
                    existing ? statusLabel(existing.status ?? statusKey) : null
                  }
                  statusTone={existing ? statusKey : null}
                  previewLabel={tCat("previewLabel")}
                  alreadyExistsLabel={tCat("alreadyExists")}
                  onToggle={() => onToggle(item.slug)}
                />
              );
            })}
          </div>
        </section>
      ) : null}

      {hasContent ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{tCat("selectedCount", { count: selected.length })}</span>
            <span>
              {tCat("limitHint", { max: MAX_TEMPLATE_CATALOG_SELECTION })}
            </span>
          </div>

          {submitError ? (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          ) : null}

          {results && results.length > 0 ? (
            <div className="space-y-2 rounded-md border border-border p-3">
              <h4 className="text-xs font-medium text-foreground">
                {tCat("resultsTitle")}
              </h4>
              <ul className="space-y-1.5">
                {results.map((result) => (
                  <li
                    key={result.slug}
                    className="flex flex-wrap items-start justify-between gap-2 text-xs"
                  >
                    <span className="font-medium text-foreground">
                      {resultLabels?.[result.slug] ?? resultLabel(result.slug)}
                    </span>
                    <span
                      className={cn(
                        result.ok ? "text-status-good" : "text-destructive",
                      )}
                    >
                      {tCat(`results.${result.status}`)}
                      {result.error ? `: ${result.error}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              onClick={onSubmit}
              disabled={submitDisabled}
            >
              {submitting ? tCat("submitting") : tCat("submit")}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function SuggestedTemplateCard({
  bodyText,
  sampleValues,
  selected,
  disabled,
  existing,
  label,
  description,
  categoryLabel,
  statusLabel,
  statusTone = null,
  previewLabel,
  alreadyExistsLabel,
  onToggle,
}: {
  bodyText: string;
  sampleValues: TemplateSampleValues | null | undefined;
  selected: boolean;
  disabled: boolean;
  existing: boolean;
  label: string;
  description: string | null;
  categoryLabel: string;
  statusLabel: string | null;
  statusTone?: MessageTemplateStatus | null;
  previewLabel: string;
  alreadyExistsLabel: string;
  onToggle: () => void;
}) {
  const preview = renderTemplatePreview(bodyText, sampleValues);
  const statusClasses =
    templateStatusConfig[statusTone ?? "DRAFT"]?.classes ??
    templateStatusConfig.DRAFT.classes;

  return (
    <div
      className={cn(
        "rounded-xl border p-4 transition-colors",
        existing
          ? "border-border bg-muted/20"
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
            selected ? "border-primary bg-primary text-primary-foreground" : "border-border",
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
            <Badge className="border border-border text-[10px] text-muted-foreground">
              {categoryLabel}
            </Badge>
            {statusLabel ? (
              <Badge className={`border text-[10px] ${statusClasses}`}>
                {statusLabel}
              </Badge>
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
        <p className="whitespace-pre-wrap text-xs text-foreground">{preview}</p>
      </div>
    </div>
  );
}

export interface SuggestedTemplatesPanelProps {
  /** Called after a successful batch so the parent can refresh its list. */
  onTemplatesChanged?: () => void;
}

export function SuggestedTemplatesPanel({
  onTemplatesChanged,
}: SuggestedTemplatesPanelProps) {
  const locale = useLocale();
  const tCat = useTranslations("Onboarding.templates");
  const [catalog, setCatalog] = useState<TemplateCatalogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [results, setResults] = useState<TemplateSubmissionResult[] | null>(null);
  const [resultLabels, setResultLabels] = useState<Record<string, string> | null>(
    null,
  );
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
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
          let message = tCat("loadFailed");
          try {
            const body = (await res.json()) as { error?: unknown };
            if (typeof body?.error === "string" && body.error.length > 0) {
              message = body.error;
            }
          } catch {
            // non-JSON error body — keep fallback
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
          setSelected((prev) =>
            prev.filter((slug) => {
              const catalogItem = data.templates.find(
                (item) => item.slug === slug,
              );
              if (catalogItem) return !catalogItem.account_template;
              return Boolean(
                data.suggestions?.some((item) => item.slug === slug),
              );
            }),
          );
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setLoadError(tCat("loadFailed"));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [locale, reloadToken, tCat]);

  const handleToggle = (slug: string) => {
    const catalogItem = catalog?.templates.find(
      (template) => template.slug === slug,
    );
    const suggestion = catalog?.suggestions?.find(
      (item) => item.slug === slug,
    );
    if (catalogItem?.account_template) return;
    if (!catalogItem && !suggestion) return;
    setSelected((prev) => {
      if (prev.includes(slug)) return prev.filter((s) => s !== slug);
      if (prev.length >= MAX_TEMPLATE_CATALOG_SELECTION) return prev;
      return [...prev, slug];
    });
  };

  const handleSubmit = async () => {
    const catalogSlugs = new Set(
      (catalog?.templates ?? []).map((item) => item.slug),
    );
    const suggestionNames = new Set(
      (catalog?.suggestions ?? []).map((item) => item.slug),
    );
    const selectedSlugs = selected.filter((slug) => catalogSlugs.has(slug));
    const selectedSuggestions = selected.filter((slug) =>
      suggestionNames.has(slug),
    );
    const slugValidation =
      selectedSlugs.length > 0
        ? validateCatalogSelection(selectedSlugs)
        : { ok: true as const, slugs: [] as string[] };
    const suggestionValidation =
      selectedSuggestions.length > 0
        ? validateCatalogSelection(selectedSuggestions)
        : { ok: true as const, slugs: [] as string[] };
    if (
      !slugValidation.ok ||
      !suggestionValidation.ok ||
      selectedSlugs.length + selectedSuggestions.length === 0 ||
      slugValidation.slugs.length + suggestionValidation.slugs.length >
        MAX_TEMPLATE_CATALOG_SELECTION
    ) {
      setSubmitError(tCat("submitFailed"));
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    setResults(null);
    setResultLabels(null);
    try {
      const res = await fetch("/api/whatsapp/templates/catalog/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          locale,
          ...(slugValidation.slugs.length > 0
            ? { slugs: slugValidation.slugs }
            : {}),
          ...(suggestionValidation.slugs.length > 0
            ? { suggestions: suggestionValidation.slugs }
            : {}),
        }),
      });
      if (!res.ok) {
        let message = tCat("submitFailed");
        try {
          const body = (await res.json()) as { error?: unknown };
          if (typeof body?.error === "string" && body.error.length > 0) {
            message = body.error;
          }
        } catch {
          // non-JSON error body — keep fallback
        }
        setSubmitError(message);
        return;
      }
      const data = (await res.json().catch(() => null)) as {
        results?: unknown;
      } | null;
      if (!data || !Array.isArray(data.results)) {
        setSubmitError(tCat("invalidResponse"));
        return;
      }
      const nextResults = data.results as TemplateSubmissionResult[];
      const labels: Record<string, string> = {};
      for (const result of nextResults) {
        const catalogItem = catalog?.templates.find(
          (item) => item.slug === result.slug,
        );
        if (catalogItem) {
          labels[result.slug] = tCat.has(
            `items.${catalogItem.slug}.title`,
          )
            ? tCat(`items.${catalogItem.slug}.title`)
            : catalogItem.slug;
        } else {
          const suggestion = catalog?.suggestions?.find(
            (item) => item.slug === result.slug,
          );
          labels[result.slug] = suggestion
            ? suggestion.title
            : result.slug;
        }
      }
      setResultLabels(labels);
      setResults(nextResults);
      const failedSlugs = nextResults
        .filter((result) => !result.ok && result.status === "failed")
        .map((result) => result.slug);
      setSelected(failedSlugs);
      if (nextResults.some((result) => result.ok)) {
        onTemplatesChanged?.();
      }
      setReloadToken((token) => token + 1);
    } catch {
      setSubmitError(tCat("submitFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SuggestedTemplatesBody
      catalog={catalog}
      loading={loading}
      loadError={loadError}
      forbidden={forbidden}
      selected={selected}
      submitting={submitting}
      results={results}
      resultLabels={resultLabels}
      submitError={submitError}
      onToggle={handleToggle}
      onSubmit={() => void handleSubmit()}
      onRetry={() => setReloadToken((token) => token + 1)}
    />
  );
}
