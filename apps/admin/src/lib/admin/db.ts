// Server-side data access for the admin app. All reads/writes go through
// the service-role client; platform_admins and admin_audit_log have RLS
// enabled with zero policies and no anon/authenticated grants (migration 114).

import { supabaseAdmin } from '@/lib/supabase/admin';
import { parsePlatformAdminRole } from '@/lib/auth/roles';
import type {
  FeatureFlagRow,
  OverrideRow,
  PlatformAdminRecord,
  RuleRow,
} from './types';

export type DbResult<T> = { ok: true; data: T } | { ok: false; code: string };

function failCode(error: { code?: string } | null | undefined): string {
  return error?.code ?? 'db_error';
}

async function runDb<T>(
  label: string,
  fn: () => Promise<DbResult<T>>
): Promise<DbResult<T>> {
  try {
    return await fn();
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    console.error('[admin-db] query failed', JSON.stringify({ label, code }));
    return { ok: false, code };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function normalizePlatformAdminRow(raw: unknown): PlatformAdminRecord | null {
  const row = asRecord(raw);
  if (!row || typeof row.user_id !== 'string') return null;
  const role = parsePlatformAdminRole(row.role);
  if (!role) return null;
  return {
    user_id: row.user_id,
    role,
    notes: typeof row.notes === 'string' ? row.notes : null,
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

// ============================================================
// Platform admins
// ============================================================

export function getPlatformAdminRow(
  userId: string
): Promise<DbResult<PlatformAdminRecord | null>> {
  return runDb('getPlatformAdminRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('platform_admins')
      .select('user_id, role, notes, created_by, created_at, updated_at')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? normalizePlatformAdminRow(data) : null };
  });
}

export function listPlatformAdmins(): Promise<DbResult<PlatformAdminRecord[]>> {
  return runDb('listPlatformAdmins', async () => {
    const { data, error } = await supabaseAdmin()
      .from('platform_admins')
      .select('user_id, role, notes, created_by, created_at, updated_at')
      .order('created_at', { ascending: true });
    if (error) return { ok: false, code: failCode(error) };
    const rows = (Array.isArray(data) ? data : [])
      .map(normalizePlatformAdminRow)
      .filter((row): row is PlatformAdminRecord => row !== null);
    return { ok: true, data: rows };
  });
}

export function insertPlatformAdmin(row: {
  user_id: string;
  role: string;
  notes: string | null;
  created_by: string | null;
}): Promise<DbResult<PlatformAdminRecord>> {
  return runDb('insertPlatformAdmin', async () => {
    const { data, error } = await supabaseAdmin()
      .from('platform_admins')
      .insert(row)
      .select('user_id, role, notes, created_by, created_at, updated_at')
      .single();
    if (error) return { ok: false, code: failCode(error) };
    const normalized = normalizePlatformAdminRow(data);
    if (!normalized) return { ok: false, code: 'invalid_row' };
    return { ok: true, data: normalized };
  });
}

export function updatePlatformAdminRow(
  userId: string,
  patch: { role: string; notes: string | null }
): Promise<DbResult<PlatformAdminRecord>> {
  return runDb('updatePlatformAdminRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('platform_admins')
      .update(patch)
      .eq('user_id', userId)
      .select('user_id, role, notes, created_by, created_at, updated_at')
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    const normalized = data ? normalizePlatformAdminRow(data) : null;
    if (!normalized) return { ok: false, code: 'admin_not_found' };
    return { ok: true, data: normalized };
  });
}

export function deletePlatformAdminRow(
  userId: string
): Promise<DbResult<PlatformAdminRecord | null>> {
  return runDb('deletePlatformAdminRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('platform_admins')
      .delete()
      .eq('user_id', userId)
      .select('user_id, role, notes, created_by, created_at, updated_at')
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? normalizePlatformAdminRow(data) : null };
  });
}

export function findAuthUserByEmail(
  email: string
): Promise<DbResult<{ id: string; email: string } | null>> {
  return runDb('findAuthUserByEmail', async () => {
    const admin = supabaseAdmin();
    const target = email.trim().toLowerCase();
    const perPage = 1000;
    const maxPages = 50;
    for (let page = 1; page <= maxPages; page += 1) {
      const { data, error } = await admin.auth.admin.listUsers({
        page,
        perPage,
      });
      if (error) return { ok: false, code: failCode(error) };
      const users = Array.isArray(data?.users) ? data.users : [];
      for (const user of users) {
        if (
          typeof user.email === 'string' &&
          user.email.toLowerCase() === target
        ) {
          return { ok: true, data: { id: user.id, email: user.email } };
        }
      }
      if (users.length < perPage) break;
    }
    return { ok: true, data: null };
  });
}

export function getAuthUserById(
  userId: string
): Promise<DbResult<{ id: string; email: string | null } | null>> {
  return runDb('getAuthUserById', async () => {
    const { data, error } =
      await supabaseAdmin().auth.admin.getUserById(userId);
    if (error) return { ok: false, code: failCode(error) };
    const user = data.user;
    if (!user) return { ok: true, data: null };
    return {
      ok: true,
      data: {
        id: user.id,
        email: typeof user.email === 'string' ? user.email : null,
      },
    };
  });
}

// ============================================================
// Feature flags, rules and account overrides
// ============================================================

export function getFlagByKey(
  key: string
): Promise<DbResult<FeatureFlagRow | null>> {
  return runDb('getFlagByKey', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flags')
      .select('*')
      .eq('key', key)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as FeatureFlagRow) : null };
  });
}

export function updateFlagRow(
  key: string,
  patch: { default_enabled: boolean; status: string; updated_by: string | null }
): Promise<DbResult<FeatureFlagRow | null>> {
  return runDb('updateFlagRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flags')
      .update(patch)
      .eq('key', key)
      .select('*')
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as FeatureFlagRow) : null };
  });
}

export function getRuleById(id: string): Promise<DbResult<RuleRow | null>> {
  return runDb('getRuleById', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flag_rules')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as RuleRow) : null };
  });
}

export function insertRuleRow(row: {
  flag_key: string;
  subject_type: string;
  subject_id: string | null;
  enabled: boolean;
  priority: number;
  rollout_percentage: number | null;
  starts_at: string | null;
  ends_at: string | null;
}): Promise<DbResult<RuleRow | null>> {
  return runDb('insertRuleRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flag_rules')
      .insert(row)
      .select('*')
      .single();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as RuleRow) : null };
  });
}

export function deleteRuleRow(id: string): Promise<DbResult<RuleRow | null>> {
  return runDb('deleteRuleRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flag_rules')
      .delete()
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as RuleRow) : null };
  });
}

export function getOverrideById(
  id: string
): Promise<DbResult<OverrideRow | null>> {
  return runDb('getOverrideById', async () => {
    const { data, error } = await supabaseAdmin()
      .from('account_feature_overrides')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as OverrideRow) : null };
  });
}

export function getOverride(
  accountId: string,
  featureKey: string
): Promise<DbResult<OverrideRow | null>> {
  return runDb('getOverride', async () => {
    const { data, error } = await supabaseAdmin()
      .from('account_feature_overrides')
      .select('*')
      .eq('account_id', accountId)
      .eq('feature_key', featureKey)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as OverrideRow) : null };
  });
}

export function upsertOverrideRow(row: {
  account_id: string;
  feature_key: string;
  enabled: boolean;
  limit_value: number | null;
  reason: string | null;
  expires_at: string | null;
  granted_by: string | null;
}): Promise<DbResult<OverrideRow | null>> {
  return runDb('upsertOverrideRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('account_feature_overrides')
      .upsert(row, { onConflict: 'account_id,feature_key' })
      .select('*')
      .single();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as OverrideRow) : null };
  });
}

export function deleteOverrideRow(
  id: string
): Promise<DbResult<OverrideRow | null>> {
  return runDb('deleteOverrideRow', async () => {
    const { data, error } = await supabaseAdmin()
      .from('account_feature_overrides')
      .delete()
      .eq('id', id)
      .select('*')
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data ? (data as OverrideRow) : null };
  });
}

// ============================================================
// Existence checks for rule/override subjects
// ============================================================

export function flagExists(key: string): Promise<DbResult<boolean>> {
  return runDb('flagExists', async () => {
    const { data, error } = await supabaseAdmin()
      .from('feature_flags')
      .select('key')
      .eq('key', key)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data !== null };
  });
}

export function featureExists(key: string): Promise<DbResult<boolean>> {
  return runDb('featureExists', async () => {
    const { data, error } = await supabaseAdmin()
      .from('features')
      .select('key')
      .eq('key', key)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data !== null };
  });
}

export function accountExists(id: string): Promise<DbResult<boolean>> {
  return runDb('accountExists', async () => {
    const { data, error } = await supabaseAdmin()
      .from('accounts')
      .select('id')
      .eq('id', id)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data !== null };
  });
}

export function planExists(id: string): Promise<DbResult<boolean>> {
  return runDb('planExists', async () => {
    const { data, error } = await supabaseAdmin()
      .from('plans')
      .select('id')
      .eq('id', id)
      .maybeSingle();
    if (error) return { ok: false, code: failCode(error) };
    return { ok: true, data: data !== null };
  });
}
