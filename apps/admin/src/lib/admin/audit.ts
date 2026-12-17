// Audit write helper for admin mutations. Every admin mutation calls
// recordAdminAudit exactly once with actor, action, entity, entity key and
// before/after snapshots. Failures are logged by code only (no payloads or
// secrets) and surfaced to the caller as `false` so actions can report
// that the audit entry was not persisted.

import { supabaseAdmin } from '@/lib/supabase/admin';

export interface AdminAuditInput {
  actorUserId: string | null;
  action: string;
  entity: string;
  entityKey: string | null;
  before: unknown;
  after: unknown;
}

export interface AdminAuditInsertRow {
  actor_user_id: string | null;
  action: string;
  entity: string;
  entity_key: string | null;
  before: unknown;
  after: unknown;
}

export function buildAdminAuditRow(
  input: AdminAuditInput
): AdminAuditInsertRow {
  return {
    actor_user_id: input.actorUserId,
    action: input.action,
    entity: input.entity,
    entity_key: input.entityKey,
    before: input.before ?? null,
    after: input.after ?? null,
  };
}

export async function recordAdminAudit(
  input: AdminAuditInput
): Promise<boolean> {
  try {
    const { error } = await supabaseAdmin()
      .from('admin_audit_log')
      .insert(buildAdminAuditRow(input));
    if (error) {
      console.error(
        '[admin-audit] write failed',
        JSON.stringify({ action: input.action, code: error.code ?? null })
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      '[admin-audit] write failed',
      JSON.stringify({
        action: input.action,
        code: err instanceof Error ? err.name : 'exception',
      })
    );
    return false;
  }
}
