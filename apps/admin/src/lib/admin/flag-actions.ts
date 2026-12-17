// Server-side mutation handlers for feature flags, targeting rules and
// account feature overrides. Called only from admin route handlers after
// the CSRF/auth/role gate; each mutation is validated, applied with the
// service-role client and recorded in admin_audit_log.

import type { AdminIdentity } from '@/lib/auth/guard';
import {
  canEditFlags,
  canManageAccountOverrides,
  canManageRuleSubject,
} from '@/lib/auth/roles';
import { recordAdminAudit } from './audit';
import * as db from './db';
import type { MutationOutcome } from './types';
import {
  formString,
  validateFlagUpdateInput,
  validateIdInput,
  validateOverrideInput,
  validateRuleInput,
} from './validation';

async function finishAudit(
  input: Parameters<typeof recordAdminAudit>[0]
): Promise<MutationOutcome> {
  const audited = await recordAdminAudit(input);
  if (!audited) return { ok: false, error: 'audit_failed' };
  return { ok: true };
}

export async function updateFlagAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canEditFlags(actor.role)) return { ok: false, error: 'forbidden' };

  const key = formString(form, 'key');
  if (!key || key.length > 200) return { ok: false, error: 'invalid_flag' };

  const parsed = validateFlagUpdateInput({
    defaultEnabled: formString(form, 'default_enabled'),
    status: formString(form, 'status'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const before = await db.getFlagByKey(key);
  if (!before.ok) return { ok: false, error: 'lookup_failed' };
  if (!before.data) return { ok: false, error: 'flag_not_found' };

  const updated = await db.updateFlagRow(key, {
    default_enabled: parsed.value.defaultEnabled,
    status: parsed.value.status,
    updated_by: actor.userId,
  });
  if (!updated.ok) return { ok: false, error: 'update_failed' };
  if (!updated.data) return { ok: false, error: 'flag_not_found' };

  const audited = await finishAudit({
    actorUserId: actor.userId,
    action: 'flag.update',
    entity: 'feature_flag',
    entityKey: key,
    before: before.data,
    after: updated.data,
  });
  if (!audited.ok) return audited;
  return { ok: true, notice: 'flag_updated' };
}

export async function createRuleAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  const parsed = validateRuleInput({
    flagKey: formString(form, 'flag_key'),
    subjectType: formString(form, 'subject_type'),
    subjectId: formString(form, 'subject_id'),
    enabled: formString(form, 'enabled'),
    priority: formString(form, 'priority'),
    rolloutPercentage: formString(form, 'rollout_percentage'),
    startsAt: formString(form, 'starts_at'),
    endsAt: formString(form, 'ends_at'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  if (!canManageRuleSubject(actor.role, parsed.value.subjectType)) {
    return { ok: false, error: 'forbidden' };
  }

  const flag = await db.flagExists(parsed.value.flagKey);
  if (!flag.ok) return { ok: false, error: 'lookup_failed' };
  if (!flag.data) return { ok: false, error: 'flag_not_found' };

  if (parsed.value.subjectType === 'account' && parsed.value.subjectId) {
    const exists = await db.accountExists(parsed.value.subjectId);
    if (!exists.ok) return { ok: false, error: 'lookup_failed' };
    if (!exists.data) return { ok: false, error: 'subject_not_found' };
  } else if (parsed.value.subjectType === 'plan' && parsed.value.subjectId) {
    const exists = await db.planExists(parsed.value.subjectId);
    if (!exists.ok) return { ok: false, error: 'lookup_failed' };
    if (!exists.data) return { ok: false, error: 'subject_not_found' };
  } else if (parsed.value.subjectType === 'user' && parsed.value.subjectId) {
    const user = await db.getAuthUserById(parsed.value.subjectId);
    if (!user.ok) return { ok: false, error: 'lookup_failed' };
    if (!user.data) return { ok: false, error: 'subject_not_found' };
  }

  const inserted = await db.insertRuleRow({
    flag_key: parsed.value.flagKey,
    subject_type: parsed.value.subjectType,
    subject_id: parsed.value.subjectId,
    enabled: parsed.value.enabled,
    priority: parsed.value.priority,
    rollout_percentage: parsed.value.rolloutPercentage,
    starts_at: parsed.value.startsAt,
    ends_at: parsed.value.endsAt,
  });
  if (!inserted.ok) return { ok: false, error: 'create_failed' };
  if (!inserted.data) return { ok: false, error: 'create_failed' };

  const audited = await finishAudit({
    actorUserId: actor.userId,
    action: 'rule.create',
    entity: 'feature_flag_rule',
    entityKey: inserted.data.id,
    before: null,
    after: inserted.data,
  });
  if (!audited.ok) return audited;
  return { ok: true, notice: 'rule_created' };
}

export async function deleteRuleAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  const ruleId = validateIdInput(formString(form, 'rule_id'));
  if (!ruleId.ok) return { ok: false, error: 'invalid_id' };

  const before = await db.getRuleById(ruleId.value);
  if (!before.ok) return { ok: false, error: 'lookup_failed' };
  if (!before.data) return { ok: false, error: 'rule_not_found' };

  if (!canManageRuleSubject(actor.role, before.data.subject_type)) {
    return { ok: false, error: 'forbidden' };
  }

  const deleted = await db.deleteRuleRow(ruleId.value);
  if (!deleted.ok) return { ok: false, error: 'delete_failed' };
  if (!deleted.data) return { ok: false, error: 'rule_not_found' };

  const audited = await finishAudit({
    actorUserId: actor.userId,
    action: 'rule.delete',
    entity: 'feature_flag_rule',
    entityKey: ruleId.value,
    before: before.data,
    after: null,
  });
  if (!audited.ok) return audited;
  return { ok: true, notice: 'rule_deleted' };
}

export async function upsertOverrideAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canManageAccountOverrides(actor.role))
    return { ok: false, error: 'forbidden' };

  const parsed = validateOverrideInput({
    accountId: formString(form, 'account_id'),
    featureKey: formString(form, 'feature_key'),
    enabled: formString(form, 'enabled'),
    limitValue: formString(form, 'limit_value'),
    reason: formString(form, 'reason'),
    expiresAt: formString(form, 'expires_at'),
  });
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const account = await db.accountExists(parsed.value.accountId);
  if (!account.ok) return { ok: false, error: 'lookup_failed' };
  if (!account.data) return { ok: false, error: 'account_not_found' };

  const feature = await db.featureExists(parsed.value.featureKey);
  if (!feature.ok) return { ok: false, error: 'lookup_failed' };
  if (!feature.data) return { ok: false, error: 'feature_not_found' };

  const before = await db.getOverride(
    parsed.value.accountId,
    parsed.value.featureKey
  );
  if (!before.ok) return { ok: false, error: 'lookup_failed' };

  const saved = await db.upsertOverrideRow({
    account_id: parsed.value.accountId,
    feature_key: parsed.value.featureKey,
    enabled: parsed.value.enabled,
    limit_value: parsed.value.limitValue,
    reason: parsed.value.reason,
    expires_at: parsed.value.expiresAt,
    granted_by: actor.userId,
  });
  if (!saved.ok) return { ok: false, error: 'update_failed' };
  if (!saved.data) return { ok: false, error: 'update_failed' };

  const audited = await finishAudit({
    actorUserId: actor.userId,
    action: 'account_override.upsert',
    entity: 'account_feature_override',
    entityKey: `${parsed.value.accountId}:${parsed.value.featureKey}`,
    before: before.data,
    after: saved.data,
  });
  if (!audited.ok) return audited;
  return { ok: true, notice: 'override_saved' };
}

export async function deleteOverrideAction(
  actor: AdminIdentity,
  form: FormData
): Promise<MutationOutcome> {
  if (!canManageAccountOverrides(actor.role))
    return { ok: false, error: 'forbidden' };

  const overrideId = validateIdInput(formString(form, 'override_id'));
  if (!overrideId.ok) return { ok: false, error: 'invalid_id' };

  const before = await db.getOverrideById(overrideId.value);
  if (!before.ok) return { ok: false, error: 'lookup_failed' };
  if (!before.data) return { ok: false, error: 'override_not_found' };

  const deleted = await db.deleteOverrideRow(overrideId.value);
  if (!deleted.ok) return { ok: false, error: 'delete_failed' };
  if (!deleted.data) return { ok: false, error: 'override_not_found' };

  const audited = await finishAudit({
    actorUserId: actor.userId,
    action: 'account_override.delete',
    entity: 'account_feature_override',
    entityKey: `${before.data.account_id}:${before.data.feature_key}`,
    before: before.data,
    after: null,
  });
  if (!audited.ok) return audited;
  return { ok: true, notice: 'override_deleted' };
}
