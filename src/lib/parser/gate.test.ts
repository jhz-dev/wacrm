import { describe, expect, it, vi } from "vitest";

import { isParserAvailable, parserGloballyEnabled } from "./gate";

describe("parser/gate — feature flag", () => {
  it("defaults OFF and only the literal true enables it", () => {
    expect(parserGloballyEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(
      parserGloballyEnabled({ PARSER_ENABLED: "false" } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      parserGloballyEnabled({ PARSER_ENABLED: "1" } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      parserGloballyEnabled({ PARSER_ENABLED: "yes" } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      parserGloballyEnabled({ PARSER_ENABLED: " true " } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      parserGloballyEnabled({ PARSER_ENABLED: "TRUE" } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
  });
});

describe("parser/gate — isParserAvailable", () => {
  it("requires both flag true and hasModule('parser')", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isParserAvailable("acct-1", {
        env: { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(true);
    expect(hasModule).toHaveBeenCalledWith("acct-1", "parser");
  });

  it("denies without calling hasModule when flag is off", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isParserAvailable("acct-1", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when account lacks module or accountId is empty", async () => {
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isParserAvailable("starter", {
        env: { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
    await expect(
      isParserAvailable("", {
        env: { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isParserAvailable("acct-1", {
        env: { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule: throwing,
      }),
    ).resolves.toBe(false);

    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isParserAvailable("acct-1", {
        env: { PARSER_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule: truthy as unknown as (a: string, m: "parser") => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
