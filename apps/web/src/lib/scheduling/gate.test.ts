import { describe, expect, it, vi } from "vitest";

import {
  isSchedulingAvailable,
  schedulingDepositsEnabled,
  schedulingGloballyEnabled,
  schedulingGoogleSyncEnabled,
  type SchedulingGateDeps,
} from "./gate";

function checker(value: boolean) {
  return vi.fn(async () => value);
}

describe("scheduling/gate — feature flags", () => {
  it("global kill switch uses the DB flag and falls back to registry default ON", async () => {
    await expect(
      schedulingGloballyEnabled({}, { isEnabled: checker(true) }),
    ).resolves.toBe(true);
    await expect(
      schedulingGloballyEnabled({}, { isEnabled: checker(false) }),
    ).resolves.toBe(false);
    const failing = vi.fn(async () => {
      throw new Error("db down");
    });
    await expect(
      schedulingGloballyEnabled({}, { isEnabled: failing }),
    ).resolves.toBe(true);
    expect(failing).toHaveBeenCalledWith("scheduling_enabled", {});
  });

  it("Google sync and deposits flags fall back to registry default OFF", async () => {
    await expect(
      schedulingGoogleSyncEnabled({}, { isEnabled: checker(true) }),
    ).resolves.toBe(true);
    await expect(
      schedulingGoogleSyncEnabled(
        {},
        {
          isEnabled: async () => {
            throw new Error("db down");
          },
        },
      ),
    ).resolves.toBe(false);
    await expect(
      schedulingDepositsEnabled({}, { isEnabled: checker(true) }),
    ).resolves.toBe(true);
    await expect(
      schedulingDepositsEnabled(
        {},
        {
          isEnabled: async () => {
            throw new Error("db down");
          },
        },
      ),
    ).resolves.toBe(false);
  });
});

describe("scheduling/gate — isSchedulingAvailable", () => {
  it("requires both global flag and hasModule('scheduling') and passes account context", async () => {
    const isEnabled = checker(true);
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isSchedulingAvailable("acct-1", { isEnabled, hasModule }),
    ).resolves.toBe(true);
    expect(isEnabled).toHaveBeenCalledWith("scheduling_enabled", {
      accountId: "acct-1",
    });
    expect(hasModule).toHaveBeenCalledWith("acct-1", "scheduling");
  });

  it("denies when the global flag is off without calling hasModule", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isSchedulingAvailable("acct-1", {
        isEnabled: checker(false),
        hasModule,
      }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when account lacks module", async () => {
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isSchedulingAvailable("starter", {
        isEnabled: checker(true),
        hasModule,
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const baseDeps: SchedulingGateDeps = { isEnabled: checker(true) };
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isSchedulingAvailable("acct-1", { ...baseDeps, hasModule: throwing }),
    ).resolves.toBe(false);

    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isSchedulingAvailable("acct-1", {
        ...baseDeps,
        hasModule: truthy as unknown as (
          a: string,
          m: "scheduling",
        ) => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
