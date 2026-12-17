import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";

import enMessages from "../../../messages/en.json";
import esMessages from "../../../messages/es.json";
import ptMessages from "../../../messages/pt.json";
import koMessages from "../../../messages/ko.json";
import { notificationText } from "./notification-text";

type Messages = typeof enMessages;

const LOCALES = [
  ["en", enMessages],
  ["es", esMessages],
  ["pt", ptMessages],
  ["ko", koMessages],
] as const;

describe("notificationText — conversation_quota_exhausted", () => {
  it.each(LOCALES)("localizes the updated over-limit copy (%s)", (locale, messages) => {
    const t = createTranslator({
      locale,
      messages: messages as Messages,
      namespace: "Notifications",
    }) as unknown as (key: string) => string;
    const text = notificationText(
      {
        type: "conversation_quota_exhausted",
        title: "stored title",
        body: "stored body",
      },
      {},
      t,
    );
    const expected = (messages as Messages).Notifications;
    expect(text).toEqual({
      title: expected.conversationQuotaTitle,
      body: expected.conversationQuotaBody,
    });
    expect(text.body).not.toContain("AI auto-replies");
    expect(text.body).toContain("WhatsApp");
  });
});
