// Server-side mutation handlers for platform_admins. Superadmin only,
// audited in admin_audit_log, with a last-superadmin guard that prevents
// removing or demoting the final superadmin.

import type { AdminIdentity } from '@/lib/auth/guard';
import { canManageAdmins } from '@/lib/auth/roles';
import { recordAdminAudit } from './audit';
import * as db from './db';
import { wouldRemoveLastSuperadmin } from './last-superadmin';
import type { MutationOutcome } from './types';
import {
  formString,
  validateAdminAddInput,
  validateAdminRemoveInput,
  validateAdminUpdateInput,
} from './validation';

export async function addPlatformAdminAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canManageAdmins(actor.role)) return { ok: false, error: 'forbidden' };

  const parsed = validateAdminAddInput({
    email: formString(form, 'email'),
    role: formString(form, 'role'),
    notes: formString(form, 'notes'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const user = await db.findAuthUserByEmail(parsed.value.email);
  if (!user.ok) return { ok: false, error: 'lookup_failed' };
  if (!user.data) return { ok: false, error: 'user_not_found' };

  const existing = await db.getPlatformAdminRow(user.data.id);
  if (!existing.ok) return { ok: false, error: 'lookup_failed' };
  if (existing.data) return { ok: false, error: 'already_admin' };

  const inserted = await db.insertPlatformAdmin({
    user_id: user.data.id,
    role: parsed.value.role,
    notes: parsed.value.notes,
    created_by: actor.userId,
  });
  if (!inserted.ok) {
    return {
      ok: false,
      error: inserted.code === '23505' ? 'already_admin' : 'create_failed',
    };
  }

  const audited = await recordAdminAudit({
    actorUserId: actor.userId,
    action: 'platform_admin.add',
    entity: 'platform_admin',
    entityKey: inserted.data.user_id,
    before: null,
    after: { ...inserted.data, email: user.data.email },
  });
  if (!audited) return { ok: false, error: 'audit_failed' };
  return { ok: true, notice: 'admin_added' };
}

export async function updatePlatformAdminAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canManageAdmins(actor.role)) return { ok: false, error: 'forbidden' };

  const parsed = validateAdminUpdateInput({
    userId: formString(form, 'user_id'),
    role: formString(form, 'role'),
    notes: formString(form, 'notes'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const admins = await db.listPlatformAdmins();
  if (!admins.ok) return { ok: false, error: 'lookup_failed' };
  const target = admins.data.find((row) => row.user_id === parsed.value.userId);
  if (!target) return { ok: false, error: 'admin_not_found' };

  if (
    wouldRemoveLastSuperadmin({
      admins: admins.data,
      targetUserId: target.user_id,
      nextRole: parsed.value.role,
    })
  ) {
    return { ok: false, error: 'last_superadmin' };
  }

  const updated = await db.updatePlatformAdminRow(target.user_id, {
    role: parsed.value.role,
    notes: parsed.value.notes,
  });
  if (!updated.ok) {
    return {
      ok: false,
      error:
        updated.code === 'admin_not_found'
          ? 'admin_not_found'
          : 'update_failed',
    };
  }

  const audited = await recordAdminAudit({
    actorUserId: actor.userId,
    action: 'platform_admin.update',
    entity: 'platform_admin',
    entityKey: updated.data.user_id,
    before: target,
    after: updated.data,
  });
  if (!audited) return { ok: false, error: 'audit_failed' };
  return { ok: true, notice: 'admin_updated' };
}

export async function removePlatformAdminAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canManageAdmins(actor.role)) return { ok: false, error: 'forbidden' };

  const parsed = validateAdminRemoveInput({
    userId: formString(form, 'user_id'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const admins = await db.listPlatformAdmins();
  if (!admins.ok) return { ok: false, error: 'lookup_failed' };
  const target = admins.data.find((row) => row.user_id === parsed.value.userId);
  if (!target) return { ok: false, error: 'admin_not_found' };

  if (
    wouldRemoveLastSuperadmin({
      admins: admins.data,
      targetUserId: target.user_id,
      nextRole: null,
    })
  ) {
    return { ok: false, error: 'last_superadmin' };
  }

  const deleted = await db.deletePlatformAdminRow(target.user_id);
  if (!deleted.ok) return { ok: false, error: 'delete_failed' };
  if (!deleted.data) return { ok: false, error: 'admin_not_found' };

  const audited = await recordAdminAudit({
    actorUserId: actor.userId,
    action: 'platform_admin.remove',
    entity: 'platform_admin',
    entityKey: target.user_id,
    before: target,
    after: null,
  });
  if (!audited) return { ok: false, error: 'audit_failed' };
  return { ok: true, notice: 'admin_removed' };
}
