import { describe, expect, it, vi } from "vitest";

import {
  dianDeliveryEmailEnabled,
  dianGloballyEnabled,
  isDianAvailable,
} from "./gate";

describe("dian/gate — feature flag", () => {
  it("defaults OFF and only 'true' (trimmed/case-insensitive) enables it", () => {
    expect(dianGloballyEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(dianGloballyEnabled({ DIAN_ENABLED: "false" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(dianGloballyEnabled({ DIAN_ENABLED: "1" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(dianGloballyEnabled({ DIAN_ENABLED: "yes" } as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(dianGloballyEnabled({ DIAN_ENABLED: " true " } as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(dianGloballyEnabled({ DIAN_ENABLED: "TRUE" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it("requires both the email flag and a from address", () => {
    expect(dianDeliveryEmailEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(
      dianDeliveryEmailEnabled({
        DIAN_EMAIL_ENABLED: "true",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      dianDeliveryEmailEnabled({
        DIAN_EMAIL_ENABLED: "true",
        DIAN_EMAIL_FROM: "  ",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      dianDeliveryEmailEnabled({
        DIAN_EMAIL_ENABLED: "true",
        DIAN_EMAIL_FROM: "facturas@example.test",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
  });
});

describe("dian/gate — isDianAvailable", () => {
  it("requires flag true and hasModule('dian')", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isDianAvailable("acct-1", {
        env: { DIAN_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(true);
    expect(hasModule).toHaveBeenCalledWith("acct-1", "dian");
  });

  it("denies without calling hasModule when flag is off", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isDianAvailable("acct-1", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when module is absent or accountId is empty", async () => {
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isDianAvailable("starter", {
        env: { DIAN_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
    await expect(
      isDianAvailable("", {
        env: { DIAN_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isDianAvailable("acct-1", {
        env: { DIAN_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule: throwing,
      }),
    ).resolves.toBe(false);
    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isDianAvailable("acct-1", {
        env: { DIAN_ENABLED: "true" } as unknown as NodeJS.ProcessEnv,
        hasModule: truthy as unknown as (
          accountId: string,
          module: "dian",
        ) => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
