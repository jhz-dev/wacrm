import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import { KnowledgeUploader } from "@/components/ai/knowledge-uploader";
import {
  AiKnowledgeCard,
  KnowledgeDocRow,
  KnowledgeNeedsReviewNotice,
} from "./ai-knowledge";

function render(ui: React.ReactNode): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      {ui}
    </NextIntlClientProvider>,
  );
}

function row(doc: React.ComponentProps<typeof KnowledgeDocRow>["doc"], canEdit = true) {
  return render(
    <ul>
      <KnowledgeDocRow
        doc={doc}
        canEdit={canEdit}
        busy={false}
        locale="es"
        onReview={vi.fn()}
        onEdit={vi.fn()}
        onArchive={vi.fn()}
        onReactivate={vi.fn()}
        onDelete={vi.fn()}
      />
    </ul>,
  );
}

describe("KB — badges, fuente, revisión y acciones", () => {
  it("doc needs_review muestra badge, fuente, revisar/activar y archivar", () => {
    const html = row({
      id: "doc-1",
      title: "Negocio: precios",
      updated_at: "2026-12-10T12:00:00Z",
      source: "upload",
      status: "needs_review",
      reviewed_at: null,
    });
    expect(html).toContain("Negocio: precios");
    expect(html).toContain("En revisión");
    expect(html).toContain("Archivo subido");
    expect(html).toContain("Revisar y activar");
    expect(html).toContain('aria-label="Archivar"');
    expect(html).not.toContain("Revisado el");
  });

  it("doc activo muestra reviewed_at formateado y fuente de onboarding", () => {
    const html = row({
      id: "doc-2",
      title: "Negocio: horarios",
      updated_at: "2026-12-10T12:00:00Z",
      source: "onboarding_qa",
      status: "active",
      reviewed_at: "2026-12-10T12:00:00Z",
    });
    expect(html).toContain("Activa");
    expect(html).toContain("Preguntas guiadas");
    expect(html).toContain("Revisado el");
    expect(html).toContain("2026");
    expect(html).not.toContain("Revisar y activar");
  });

  it("doc archivado muestra Archivada y Reactivar", () => {
    const html = row({
      id: "doc-3",
      title: "Viejo",
      updated_at: "2026-12-10T12:00:00Z",
      source: "manual",
      status: "archived",
      reviewed_at: null,
    });
    expect(html).toContain("Archivada");
    expect(html).toContain("Manual");
    expect(html).toContain("Reactivar");
    expect(html).not.toContain("Revisar y activar");
  });

  it("sin permiso de edición no muestra acciones", () => {
    const html = row(
      {
        id: "doc-4",
        title: "Doc",
        updated_at: "2026-12-10T12:00:00Z",
        source: "vertical_seed",
        status: "needs_review",
        reviewed_at: null,
      },
      false,
    );
    expect(html).toContain("Plantilla del rubro");
    expect(html).not.toContain("Revisar y activar");
    expect(html).not.toContain('aria-label="Archivar"');
  });

  it("aviso explica que En revisión no se usa hasta activar", () => {
    const html = render(<KnowledgeNeedsReviewNotice />);
    expect(html).toContain("En revisión");
    expect(html).toContain("no los usa la IA hasta que los actives");
  });
});

describe("KB — uploader y tarjeta", () => {
  it("uploader muestra hint 2 MB / 6 archivos y acepta pdf/txt/md", () => {
    const html = render(<KnowledgeUploader />);
    expect(html).toContain("Subir archivo a la base de conocimiento");
    expect(html).toContain("máximo 2 MB por archivo, hasta 6 archivos");
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"');
    expect(html).toContain("multiple");
    expect(html).not.toContain("KnowledgeUpload.");
  });

  it("AiKnowledgeCard muestra título en español en estado de carga", () => {
    const html = render(
      <AiKnowledgeCard accountId={null} canEdit hasEmbeddingsKey={false} />,
    );
    expect(html).toContain("Base de conocimiento");
    expect(html).toContain("Cargando…");
  });
});
