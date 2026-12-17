import { describe, expect, it, vi } from "vitest";

import { isParserAvailable, parserGloballyEnabled } from "./gate";

function checker(value: boolean) {
  return vi.fn(async () => value);
}

describe("parser/gate — feature flag", () => {
  it("uses the DB flag and falls back to registry default OFF on errors", async () => {
    await expect(
      parserGloballyEnabled({}, { isEnabled: checker(false) }),
    ).resolves.toBe(false);
    await expect(
      parserGloballyEnabled({}, { isEnabled: checker(true) }),
    ).resolves.toBe(true);
    const failing = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      parserGloballyEnabled({}, { isEnabled: failing }),
    ).resolves.toBe(false);
    expect(failing).toHaveBeenCalledWith("parser_enabled", {});
  });
});

describe("parser/gate — isParserAvailable", () => {
  it("requires both flag true and hasModule('parser')", async () => {
    const isEnabled = checker(true);
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isParserAvailable("acct-1", { isEnabled, hasModule }),
    ).resolves.toBe(true);
    expect(isEnabled).toHaveBeenCalledWith("parser_enabled", {
      accountId: "acct-1",
    });
    expect(hasModule).toHaveBeenCalledWith("acct-1", "parser");
  });

  it("denies without calling hasModule when flag is off", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isParserAvailable("acct-1", { isEnabled: checker(false), hasModule }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when account lacks module or accountId is empty", async () => {
    const isEnabled = checker(true);
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isParserAvailable("starter", { isEnabled, hasModule }),
    ).resolves.toBe(false);
    await expect(
      isParserAvailable("", { isEnabled, hasModule }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const isEnabled = checker(true);
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isParserAvailable("acct-1", { isEnabled, hasModule: throwing }),
    ).resolves.toBe(false);

    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isParserAvailable("acct-1", {
        isEnabled,
        hasModule: truthy as unknown as (
          a: string,
          m: "parser",
        ) => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
