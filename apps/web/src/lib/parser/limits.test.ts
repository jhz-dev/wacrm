import { describe, expect, it } from "vitest";

import {
  AI_MONTHLY_CAP,
  BACKOFF_MS,
  BATCH_SIZE,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  XML_MONTHLY_CAP,
  isWithinParserMonthlyCap,
  parserAiMonthlyCap,
  parserBatchSize,
  parserKindLimit,
  parserLeaseSeconds,
  parserMaxAttempts,
  parserMaxPdfPages,
  parserMonthlyCap,
  parserQuotaBucket,
  parserXmlMonthlyCap,
} from "./limits";

describe("parser/limits", () => {
  it("uses documented defaults", () => {
    const env = {} as NodeJS.ProcessEnv;
    expect(parserMaxAttempts(env)).toBe(MAX_ATTEMPTS);
    expect(parserLeaseSeconds(env)).toBe(LEASE_SECONDS);
    expect(parserBatchSize(env)).toBe(BATCH_SIZE);
    expect(parserMaxPdfPages(env)).toBe(10);
    expect(parserAiMonthlyCap(env)).toBe(AI_MONTHLY_CAP);
    expect(parserXmlMonthlyCap(env)).toBe(XML_MONTHLY_CAP);
    expect(BACKOFF_MS).toEqual([60_000, 300_000, 900_000]);
  });

  it("reads and clamps env overrides", () => {
    expect(
      parserMaxAttempts({ PARSER_MAX_ATTEMPTS: "9" } as unknown as NodeJS.ProcessEnv),
    ).toBe(5);
    expect(
      parserMaxAttempts({ PARSER_MAX_ATTEMPTS: "0" } as unknown as NodeJS.ProcessEnv),
    ).toBe(1);
    expect(
      parserLeaseSeconds({ PARSER_LEASE_SECONDS: "10" } as unknown as NodeJS.ProcessEnv),
    ).toBe(30);
    expect(
      parserBatchSize({ PARSER_BATCH_SIZE: "99" } as unknown as NodeJS.ProcessEnv),
    ).toBe(10);
    expect(
      parserMaxPdfPages({ PARSER_MAX_PDF_PAGES: "4" } as unknown as NodeJS.ProcessEnv),
    ).toBe(4);
  });

  it("maps input kinds to size limits and quota buckets", () => {
    expect(parserKindLimit("xml")).toBe(5 * 1024 * 1024);
    expect(parserKindLimit("zip")).toBe(20 * 1024 * 1024);
    expect(parserKindLimit("pdf")).toBe(15 * 1024 * 1024);
    expect(parserKindLimit("image")).toBe(10 * 1024 * 1024);
    expect(parserQuotaBucket("pdf")).toBe("ai");
    expect(parserQuotaBucket("image")).toBe("ai");
    expect(parserQuotaBucket("xml")).toBe("xml");
    expect(parserQuotaBucket("zip")).toBe("xml");
  });

  it("checks monthly caps per bucket with env overrides", async () => {
    const env = {
      PARSER_AI_MONTHLY_CAP: "2",
      PARSER_XML_MONTHLY_CAP: "5",
    } as unknown as NodeJS.ProcessEnv;
    expect(parserMonthlyCap("pdf", env)).toBe(2);
    expect(parserMonthlyCap("xml", env)).toBe(5);
    expect(isWithinParserMonthlyCap(1, "image", env)).toBe(true);
    expect(isWithinParserMonthlyCap(2, "pdf", env)).toBe(false);
    expect(isWithinParserMonthlyCap(4, "zip", env)).toBe(true);
    expect(isWithinParserMonthlyCap(5, "zip", env)).toBe(false);
    expect(
      isWithinParserMonthlyCap(0, "xml", {
        PARSER_XML_MONTHLY_CAP: "0",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
  });
});
