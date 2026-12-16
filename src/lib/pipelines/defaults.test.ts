import { describe, expect, it } from "vitest";
import {
  DEFAULT_PIPELINE_NAME,
  DEFAULT_PIPELINE_STAGES,
  isQualifiedStageName,
  normalizeStageName,
} from "./defaults";

describe("default pipeline stage matching", () => {
  it("lists the five canonical default stages", () => {
    expect(DEFAULT_PIPELINE_NAME).toBe("Pipeline de ventas");
    expect(DEFAULT_PIPELINE_STAGES.map((s) => s.name)).toEqual([
      "Nuevo lead",
      "Calificado",
      "Propuesta enviada",
      "Negociación",
      "Ganado",
    ]);
  });

  it("matches Calificado case- and accent-insensitively", () => {
    expect(isQualifiedStageName("Calificado")).toBe(true);
    expect(isQualifiedStageName("CALIFICADO")).toBe(true);
    expect(isQualifiedStageName("calificadó")).toBe(true);
    expect(isQualifiedStageName("  Calificado  ")).toBe(true);
    expect(isQualifiedStageName("Negociación")).toBe(false);
  });

  it("matches localized default labels from the client seed", () => {
    expect(isQualifiedStageName("Qualified")).toBe(true);
    expect(isQualifiedStageName("Qualificado")).toBe(true);
  });

  it("normalizes accents and whitespace", () => {
    expect(normalizeStageName(" Negociación ")).toBe("negociacion");
  });
});
