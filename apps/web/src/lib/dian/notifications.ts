// ============================================================
// dian/notifications.ts — best-effort owner/admin notifications.
//
// Notification failures never revert a fiscal transition. Titles/bodies
// carry only safe invoice references and sanitized reasons (no secrets,
// no full customer PII); the UI deep-link is embedded in the body.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

export type DianNotificationEvent =
  | "accepted"
  | "rejected"
  | "failed"
  | "submission_uncertain";

export interface DianNotificationInput {
  accountId: string;
  invoiceId: string;
  event: DianNotificationEvent;
  invoiceLabel?: string | null;
  prefix?: string | null;
  number?: number | null;
  reason?: string | null;
}

const NOTIFICATION_TYPES: Record<DianNotificationEvent, string> = {
  accepted: "dian_invoice_accepted",
  rejected: "dian_invoice_rejected",
  failed: "dian_invoice_failed",
  submission_uncertain: "dian_invoice_uncertain",
};

function safeReason(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

function buildCopy(input: DianNotificationInput): { title: string; body: string } {
  const label =
    input.invoiceLabel ??
    (input.prefix && input.number
      ? `${input.prefix}-${input.number}`
      : input.invoiceId);
  const link = `/facturacion/${input.invoiceId}`;
  switch (input.event) {
    case "accepted":
      return {
        title: "DIAN invoice accepted",
        body: `Invoice ${label} was accepted by DIAN. View: ${link}`,
      };
    case "rejected": {
      const reason = safeReason(input.reason);
      return {
        title: "DIAN invoice rejected",
        body: `Invoice ${label} was rejected${reason ? `: ${reason}` : ""}. View: ${link}`,
      };
    }
    case "submission_uncertain":
      return {
        title: "DIAN submission uncertain",
        body: `Invoice ${label} has an uncertain submission and requires reconciliation. View: ${link}`,
      };
    case "failed":
    default: {
      const reason = safeReason(input.reason);
      return {
        title: "DIAN invoice failed",
        body: `Invoice ${label} failed${reason ? `: ${reason}` : ""}. View: ${link}`,
      };
    }
  }
}

async function loadRecipients(
  db: SupabaseClient,
  accountId: string,
): Promise<string[]> {
  const recipients = new Set<string>();
  try {
    const { data } = await db
      .from("profiles")
      .select("user_id, account_role")
      .eq("account_id", accountId)
      .in("account_role", ["owner", "admin"]);
    if (Array.isArray(data)) {
      for (const row of data) {
        const record = row as { user_id?: unknown };
        if (typeof record.user_id === "string" && record.user_id.length > 0) {
          recipients.add(record.user_id);
        }
      }
    }
  } catch {
    // fall through to account owner
  }
  if (recipients.size === 0) {
    try {
      const { data } = await db
        .from("accounts")
        .select("owner_user_id")
        .eq("id", accountId)
        .maybeSingle();
      const record = data as { owner_user_id?: unknown } | null;
      if (typeof record?.owner_user_id === "string" && record.owner_user_id) {
        recipients.add(record.owner_user_id);
      }
    } catch {
      // best effort only
    }
  }
  return Array.from(recipients).slice(0, 10);
}

/** Best-effort notification; returns true when at least one row inserted. */
export async function notifyDianInvoiceEvent(
  db: SupabaseClient,
  input: DianNotificationInput,
): Promise<boolean> {
  try {
    if (!input.accountId || !input.invoiceId) return false;
    const recipients = await loadRecipients(db, input.accountId);
    if (recipients.length === 0) return false;
    const copy = buildCopy(input);
    const type = NOTIFICATION_TYPES[input.event];
    let inserted = false;
    for (const userId of recipients) {
      try {
        const { error } = await db.from("notifications").insert({
          account_id: input.accountId,
          user_id: userId,
          type,
          title: copy.title,
          body: copy.body,
        });
        if (!error) inserted = true;
      } catch {
        // continue with other recipients
      }
    }
    return inserted;
  } catch (err) {
    console.error(
      "[dian notifications] failed:",
      JSON.stringify({
        accountId: input.accountId,
        invoiceId: input.invoiceId,
        event: input.event,
        code: err instanceof Error ? err.name : "unknown",
      }),
    );
    return false;
  }
}

export const DIAN_NOTIFICATION_TYPES = NOTIFICATION_TYPES;
