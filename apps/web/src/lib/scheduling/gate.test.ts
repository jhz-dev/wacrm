import { describe, expect, it, vi } from "vitest";

import {
  isSchedulingAvailable,
  schedulingDepositsEnabled,
  schedulingGloballyEnabled,
  schedulingGoogleSyncEnabled,
} from "./gate";

describe("scheduling/gate — feature flags", () => {
  it("global kill switch defaults ON and disables only on explicit false/0", () => {
    expect(schedulingGloballyEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(true);
    expect(
      schedulingGloballyEnabled({ SCHEDULING_ENABLED: "true" } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      schedulingGloballyEnabled({ SCHEDULING_ENABLED: "false" } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      schedulingGloballyEnabled({ SCHEDULING_ENABLED: " FALSE " } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
    expect(
      schedulingGloballyEnabled({ SCHEDULING_ENABLED: "0" } as unknown as NodeJS.ProcessEnv),
    ).toBe(false);
  });

  it("Google sync and deposits flags default OFF (fail-closed)", () => {
    expect(schedulingGoogleSyncEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(schedulingDepositsEnabled({} as unknown as NodeJS.ProcessEnv)).toBe(false);
    expect(
      schedulingGoogleSyncEnabled({
        SCHEDULING_GOOGLE_SYNC_ENABLED: "true",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      schedulingDepositsEnabled({
        SCHEDULING_DEPOSITS_ENABLED: "true",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe(true);
  });
});

describe("scheduling/gate — isSchedulingAvailable", () => {
  it("requires both global flag and hasModule('scheduling')", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isSchedulingAvailable("acct-1", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(true);
    expect(hasModule).toHaveBeenCalledWith("acct-1", "scheduling");
  });

  it("denies when the global flag is off without calling hasModule", async () => {
    const hasModule = vi.fn().mockResolvedValue(true);
    await expect(
      isSchedulingAvailable("acct-1", {
        env: { SCHEDULING_ENABLED: "false" } as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
    expect(hasModule).not.toHaveBeenCalled();
  });

  it("denies when account lacks module", async () => {
    const hasModule = vi.fn().mockResolvedValue(false);
    await expect(
      isSchedulingAvailable("starter", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule,
      }),
    ).resolves.toBe(false);
  });

  it("fails closed when hasModule throws or returns non-true", async () => {
    const throwing = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(
      isSchedulingAvailable("acct-1", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule: throwing,
      }),
    ).resolves.toBe(false);

    const truthy = vi.fn().mockResolvedValue("yes");
    await expect(
      isSchedulingAvailable("acct-1", {
        env: {} as unknown as NodeJS.ProcessEnv,
        hasModule: truthy as unknown as (a: string, m: "scheduling") => Promise<boolean>,
      }),
    ).resolves.toBe(false);
  });
});
