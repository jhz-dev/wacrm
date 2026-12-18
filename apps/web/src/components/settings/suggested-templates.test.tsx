import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type {
  TemplateCatalogResponse,
  TemplateSubmissionResult,
} from "@/lib/whatsapp/template-catalog";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import {
  SuggestedTemplatesBody,
  type SuggestedTemplatesBodyProps,
} from "./suggested-templates";

const t = esMessages.Onboarding.templates;
const s = esMessages.Settings.templates.suggested;

const CATALOG: TemplateCatalogResponse = {
  locale: "es",
  language: "es_CO",
  can_submit: true,
  templates: [
    {
      slug: "appointment_reminder",
      name: "appointment_reminder",
      category: "Utility",
      language: "es_CO",
      header_type: null,
      header_content: null,
      body_text:
        "Hola {{1}}, te recordamos tu cita de {{2}} el {{3}}. Si necesitas cambiarla, responde a este mensaje.",
      footer_text: null,
      buttons: null,
      sample_values: {
        body: ["Ana", "Corte de cabello", "viernes 19 de diciembre a las 10:00 a. m."],
      },
      account_template: {
        id: "tpl-appointment",
        status: "PENDING",
        meta_template_id: "meta-appointment",
        rejection_reason: null,
        submission_error: null,
      },
    },
    {
      slug: "payment_reminder",
      name: "payment_reminder",
      category: "Utility",
      language: "es_CO",
      header_type: null,
      header_content: null,
      body_text:
        "Hola {{1}}, te recordamos que el pago de {{2}} está pendiente. Puedes responder a este mensaje cuando lo hagas.",
      footer_text: null,
      buttons: null,
      sample_values: { body: ["Ana", "$120.000"] },
      account_template: null,
    },
    {
      slug: "quote_followup",
      name: "quote_followup",
      category: "Utility",
      language: "es_CO",
      header_type: null,
      header_content: null,
      body_text:
        "Hola {{1}}, te compartimos la cotización de {{2}}. ¿Quieres agendar o resolver alguna duda? Responde a este mensaje.",
      footer_text: null,
      buttons: null,
      sample_values: { body: ["Ana", "plan mensual"] },
      account_template: null,
    },
    {
      slug: "order_ready",
      name: "order_ready",
      category: "Utility",
      language: "es_CO",
      header_type: null,
      header_content: null,
      body_text:
        "Hola {{1}}, tu pedido de {{2}} está listo. Puedes responder a este mensaje para coordinar la entrega.",
      footer_text: null,
      buttons: null,
      sample_values: { body: ["Ana", "café molido 500 g"] },
      account_template: null,
    },
  ],
};

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function body(props: Partial<SuggestedTemplatesBodyProps> = {}): string {
  return render(
    <SuggestedTemplatesBody
      catalog={CATALOG}
      selected={[]}
      onToggle={vi.fn()}
      onSubmit={vi.fn()}
      onRetry={vi.fn()}
      {...props}
    />,
  );
}

describe("SuggestedTemplatesBody — Settings section", () => {
  it("renders the section header and all catalog cards with localized labels", () => {
    const html = body();
    expect(html).toContain(s.title);
    expect(html).toContain(s.description);
    for (const slug of [
      "appointment_reminder",
      "payment_reminder",
      "quote_followup",
      "order_ready",
    ] as const) {
      expect(html).toContain(t.items[slug].title);
      expect(html).toContain(t.items[slug].description);
    }
    expect(html).toContain(t.categories.Utility);
    expect(html).toContain(t.previewLabel);
    expect(html).toContain("Hola Ana, te recordamos tu cita de Corte de cabello");
    expect(html).not.toContain("{{1}}");
    expect(html).not.toContain("Settings.templates.suggested.");
  });

  it("shows existing account templates as disabled with status and already-exists copy", () => {
    const html = body();
    expect(html).toContain(t.statuses.PENDING);
    expect(html).toContain(t.alreadyExists);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*disabled/);
  });

  it("enables the CTA with selected templates and shows count", () => {
    const html = body({ selected: ["payment_reminder", "order_ready"] });
    expect(html).toContain("2 seleccionadas");
    expect(html).toContain("hasta 10 plantillas");
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta).not.toBeNull();
    expect(cta?.[0]).not.toContain('disabled=""');
  });

  it("disables the CTA with no selection", () => {
    const html = body();
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta?.[0]).toContain('disabled=""');
  });

  it("explains admin-only access for non-admin roles and 403", () => {
    const restricted = body({
      catalog: { ...CATALOG, can_submit: false },
      selected: ["payment_reminder"],
    });
    expect(restricted).toContain(s.adminsOnly);
    expect(restricted.match(/<button[^>]*>Crear en Meta<\/button>/)?.[0]).toContain(
      'disabled=""',
    );

    const forbidden = body({ catalog: null, forbidden: true });
    expect(forbidden).toContain(s.adminsOnly);
    expect(forbidden).not.toContain("Crear en Meta");
  });

  it("renders AI suggestions above general templates with localized headings", () => {
    const html = body({
      catalog: {
        ...CATALOG,
        suggestions: [
          {
            slug: "recordatorio_cita",
            name: "recordatorio_cita",
            title: "Recordatorio de cita",
            description: "Recordatorio personalizado para tu negocio.",
            category: "Utility",
            language: "es_CO",
            body_text: "Hola {{1}}, te esperamos el {{2}}.",
            sample_values: { body: ["Ana", "viernes"] },
          },
        ],
      },
      selected: ["recordatorio_cita"],
    });
    expect(html).toContain(t.aiTitle);
    expect(html).toContain(t.aiHint);
    expect(html).toContain("Recordatorio personalizado para tu negocio.");
    expect(html).toContain(t.generalTitle);
    expect(html).toContain("Hola Ana, te esperamos el viernes.");
    expect(html).toContain("1 seleccionada");
  });

  it("renders loading, load error with retry, and empty catalog states", () => {
    expect(body({ catalog: null, loading: true })).toContain(t.loading);

    const failed = body({ catalog: null, loadError: "No carga" });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("No carga");
    expect(failed).toContain(t.retry);

    expect(body({ catalog: { ...CATALOG, templates: [] } })).toContain(t.empty);
  });

  it("shows submitting state, per-item results, and submit errors", () => {
    const results: TemplateSubmissionResult[] = [
      {
        slug: "payment_reminder",
        ok: true,
        status: "submitted",
        template: { id: "tpl-1", status: "PENDING", meta_template_id: "meta-1" },
      },
      {
        slug: "quote_followup",
        ok: false,
        status: "failed",
        error: "Meta said no",
      },
      { slug: "order_ready", ok: false, status: "skipped", error: "rate limit" },
    ];
    const html = body({
      submitting: true,
      selected: ["payment_reminder"],
      results,
      submitError: "Falló el envío",
    });
    expect(html).toContain(t.submitting);
    expect(html).toContain(t.resultsTitle);
    expect(html).toContain(t.results.submitted);
    expect(html).toContain(t.results.failed);
    expect(html).toContain(t.results.skipped);
    expect(html).toContain("Meta said no");
    expect(html).toContain("Falló el envío");
    expect(html.match(/<button[^>]*>Creando…<\/button>/)?.[0]).toContain(
      'disabled=""',
    );
  });
});
