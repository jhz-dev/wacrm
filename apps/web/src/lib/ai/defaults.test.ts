import { describe, expect, it } from "vitest";

import {
  HANDOFF_SENTINEL,
  PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION,
  SCHEDULING_AVAILABLE_INSTRUCTIONS,
  SCHEDULING_UNAVAILABLE_INSTRUCTION,
  buildSystemPrompt,
} from "./defaults";

const NOW_CONTEXT =
  "Fecha y hora actual en America/Bogota: 2026-12-18 14:30 (viernes)";

describe("buildSystemPrompt — scheduling prompt blocks", () => {
  it("injects business-local date/time + instructions when scheduling is available", () => {
    const prompt = buildSystemPrompt({
      userPrompt: "Somos una barbería.",
      mode: "auto_reply",
      paymentLinksAvailable: true,
      schedulingAvailable: true,
      schedulingNowContext: NOW_CONTEXT,
    });
    expect(prompt).toContain(NOW_CONTEXT);
    expect(prompt).toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS);
    expect(prompt).toContain("get_availability");
    expect(prompt).toContain("book_appointment");
    expect(prompt).toContain("confirmed:true");
    expect(prompt).toContain("Never invent availability");
    expect(prompt).toContain("Never call book_appointment with confirmed:true before");
    expect(prompt).toContain("clinical");
    expect(prompt).toContain(HANDOFF_SENTINEL);
    expect(prompt).not.toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION);
    expect(prompt).not.toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION);
  });

  it("fails closed with SCHEDULING_UNAVAILABLE_INSTRUCTION when scheduling is not offered", () => {
    for (const mode of ["auto_reply", "draft"] as const) {
      const prompt = buildSystemPrompt({
        userPrompt: null,
        mode,
      });
      expect(prompt).toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION);
      expect(prompt).not.toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS);
      expect(prompt).not.toContain(NOW_CONTEXT);
    }
  });

  it("keeps payment-link unavailable/gating copy independent from scheduling", () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: "auto_reply",
      paymentLinksAvailable: false,
      schedulingAvailable: true,
      schedulingNowContext: NOW_CONTEXT,
    });
    expect(prompt).toContain(PAYMENT_LINKS_UNAVAILABLE_INSTRUCTION);
    expect(prompt).toContain(NOW_CONTEXT);
    expect(prompt).not.toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION);
  });

  it("works when scheduling is available without an explicit now context", () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: "auto_reply",
      schedulingAvailable: true,
    });
    expect(prompt).toContain(SCHEDULING_AVAILABLE_INSTRUCTIONS);
    expect(prompt).not.toContain(SCHEDULING_UNAVAILABLE_INSTRUCTION);
  });
});
