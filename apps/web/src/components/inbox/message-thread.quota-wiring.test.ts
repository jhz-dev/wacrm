import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "src", "components", "inbox", "message-thread.tsx"),
  "utf8",
);

describe("MessageThread — conversation quota wiring", () => {
  it("fetches the entitlement endpoint on active conversation change", () => {
    expect(source).toContain("/api/billing/conversation-quota?conversation_id=");
    expect(source).toContain("quotaRefreshToken");
    expect(source).toContain("setQuotaState");
  });

  it("shows the quota banner and disables the composer", () => {
    expect(source).toContain("ConversationQuotaBanner");
    expect(source).toContain("quotaBlocked={quotaBlocked}");
  });

  it("handles 403 conversation_quota_exceeded in text/media/interactive/template sends", () => {
    const matches = source.match(/isConversationQuotaExceededPayload\(/g) ?? [];
    expect(matches).toHaveLength(4);
    const refreshes = source.match(/refreshQuotaEntitlement\(\);/g) ?? [];
    expect(refreshes).toHaveLength(4);
    expect(source).toContain('toast.error(t("conversationQuotaExceeded"))');
  });
});
