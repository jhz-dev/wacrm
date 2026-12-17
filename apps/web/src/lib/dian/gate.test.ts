import { describe, expect, it, vi } from "vitest";

import {
  dianDeliveryEmailEnabled,
  dianGloballyEnabled,
  isDianAvailable,
} from "./gate";

function checker(value: boolean) {
  return vi.fn(async () => value);
}

describe("dian/gate — feature flag", () => {
  it("uses the DB flag and falls back to registry default OFF on errors", async () => {
    await expect(
      dianGloballyEnabled({}, { isEnabled: checker(false) }),
    ).resolves.toBe(false);
    await expect(
      dianGloballyEnabled({}, { isEnabled: checker(true) }),
    ).resolves.toBe(true);
    const failing = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      dianGloballyEnabled({}, { isEnabled: failing }),
    ).resolves.toBe(false);
    expect(failing).toHaveBeenCalledWith("dian_enabled", {});
  });

  it("email delivery requires both the DB flag and DIAN_EMAIL_FROM config", async () => {
    const env = (from: string) =>
      ({ DIAN_EMAIL_FROM: from }) as unknown as NodeJS.ProcessEnv;
    await expect(
      dianDeliveryEmailEnabled(
        {},
        { env: env(""), isEnabled: checker(true) },
      ),
    ).resolves.toBe(false);
    await expect(
      dianDeliveryEmailEnabled(
        {},
        { env: env("  "), isEnabled: checker(true) },
      ),
    ).resolves.toBe(false);
    await expect(
      dianDeliveryEmailEnabled(
        {},
        { env: env("facturas@example.test"), isEnabled: checker(false) },
      ),
    ).resolves.toBe(false);
    const isEnabled = checker(true);
    await expect(
      dianDeliveryEmailEnabled(
        { accountId: "acct-1" },
        { env: env("facturas@example.test"), isEnabled },
      ),
    ).resolves.toBe(true);
    expect(isEnabled).toHaveBeenCalledWith("dian_email_enabled", {
      accountId: "acct-1",
    });
    await expect(
      dianDeliveryEmailEnabled(
        {},
        {
          env: env("facturas@example.test"),
          isEnabled: async () => {
            throw new Error("db down");
          },
        },
      ),
    ).resolves.toBe(false);
  });
});

describe("dian/gate — isDianAvailable", () => {
  it("requires flag true and hasModule('dian')", async () => {
    const isEnabled = checker(true);
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isDianAvailable("acct-1", { isEnabled, hasModule }),
    ).resolves.toBe(true);
    expect(isEnabled).toHaveBeenCalledWith("dian_enabled", {
      accountId: "acct-1",
    });
    expect(hasModule).toHaveBeenCalledWith("acct-1", "dian");
  });

  it("denies without calling hasModule when flag is off", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isDianAvailable("acct-1", { isEnabled: checker(false), hasModule }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when module is absent or accountId is empty", async () => {
    const isEnabled = checker(true);
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isDianAvailable("starter", { isEnabled, hasModule }),
    ).resolves.toBe(false);
    await expect(
      isDianAvailable("", { isEnabled, hasModule }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const isEnabled = checker(true);
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isDianAvailable("acct-1", { isEnabled, hasModule: throwing }),
    ).resolves.toBe(false);
    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isDianAvailable("acct-1", {
        isEnabled,
        hasModule: truthy as unknown as (
          accountId: string,
          module: "dian",
        ) => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
