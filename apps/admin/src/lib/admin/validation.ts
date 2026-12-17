// Server-side validation for admin form inputs. Pure and unit tested.
// Rule coherence mirrors the CHECK constraints in migration 112:
//   - global/rollout rules have no subject_id; rollout requires 0..100
//   - user/account/plan rules require a subject_id and no rollout
//   - only rollout rules carry rollout_percentage
// plus light UX checks (UUID shape for user/account, ISO timestamps).

import {
  parsePlatformAdminRole,
  type PlatformAdminRole,
  type RuleSubjectType,
} from '@/lib/auth/roles';

export type ValidationResult<T> =
  { ok: true; value: T } | { ok: false; error: string };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUBJECT_TYPES: readonly string[] = [
  'global',
  'user',
  'account',
  'plan',
  'rollout',
];
const FLAG_STATUSES: readonly string[] = ['active', 'archived'];

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function formString(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function parseBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(normalized)) return true;
  if (['false', '0', 'off', 'no'].includes(normalized)) return false;
  return null;
}

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseOptionalInteger(value: unknown): number | null | 'invalid' {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : 'invalid';
  }
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) return 'invalid';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 'invalid';
}

function parseOptionalTimestamp(
  value: unknown
): { ok: true; value: string | null } | { ok: false } {
  const raw = trimmedOrNull(value);
  if (raw === null) return { ok: true, value: null };
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return { ok: false };
  return { ok: true, value: new Date(parsed).toISOString() };
}

// ============================================================
// Feature flag update
// ============================================================
export interface FlagUpdateInput {
  defaultEnabled: boolean;
  status: 'active' | 'archived';
}

export function validateFlagUpdateInput(raw: {
  defaultEnabled?: unknown;
  status?: unknown;
}): ValidationResult<FlagUpdateInput> {
  const defaultEnabled = parseBool(raw.defaultEnabled);
  if (defaultEnabled === null)
    return { ok: false, error: 'invalid_default_enabled' };
  const status = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!FLAG_STATUSES.includes(status))
    return { ok: false, error: 'invalid_status' };
  return {
    ok: true,
    value: { defaultEnabled, status: status as 'active' | 'archived' },
  };
}

// ============================================================
// Targeting rule creation
// ============================================================
export interface RuleInput {
  flagKey: string;
  subjectType: RuleSubjectType;
  subjectId: string | null;
  enabled: boolean;
  priority: number;
  rolloutPercentage: number | null;
  startsAt: string | null;
  endsAt: string | null;
}

export function validateRuleInput(raw: {
  flagKey?: unknown;
  subjectType?: unknown;
  subjectId?: unknown;
  enabled?: unknown;
  priority?: unknown;
  rolloutPercentage?: unknown;
  startsAt?: unknown;
  endsAt?: unknown;
}): ValidationResult<RuleInput> {
  const flagKey = trimmedOrNull(raw.flagKey);
  if (!flagKey || flagKey.length > 200)
    return { ok: false, error: 'invalid_flag' };

  const subjectTypeRaw =
    typeof raw.subjectType === 'string' ? raw.subjectType.trim() : '';
  if (!SUBJECT_TYPES.includes(subjectTypeRaw)) {
    return { ok: false, error: 'invalid_subject_type' };
  }
  const subjectType = subjectTypeRaw as RuleSubjectType;

  const enabled = parseBool(raw.enabled);
  if (enabled === null) return { ok: false, error: 'invalid_enabled' };

  const priorityParsed = parseOptionalInteger(raw.priority);
  if (priorityParsed === 'invalid')
    return { ok: false, error: 'invalid_priority' };
  const priority = priorityParsed ?? 0;

  const subjectIdRaw = trimmedOrNull(raw.subjectId);
  const rolloutParsed = parseOptionalInteger(raw.rolloutPercentage);
  if (rolloutParsed === 'invalid') {
    return { ok: false, error: 'invalid_rollout_percentage' };
  }

  let subjectId: string | null = null;
  let rolloutPercentage: number | null = null;

  if (subjectType === 'global') {
    if (subjectIdRaw !== null)
      return { ok: false, error: 'subject_id_not_allowed' };
    if (rolloutParsed !== null) {
      return { ok: false, error: 'rollout_percentage_not_allowed' };
    }
  } else if (subjectType === 'rollout') {
    if (subjectIdRaw !== null)
      return { ok: false, error: 'subject_id_not_allowed' };
    if (rolloutParsed === null || rolloutParsed < 0 || rolloutParsed > 100) {
      return { ok: false, error: 'invalid_rollout_percentage' };
    }
    rolloutPercentage = rolloutParsed;
  } else {
    if (rolloutParsed !== null) {
      return { ok: false, error: 'rollout_percentage_not_allowed' };
    }
    if (subjectIdRaw === null)
      return { ok: false, error: 'subject_id_required' };
    if (subjectType === 'user' || subjectType === 'account') {
      if (!isUuid(subjectIdRaw))
        return { ok: false, error: 'invalid_subject_id' };
    } else if (subjectIdRaw.length > 200) {
      return { ok: false, error: 'invalid_subject_id' };
    }
    subjectId = subjectIdRaw;
  }

  const startsAtResult = parseOptionalTimestamp(raw.startsAt);
  if (!startsAtResult.ok) return { ok: false, error: 'invalid_starts_at' };
  const endsAtResult = parseOptionalTimestamp(raw.endsAt);
  if (!endsAtResult.ok) return { ok: false, error: 'invalid_ends_at' };

  if (
    startsAtResult.value !== null &&
    endsAtResult.value !== null &&
    Date.parse(startsAtResult.value) >= Date.parse(endsAtResult.value)
  ) {
    return { ok: false, error: 'invalid_window' };
  }

  return {
    ok: true,
    value: {
      flagKey,
      subjectType,
      subjectId,
      enabled,
      priority,
      rolloutPercentage,
      startsAt: startsAtResult.value,
      endsAt: endsAtResult.value,
    },
  };
}

// ============================================================
// Account feature override (upsert)
// ============================================================
export interface OverrideInput {
  accountId: string;
  featureKey: string;
  enabled: boolean;
  limitValue: number | null;
  reason: string | null;
  expiresAt: string | null;
}

export function validateOverrideInput(raw: {
  accountId?: unknown;
  featureKey?: unknown;
  enabled?: unknown;
  limitValue?: unknown;
  reason?: unknown;
  expiresAt?: unknown;
}): ValidationResult<OverrideInput> {
  const accountId = trimmedOrNull(raw.accountId);
  if (!accountId || !isUuid(accountId))
    return { ok: false, error: 'invalid_account_id' };

  const featureKey = trimmedOrNull(raw.featureKey);
  if (!featureKey || featureKey.length > 200) {
    return { ok: false, error: 'invalid_feature_key' };
  }

  const enabled = parseBool(raw.enabled);
  if (enabled === null) return { ok: false, error: 'invalid_enabled' };

  const limitParsed = parseOptionalInteger(raw.limitValue);
  if (limitParsed === 'invalid' || (limitParsed !== null && limitParsed < 0)) {
    return { ok: false, error: 'invalid_limit_value' };
  }

  const reason = trimmedOrNull(raw.reason);
  if (reason !== null && reason.length > 500) {
    return { ok: false, error: 'invalid_reason' };
  }

  const expiresResult = parseOptionalTimestamp(raw.expiresAt);
  if (!expiresResult.ok) return { ok: false, error: 'invalid_expires_at' };

  return {
    ok: true,
    value: {
      accountId,
      featureKey,
      enabled,
      limitValue: limitParsed,
      reason,
      expiresAt: expiresResult.value,
    },
  };
}

// ============================================================
// Platform admin management
// ============================================================
export interface AdminAddInput {
  email: string;
  role: PlatformAdminRole;
  notes: string | null;
}

export function validateAdminAddInput(raw: {
  email?: unknown;
  role?: unknown;
  notes?: unknown;
}): ValidationResult<AdminAddInput> {
  const email = trimmedOrNull(raw.email)?.toLowerCase() ?? '';
  if (email.length === 0 || email.length > 254 || !EMAIL_RE.test(email)) {
    return { ok: false, error: 'invalid_email' };
  }
  const role = parsePlatformAdminRole(raw.role);
  if (!role) return { ok: false, error: 'invalid_role' };
  const notes = trimmedOrNull(raw.notes);
  if (notes !== null && notes.length > 500) {
    return { ok: false, error: 'invalid_notes' };
  }
  return { ok: true, value: { email, role, notes } };
}

export interface AdminUpdateInput {
  userId: string;
  role: PlatformAdminRole;
  notes: string | null;
}

export function validateAdminUpdateInput(raw: {
  userId?: unknown;
  role?: unknown;
  notes?: unknown;
}): ValidationResult<AdminUpdateInput> {
  const userId = trimmedOrNull(raw.userId);
  if (!userId || !isUuid(userId)) return { ok: false, error: 'invalid_id' };
  const role = parsePlatformAdminRole(raw.role);
  if (!role) return { ok: false, error: 'invalid_role' };
  const notes = trimmedOrNull(raw.notes);
  if (notes !== null && notes.length > 500) {
    return { ok: false, error: 'invalid_notes' };
  }
  return { ok: true, value: { userId, role, notes } };
}

export function validateAdminRemoveInput(raw: {
  userId?: unknown;
}): ValidationResult<{ userId: string }> {
  const userId = trimmedOrNull(raw.userId);
  if (!userId || !isUuid(userId)) return { ok: false, error: 'invalid_id' };
  return { ok: true, value: { userId } };
}

export function validateIdInput(value: unknown): ValidationResult<string> {
  const id = trimmedOrNull(value);
  if (!id || !isUuid(id)) return { ok: false, error: 'invalid_id' };
  return { ok: true, value: id };
}
