import { describe, expect, it } from "vitest";

import {
  broadcastTriggerErrorCode,
  isBroadcastQuotaExhausted,
} from "./broadcast-quota-shared";

describe("broadcast quota shared helpers", () => {
  it("detects exhaustion only when the module is enabled and limit reached", () => {
    expect(
      isBroadcastQuotaExhausted({
        has_module: true,
        period: "2026-12-01",
        used: 20,
        limit: 20,
      })
    ).toBe(true);
    expect(
      isBroadcastQuotaExhausted({
        has_module: true,
        period: "2026-12-01",
        used: 19,
        limit: 20,
      })
    ).toBe(false);
    expect(
      isBroadcastQuotaExhausted({
        has_module: true,
        period: "2026-12-01",
        used: 999,
        limit: null,
      })
    ).toBe(false);
    expect(
      isBroadcastQuotaExhausted({
        has_module: false,
        period: "2026-12-01",
        used: 999,
        limit: 20,
      })
    ).toBe(false);
    expect(isBroadcastQuotaExhausted(null)).toBe(false);
  });

  it("maps trigger error messages to stable codes", () => {
    expect(broadcastTriggerErrorCode("broadcast_quota_exceeded")).toBe(
      "broadcast_quota_exceeded"
    );
    expect(
      broadcastTriggerErrorCode(
        'new row violates: P0001: broadcast_quota_exceeded'
      )
    ).toBe("broadcast_quota_exceeded");
    expect(broadcastTriggerErrorCode("broadcasts_not_available")).toBe(
      "broadcasts_not_available"
    );
    expect(broadcastTriggerErrorCode("other error")).toBeNull();
    expect(broadcastTriggerErrorCode(undefined)).toBeNull();
  });
});
