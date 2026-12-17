import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { BusinessStep } from "./business-step";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

describe("BusinessStep — paso 'Tu negocio' en español", () => {
  it("renderiza descripción con contador 0/4000 y las 5 preguntas guiadas", () => {
    const html = render(<BusinessStep />);
    expect(html).toContain("Descripción de tu negocio");
    expect(html).toContain("0/4000 caracteres");
    expect(html).toContain("Preguntas guiadas");
    const keys = [
      "whatYouSell",
      "prices",
      "hours",
      "shipping",
      "policies",
    ] as const;
    for (const key of keys) {
      const field = esMessages.Onboarding.steps.business.fields[key];
      expect(html).toContain(field.label);
      expect(html).toContain(field.placeholder.replace(/"/g, "&quot;"));
    }
    expect(html).toContain('maxLength="500"');
  });

  it("muestra FAQs vacías con botón para agregar y aviso de revisión", () => {
    const html = render(<BusinessStep />);
    expect(html).toContain("Preguntas frecuentes");
    expect(html).toContain("Aún no agregaste preguntas frecuentes.");
    expect(html).toContain("Agregar pregunta frecuente");
    expect(html).toContain(
      "Los precios, el contenido de tu sitio web y los archivos que subas quedan «En revisión»",
    );
  });

  it("incluye sitio web opcional con label/placeholder/hint y prellena initialWebsiteUrl", () => {
    const html = render(
      <BusinessStep initialWebsiteUrl="https://katycabakery.co" />,
    );
    const business = esMessages.Onboarding.steps.business;
    expect(html).toContain(business.websiteLabel);
    expect(html).toContain(
      business.websitePlaceholder.replace(/"/g, "&quot;"),
    );
    expect(html).toContain(business.websiteHint);
    expect(html).toContain('id="business-website"');
    expect(html).toContain('type="url"');
    expect(html).toContain('maxLength="2048"');
    expect(html).toContain('value="https://katycabakery.co"');
  });

  it("incluye uploader PDF/TXT/MD con hint de 2 MB y 6 archivos", () => {
    const html = render(<BusinessStep />);
    expect(html).toContain("Documentos de tu negocio");
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"');
    expect(html).toContain("máximo 2 MB por archivo, hasta 6 archivos");
    expect(html).toContain("Subir archivo a la base de conocimiento");
  });

  it("botón guardar y terminar presente; sin keypaths crudos", () => {
    const html = render(<BusinessStep />);
    expect(html).toContain("Guardar y terminar");
    expect(html).not.toContain("Onboarding.steps.");
    expect(html).not.toContain("KnowledgeUpload.");
  });

  it("muestra campo 1..50 default 10 solo cuando showPerConversation (Business + enforcement)", () => {
    const hidden = render(<BusinessStep />);
    expect(hidden).not.toContain('id="business-ai-max-per-conversation"');

    const html = render(
      <BusinessStep
        showPerConversation
        planMaxPerConversation={10}
        initialMaxPerConversation={10}
      />,
    );
    const business = esMessages.Onboarding.steps.business;
    expect(html).toContain(business.aiMaxPerConversationLabel);
    expect(html).toContain(business.aiMaxPerConversationHint);
    expect(html).toContain('id="business-ai-max-per-conversation"');
    expect(html).toContain('type="number"');
    expect(html).toContain('min="1"');
    expect(html).toContain('max="50"');
    expect(html).toContain('value="10"');
  });

  it("prellena el override existente del plan Business", () => {
    const html = render(
      <BusinessStep
        showPerConversation
        planMaxPerConversation={10}
        initialMaxPerConversation={25}
      />,
    );
    expect(html).toContain('value="25"');
  });

  it("prellena descripción, respuestas y FAQs desde el estado", () => {
    const html = render(
      <BusinessStep
        initialDescription="Vendemos empanadas"
        initialProfile={{
          whatYouSell: "Empanadas",
          prices: "3.000 COP",
          hours: "8 a 6",
          shipping: "Domicilio",
          policies: "No cambios",
          faq: ["¿Abren festivos?"],
        }}
      />,
    );
    expect(html).toContain("Vendemos empanadas");
    expect(html).toContain("18/4000 caracteres");
    expect(html).toContain("Empanadas");
    expect(html).toContain("3.000 COP");
    expect(html).toContain("Pregunta frecuente 1");
    expect(html).toContain("¿Abren festivos?");
    expect(html).toContain("Quitar pregunta 1");
  });
});
