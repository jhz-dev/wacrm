"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { AlertTriangle } from "lucide-react";

import { CONVERSATION_QUOTA_UPGRADE_PATH } from "@/lib/billing/conversation-quota-shared";

/**
 * Persistent banner shown above the composer when the active
 * conversation is over the plan's monthly WhatsApp conversation quota.
 * Reading/history stays available; sending is disabled in the composer.
 */
export function ConversationQuotaBanner() {
  const t = useTranslations("Inbox.composer");

  return (
    <div
      role="status"
      data-conversation-quota-banner="true"
      className="mx-3 mb-2 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-destructive">
          {t("conversationQuotaBlockedTitle")}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t("conversationQuotaBlockedBody")}
        </p>
        <Link
          href={CONVERSATION_QUOTA_UPGRADE_PATH}
          className="mt-1.5 inline-flex text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80"
        >
          {t("conversationQuotaCta")}
        </Link>
      </div>
    </div>
  );
}
