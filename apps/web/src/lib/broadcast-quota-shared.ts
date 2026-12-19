// ============================================================
// Shared pure helpers/types for the paid Broadcasts module quota.
// Safe to import in client and server code (no Node APIs).
// ============================================================

export const BROADCAST_QUOTA_EXCEEDED_MESSAGE = 'broadcast_quota_exceeded';
export const BROADCASTS_NOT_AVAILABLE_MESSAGE = 'broadcasts_not_available';

export interface BroadcastQuotaPayload {
  has_module: boolean;
  period: string | null;
  used: number;
  /** null = unlimited (Business). */
  limit: number | null;
}

/** True when the account has the module but exhausted its monthly campaigns. */
export function isBroadcastQuotaExhausted(
  quota: BroadcastQuotaPayload | null,
): boolean {
  return (
    quota?.has_module === true &&
    quota.limit != null &&
    quota.used >= quota.limit
  );
}

/** Maps Supabase/trigger error messages to a machine code. */
export function broadcastTriggerErrorCode(message: string | null | undefined): string | null {
  const text = String(message ?? '');
  if (text.includes(BROADCAST_QUOTA_EXCEEDED_MESSAGE)) {
    return BROADCAST_QUOTA_EXCEEDED_MESSAGE;
  }
  if (text.includes(BROADCASTS_NOT_AVAILABLE_MESSAGE)) {
    return BROADCASTS_NOT_AVAILABLE_MESSAGE;
  }
  return null;
}
