import { describe, expect, it } from "vitest";

import {
  CONVERSATION_QUOTA_EXCEEDED_CODE,
  isConversationQuotaBlocked,
  isConversationQuotaExceededPayload,
} from "./conversation-quota-shared";

describe("conversation quota shared client helpers", () => {
  it("blocks only when allowed is explicitly false", () => {
    expect(isConversationQuotaBlocked(null)).toBe(false);
    expect(isConversationQuotaBlocked(undefined)).toBe(false);
    expect(
      isConversationQuotaBlocked({
        allowed: true,
        reason: "within_quota",
        period: "2026-12-01",
        limit: 50,
        used: 10,
        withinQuota: true,
      }),
    ).toBe(false);
    expect(
      isConversationQuotaBlocked({
        allowed: false,
        reason: "over_limit",
        period: "2026-12-01",
        limit: 50,
        used: 50,
        withinQuota: false,
      }),
    ).toBe(true);
  });

  it("detects the typed send-route quota error code", () => {
    expect(
      isConversationQuotaExceededPayload({
        error: "Conversation limit reached",
        code: CONVERSATION_QUOTA_EXCEEDED_CODE,
      }),
    ).toBe(true);
    expect(isConversationQuotaExceededPayload({ error: "other" })).toBe(false);
    expect(isConversationQuotaExceededPayload(null)).toBe(false);
    expect(isConversationQuotaExceededPayload("conversation_quota_exceeded")).toBe(
      false,
    );
  });
});
