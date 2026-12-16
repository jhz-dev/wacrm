import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";

import esMessages from "../../../messages/es.json";
import type { Deal, PipelineStage } from "@/types";
import { DealCard } from "./deal-card";

const stage: PipelineStage = {
  id: "stage-1",
  pipeline_id: "pipeline-1",
  name: "Nuevo lead",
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
    title: "Lead WhatsApp",
    value: 0,
    status: "open",
    created_at: "2026-12-10T12:00:00.000Z",
    ...overrides,
  };
}

function renderCard(dealProp: Deal): string {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="es" messages={esMessages} timeZone="UTC">
      <DealCard deal={dealProp} stage={stage} onEdit={vi.fn()} />
    </NextIntlClientProvider>,
  );
}

describe("DealCard — AI qualification badge", () => {
  it("shows the temperature label and score when present", () => {
    const html = renderCard(
      deal({ lead_score: 85, lead_temperature: "lead_caliente" }),
    );
    expect(html).toContain("Caliente");
    expect(html).toContain("85");
  });

  it("does not render a temperature badge without lead_temperature", () => {
    const html = renderCard(deal({ lead_score: 85, lead_temperature: null }));
    expect(html).not.toContain("Caliente");
    expect(html).not.toContain("Tibio");
    expect(html).not.toContain("Frío");
  });
});
