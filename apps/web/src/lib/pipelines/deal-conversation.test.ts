import { describe, expect, it } from "vitest";
import {
  inboxConversationHref,
  resolveDealConversationId,
} from "./deal-conversation";

describe("resolveDealConversationId", () => {
  it("prefers the deal's own conversation_id over the fetched conversation", () => {
    expect(
      resolveDealConversationId(
        { conversation_id: "deal-conv" },
        { id: "contact-conv", contact_id: "contact-1" },
        "contact-1",
      ),
    ).toBe("deal-conv");
  });

  it("keeps showing the deal link even when no contact conversation was fetched", () => {
    expect(
      resolveDealConversationId({ conversation_id: "deal-conv" }, null, "contact-1"),
    ).toBe("deal-conv");
  });

  it("falls back to the fetched conversation for the selected contact", () => {
    expect(
      resolveDealConversationId(
        null,
        { id: "contact-conv", contact_id: "contact-1" },
        "contact-1",
      ),
    ).toBe("contact-conv");
  });

  it("ignores a stale fetched conversation from another contact", () => {
    expect(
      resolveDealConversationId(
        null,
        { id: "old-conv", contact_id: "contact-old" },
        "contact-1",
      ),
    ).toBeNull();
  });

  it("returns null when neither source has a conversation", () => {
    expect(resolveDealConversationId(null, null, "contact-1")).toBeNull();
    expect(
      resolveDealConversationId({ conversation_id: "  " }, null, "contact-1"),
    ).toBeNull();
  });
});

describe("inboxConversationHref", () => {
  it("builds the /inbox?c=<id> deep link and encodes the id", () => {
    expect(inboxConversationHref("conv-123")).toBe("/inbox?c=conv-123");
    expect(inboxConversationHref("a&b=c")).toBe("/inbox?c=a%26b%3Dc");
  });
});
