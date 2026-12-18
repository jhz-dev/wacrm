import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type {
  TemplateCatalogResponse,
  TemplateSubmissionResult,
  TemplateSuggestionItem,
} from "@/lib/whatsapp/template-catalog";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import {
  TemplatesStep,
  TemplatesStepBody,
  type TemplatesStepBodyProps,
} from "./templates-step";

const t = esMessages.Onboarding.templates;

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
      account_template: null,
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
      account_template: {
        id: "tpl-order",
        status: "APPROVED",
        meta_template_id: "meta-order",
        rejection_reason: null,
        submission_error: null,
      },
    },
  ],
};

const SUGGESTIONS: TemplateSuggestionItem[] = [
  {
    slug: "recordatorio_cita",
    name: "recordatorio_cita",
    title: "Recordatorio de cita",
    description: "Un recordatorio personalizado para tu negocio.",
    category: "Utility",
    language: "es_CO",
    body_text: "Hola {{1}}, te esperamos en tu cita de {{2}}.",
    sample_values: { body: ["Ana", "corte de cabello"] },
  },
];

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function body(props: Partial<TemplatesStepBodyProps> = {}): string {
  return render(
    <TemplatesStepBody
      catalog={CATALOG}
      whatsappConnected
      selected={[]}
      onToggle={vi.fn()}
      onSubmit={vi.fn()}
      onComplete={vi.fn()}
      onSkip={vi.fn()}
      onRetry={vi.fn()}
      {...props}
    />,
  );
}

describe("TemplatesStepBody — SSR español", () => {
  it("renderiza las 4 plantillas con etiquetas, descripciones, categoría y previews con muestras", () => {
    const html = body();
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
    expect(html).toContain(
      "Hola Ana, te recordamos tu cita de Corte de cabello el viernes 19 de diciembre a las 10:00 a. m.",
    );
    expect(html).toContain(
      "Hola Ana, te recordamos que el pago de $120.000 está pendiente.",
    );
    expect(html).toContain(t.previewLabel);
    expect(html).not.toContain("{{1}}");
    expect(html).not.toContain("Onboarding.templates.");
  });

  it("plantilla existente: deshabilitada, con badge de estado y aviso", () => {
    const html = body();
    expect(html).toContain(t.statuses.APPROVED);
    expect(html).toContain(t.alreadyExists);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*disabled/);
  });

  it("selección habilitada → CTA Crear en Meta habilitado y contador", () => {
    const html = body({ selected: ["appointment_reminder", "payment_reminder"] });
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta).not.toBeNull();
    expect(cta?.[0]).not.toContain('disabled=""');
    expect(html).toContain("2 seleccionadas");
    expect(html).toContain("hasta 10 plantillas");
  });

  it("sin selección → CTA deshabilitado", () => {
    const html = body();
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta?.[0]).toContain('disabled=""');
  });

  it("WhatsApp no conectado → helper + link y CTA deshabilitado", () => {
    const html = body({
      whatsappConnected: false,
      selected: ["appointment_reminder"],
    });
    expect(html).toContain(t.whatsappNotConnected);
    expect(html).toContain('href="/settings?tab=whatsapp"');
    expect(html).toContain(t.openWhatsappSettings);
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta?.[0]).toContain('disabled=""');
  });

  it("no admin → nota needs-admin, CTA deshabilitado y continuar disponible", () => {
    const html = body({
      catalog: { ...CATALOG, can_submit: false },
      selected: ["appointment_reminder"],
    });
    expect(html).toContain(t.needsAdmin);
    expect(html).toContain(t.continue);
    expect(html).toContain(t.skipStep);
    const cta = html.match(/<button[^>]*>Crear en Meta<\/button>/);
    expect(cta?.[0]).toContain('disabled=""');
  });

  it("403 / prohibido → nota needs-admin sin CTA ni catálogo", () => {
    const html = body({
      catalog: null,
      forbidden: true,
      selected: ["appointment_reminder"],
    });
    expect(html).toContain(t.needsAdmin);
    expect(html).toContain(t.continue);
    expect(html).toContain(t.skipStep);
    expect(html).not.toContain("Crear en Meta");
  });

  it("loading, error de carga con reintentar, prohibido y catálogo vacío", () => {
    expect(body({ catalog: null, loading: true })).toContain(t.loading);

    const failed = body({
      catalog: null,
      loadError: "db caída",
    });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("db caída");
    expect(failed).toContain(t.retry);

    expect(body({ catalog: { ...CATALOG, templates: [] } })).toContain(t.empty);
  });

  it("submitting → etiqueta Creando… y botón deshabilitado", () => {
    const html = body({ submitting: true, selected: ["appointment_reminder"] });
    expect(html).toContain(t.submitting);
    const cta = html.match(/<button[^>]*>Creando…<\/button>/);
    expect(cta?.[0]).toContain('disabled=""');
  });

  it("lista resultados por ítem con estado y error", () => {
    const results: TemplateSubmissionResult[] = [
      {
        slug: "appointment_reminder",
        ok: true,
        status: "submitted",
        template: { id: "tpl-1", status: "PENDING", meta_template_id: "meta-1" },
      },
      {
        slug: "payment_reminder",
        ok: true,
        status: "already_exists",
        template: { id: "tpl-2", status: "APPROVED", meta_template_id: "meta-2" },
      },
      { slug: "quote_followup", ok: false, status: "failed", error: "Meta said no" },
      { slug: "order_ready", ok: false, status: "skipped", error: "rate limit" },
    ];
    const html = body({ results });
    expect(html).toContain(t.resultsTitle);
    expect(html).toContain(t.results.submitted);
    expect(html).toContain(t.results.already_exists);
    expect(html).toContain(t.results.failed);
    expect(html).toContain(t.results.skipped);
    expect(html).toContain("Meta said no");
    expect(html).toContain("rate limit");
  });

  it("errores de submit y de marcado visibles", () => {
    const html = body({
      submitError: "No se pudo",
      markError: "Falló guardar",
    });
    expect(html).toContain("No se pudo");
    expect(html).toContain("Falló guardar");
  });

  it("muestra sugerencias IA personalizadas y el catálogo general debajo", () => {
    const html = body({ suggestions: SUGGESTIONS });
    expect(html).toContain(t.aiTitle);
    expect(html).toContain(t.aiHint);
    expect(html).toContain("Recordatorio de cita");
    expect(html).toContain("Un recordatorio personalizado para tu negocio.");
    expect(html).toContain("Hola Ana, te esperamos en tu cita de corte de cabello.");
    expect(html).toContain(t.generalTitle);
    expect(html).toContain(t.items.payment_reminder.title);
  });

  it("muestra loading IA y fallback cuando no hay sugerencias personalizadas", () => {
    expect(body({ aiLoading: true })).toContain(t.aiLoading);
    const fallback = body({ aiFallback: true, suggestions: [] });
    expect(fallback).toContain(t.aiFallback);
    expect(fallback).not.toContain(t.aiTitle);
  });

  it("selección de sugerencia IA cuenta y habilita CTA; resultados usan su título", () => {
    const html = body({
      suggestions: SUGGESTIONS,
      selected: ["recordatorio_cita"],
      results: [
        {
          slug: "recordatorio_cita",
          ok: true,
          status: "submitted",
          template: {
            id: "tpl-ai",
            status: "PENDING",
            meta_template_id: "meta-ai",
          },
        },
      ],
    });
    expect(html).toContain("1 seleccionada");
    expect(html.match(/<button[^>]*>Crear en Meta<\/button>/)?.[0]).not.toContain(
      'disabled=""',
    );
    expect(html).toContain(t.results.submitted);
    expect(html).toContain("Recordatorio de cita");
  });
});

describe("TemplatesStep — contenedor SSR con catálogo precargado", () => {
  it("renderiza el body sin disparar fetch en SSR", () => {
    const html = render(
      <TemplatesStep initialCatalog={CATALOG} whatsappConnected />,
    );
    expect(html).toContain(t.items.appointment_reminder.title);
    expect(html).toContain(t.submit);
  });
});
