// ============================================================
// Client-safe constants/types for the monthly conversation quota
// send gate (migration 093 + 109). Kept free of server imports so
// inbox components can consume the entitlement endpoint without
// pulling admin clients or node built-ins into the client bundle.
// ============================================================

export const CONVERSATION_QUOTA_EXCEEDED_CODE =
  "conversation_quota_exceeded" as const;

export const CONVERSATION_QUOTA_UPGRADE_PATH = "/settings/billing" as const;

/**
 * Shape returned by `GET /api/billing/conversation-quota` and by
 * `getConversationSendEntitlement` (camelCase domain object).
 */
export interface ConversationSendEntitlementPayload {
  allowed: boolean;
  reason: string;
  period: string;
  limit: number | null;
  used: number;
  withinQuota: boolean;
}

/** True when Chatteo must block outbound sends on the thread. */
export function isConversationQuotaBlocked(
  entitlement: ConversationSendEntitlementPayload | null | undefined,
): boolean {
  return entitlement?.allowed === false;
}

/** Detect the typed 403 code returned by send routes. */
export function isConversationQuotaExceededPayload(
  payload: unknown,
): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { code?: unknown }).code === CONVERSATION_QUOTA_EXCEEDED_CODE
  );
}
