import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type { Deal, PipelineStage } from "@/types";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({}),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ accountId: "acc-1", defaultCurrency: "USD" }),
}));

// Base UI's dialog portal only renders on the client, so replace the
// sheet primitives with plain markup to inspect DealForm's own DOM.
vi.mock("@/components/ui/sheet", async () => {
  const React = await import("react");
  const passthrough = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    Sheet: passthrough,
    SheetContent: ({
      children,
      className,
    }: {
      children?: React.ReactNode;
      className?: string;
    }) => React.createElement("div", { className }, children),
    SheetHeader: ({
      children,
      className,
    }: {
      children?: React.ReactNode;
      className?: string;
    }) => React.createElement("div", { className }, children),
    SheetTitle: ({
      children,
      className,
    }: {
      children?: React.ReactNode;
      className?: string;
    }) => React.createElement("h2", { className }, children),
  };
});

import { DealForm } from "./deal-form";

const stage: PipelineStage = {
  id: "stage-1",
  pipeline_id: "pipeline-1",
  name: "Nuevo",
  position: 0,
  color: "#3b82f6",
  created_at: "2026-12-10T12:00:00.000Z",
};

function deal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: "deal-1",
    user_id: "user-1",
    pipeline_id: "pipeline-1",
    stage_id: "stage-1",
    contact_id: "contact-1",
    conversation_id: "conv-123",
    title: "Lead WhatsApp",
    value: 0,
    status: "open",
    created_at: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

function renderDealForm(dealProp: Deal | null = null): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <DealForm
        open
        onOpenChange={vi.fn()}
        deal={dealProp}
        pipelineId="pipeline-1"
        stages={[stage]}
        defaultStageId="stage-1"
        onSaved={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
}

describe("DealForm — conversation deep link", () => {
  it("renders a clear link to the deal's own conversation", () => {
    const html = renderDealForm(deal());
    expect(html).toContain('href="/inbox?c=conv-123"');
    expect(html).toContain("Ver conversación");
    expect(html).not.toContain("Vincular a una conversación");
  });

  it("does not render a conversation link when the deal has none", () => {
    const html = renderDealForm(deal({ conversation_id: undefined }));
    expect(html).not.toContain("/inbox?c=");
    expect(html).not.toContain("Ver conversación");
  });

  it("encodes the conversation id in the deep link", () => {
    const html = renderDealForm(deal({ conversation_id: "conv/a?b" }));
    expect(html).toContain('href="/inbox?c=conv%2Fa%3Fb"');
  });
});

describe("DealForm — sheet overflow guards", () => {
  it("uses variant-matching sheet width so the drawer is full on mobile and max-w-lg on desktop", () => {
    const html = renderDealForm(deal());
    expect(html).toContain("data-[side=right]:w-full");
    expect(html).toContain("data-[side=right]:sm:max-w-lg");
    expect(html).not.toContain("data-[side=right]:w-3/4");
    expect(html).not.toContain("data-[side=right]:sm:max-w-sm");
  });

  it("clips horizontal overflow in the scroll container and allows children to shrink", () => {
    const html = renderDealForm(deal());
    expect(html).toContain("overflow-x-hidden");
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("min-w-0");
  });
});

describe("DealForm — AI qualification surfacing", () => {
  it("shows score and temperature badge when the deal has qualification fields", () => {
    const html = renderDealForm(
      deal({
        lead_score: 82,
        lead_temperature: "lead_caliente",
      }),
    );
    expect(html).toContain("Calificación IA");
    expect(html).toContain("Puntaje");
    expect(html).toContain("82/100");
    expect(html).toContain("Caliente");
  });

  it("does not render the qualification block for deals without fields", () => {
    const html = renderDealForm(
      deal({ lead_score: null, lead_temperature: null }),
    );
    expect(html).not.toContain("Calificación IA");
  });
});
