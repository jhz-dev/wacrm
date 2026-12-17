// Read-only loaders for admin pages. Server-only (service-role client).
// Every loader returns a discriminated result and logs only error codes.

import { supabaseAdmin } from '@/lib/supabase/admin';
import { countSuperadmins } from './last-superadmin';
import * as db from './db';
import type {
  AdminAuditRecord,
  FeatureFlagAuditRecord,
  FeatureFlagRow,
  FeatureRow,
  OverrideRow,
  PlanRow,
  PlatformAdminWithEmail,
  RuleRow,
} from './types';

export type QueryResult<T> =
  { ok: true; data: T } | { ok: false; code: string };

function logQueryFailure(label: string, code: string): void {
  console.error('[admin-query] failed', JSON.stringify({ label, code }));
}

function errorCode(error: { code?: string } | null | undefined): string {
  return error?.code ?? 'db_error';
}

function rows<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

// ============================================================
// Flags list page
// ============================================================
export interface FlagsListData {
  flags: FeatureFlagRow[];
  ruleCounts: Record<string, number>;
}

export async function loadFlagsListData(): Promise<QueryResult<FlagsListData>> {
  try {
    const admin = supabaseAdmin();
    const [flagsRes, rulesRes] = await Promise.all([
      admin.from('feature_flags').select('*').order('key', { ascending: true }),
      admin.from('feature_flag_rules').select('flag_key'),
    ]);
    const error = flagsRes.error ?? rulesRes.error;
    if (error) {
      logQueryFailure('flags-list', errorCode(error));
      return { ok: false, code: errorCode(error) };
    }
    const ruleCounts: Record<string, number> = {};
    for (const row of rows<{ flag_key: string }>(rulesRes.data)) {
      if (typeof row.flag_key !== 'string') continue;
      ruleCounts[row.flag_key] = (ruleCounts[row.flag_key] ?? 0) + 1;
    }
    return {
      ok: true,
      data: {
        flags: rows<FeatureFlagRow>(flagsRes.data),
        ruleCounts,
      },
    };
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    logQueryFailure('flags-list', code);
    return { ok: false, code };
  }
}

// ============================================================
// Flag detail page
// ============================================================
export interface FlagDetailData {
  flag: FeatureFlagRow;
  rules: RuleRow[];
  plans: PlanRow[];
}

export async function loadFlagDetailData(
  key: string
): Promise<QueryResult<FlagDetailData | null>> {
  try {
    const normalized = key.trim();
    if (!normalized || normalized.length > 200) {
      return { ok: true, data: null };
    }
    const admin = supabaseAdmin();
    const [flagRes, rulesRes, plansRes] = await Promise.all([
      admin
        .from('feature_flags')
        .select('*')
        .eq('key', normalized)
        .maybeSingle(),
      admin
        .from('feature_flag_rules')
        .select('*')
        .eq('flag_key', normalized)
        .order('priority', { ascending: false })
        .order('created_at', { ascending: false }),
      admin.from('plans').select('id, name').order('id', { ascending: true }),
    ]);
    const error = flagRes.error ?? rulesRes.error ?? plansRes.error;
    if (error) {
      logQueryFailure('flag-detail', errorCode(error));
      return { ok: false, code: errorCode(error) };
    }
    if (!flagRes.data) return { ok: true, data: null };
    return {
      ok: true,
      data: {
        flag: flagRes.data as FeatureFlagRow,
        rules: rows<RuleRow>(rulesRes.data),
        plans: rows<PlanRow>(plansRes.data),
      },
    };
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    logQueryFailure('flag-detail', code);
    return { ok: false, code };
  }
}

// ============================================================
// Account overrides page
// ============================================================
export interface OverridesData {
  overrides: OverrideRow[];
  features: FeatureRow[];
  plans: PlanRow[];
}

export async function loadOverridesData(): Promise<QueryResult<OverridesData>> {
  try {
    const admin = supabaseAdmin();
    const [overridesRes, featuresRes, plansRes] = await Promise.all([
      admin
        .from('account_feature_overrides')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(200),
      admin
        .from('features')
        .select('key, name, description, kind')
        .order('key', { ascending: true }),
      admin.from('plans').select('id, name').order('id', { ascending: true }),
    ]);
    const error = overridesRes.error ?? featuresRes.error ?? plansRes.error;
    if (error) {
      logQueryFailure('overrides', errorCode(error));
      return { ok: false, code: errorCode(error) };
    }
    return {
      ok: true,
      data: {
        overrides: rows<OverrideRow>(overridesRes.data),
        features: rows<FeatureRow>(featuresRes.data),
        plans: rows<PlanRow>(plansRes.data),
      },
    };
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    logQueryFailure('overrides', code);
    return { ok: false, code };
  }
}

// ============================================================
// Overview page
// ============================================================
export interface OverviewStats {
  flagsTotal: number;
  flagsActive: number;
  flagsArchived: number;
  rulesTotal: number;
  platformAdminsTotal: number;
  featuresTotal: number;
  overridesTotal: number;
}

export interface RecentAuditItem {
  key: string;
  source: 'admin' | 'feature_flag';
  action: string;
  entity: string;
  entityKey: string | null;
  actorUserId: string | null;
  createdAt: string;
}

export interface OverviewData {
  stats: OverviewStats;
  recentAudit: RecentAuditItem[];
}

export async function loadOverviewData(): Promise<QueryResult<OverviewData>> {
  try {
    const admin = supabaseAdmin();
    const [
      flagsRes,
      rulesRes,
      adminsRes,
      featuresRes,
      overridesRes,
      adminAuditRes,
      flagAuditRes,
    ] = await Promise.all([
      admin.from('feature_flags').select('key, status'),
      admin.from('feature_flag_rules').select('id'),
      admin.from('platform_admins').select('user_id'),
      admin.from('features').select('key'),
      admin.from('account_feature_overrides').select('id'),
      admin
        .from('admin_audit_log')
        .select('id, actor_user_id, action, entity, entity_key, created_at')
        .order('created_at', { ascending: false })
        .limit(10),
      admin
        .from('feature_flag_audit')
        .select('id, actor_user_id, action, entity, entity_key, created_at')
        .order('created_at', { ascending: false })
        .limit(10),
    ]);
    const error =
      flagsRes.error ??
      rulesRes.error ??
      adminsRes.error ??
      featuresRes.error ??
      overridesRes.error ??
      adminAuditRes.error ??
      flagAuditRes.error;
    if (error) {
      logQueryFailure('overview', errorCode(error));
      return { ok: false, code: errorCode(error) };
    }

    const flagRows = rows<{ key: string; status: string }>(flagsRes.data);
    const stats: OverviewStats = {
      flagsTotal: flagRows.length,
      flagsActive: flagRows.filter((row) => row.status === 'active').length,
      flagsArchived: flagRows.filter((row) => row.status === 'archived').length,
      rulesTotal: rows<{ id: string }>(rulesRes.data).length,
      platformAdminsTotal: rows<{ user_id: string }>(adminsRes.data).length,
      featuresTotal: rows<{ key: string }>(featuresRes.data).length,
      overridesTotal: rows<{ id: string }>(overridesRes.data).length,
    };

    const adminItems: RecentAuditItem[] = rows<AdminAuditRecord>(
      adminAuditRes.data
    ).map((row) => ({
      key: `admin:${row.id}`,
      source: 'admin',
      action: row.action,
      entity: row.entity,
      entityKey: row.entity_key,
      actorUserId: row.actor_user_id,
      createdAt: row.created_at,
    }));
    const flagItems: RecentAuditItem[] = rows<FeatureFlagAuditRecord>(
      flagAuditRes.data
    ).map((row) => ({
      key: `flag:${row.id}`,
      source: 'feature_flag',
      action: row.action,
      entity: row.entity,
      entityKey: row.entity_key,
      actorUserId: row.actor_user_id,
      createdAt: row.created_at,
    }));

    const recentAudit = [...adminItems, ...flagItems]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 10);

    return { ok: true, data: { stats, recentAudit } };
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    logQueryFailure('overview', code);
    return { ok: false, code };
  }
}

// ============================================================
// Admins page
// ============================================================
export interface AdminsData {
  admins: PlatformAdminWithEmail[];
  superadminCount: number;
}

export async function loadAdminsData(): Promise<QueryResult<AdminsData>> {
  const listed = await db.listPlatformAdmins();
  if (!listed.ok) {
    logQueryFailure('admins', listed.code);
    return { ok: false, code: listed.code };
  }
  const admins: PlatformAdminWithEmail[] = await Promise.all(
    listed.data.map(async (row) => {
      const user = await db.getAuthUserById(row.user_id);
      if (!user.ok) {
        logQueryFailure('admin-email', user.code);
        return { ...row, email: null };
      }
      return { ...row, email: user.data?.email ?? null };
    })
  );
  return {
    ok: true,
    data: { admins, superadminCount: countSuperadmins(admins) },
  };
}

// ============================================================
// Audit page
// ============================================================
export interface AuditData {
  adminAudit: AdminAuditRecord[];
  featureFlagAudit: FeatureFlagAuditRecord[];
}

export async function loadAuditData(): Promise<QueryResult<AuditData>> {
  try {
    const admin = supabaseAdmin();
    const [adminRes, flagRes] = await Promise.all([
      admin
        .from('admin_audit_log')
        .select(
          'id, actor_user_id, action, entity, entity_key, before, after, created_at'
        )
        .order('created_at', { ascending: false })
        .limit(100),
      admin
        .from('feature_flag_audit')
        .select(
          'id, entity, entity_key, action, actor_user_id, before, after, created_at'
        )
        .order('created_at', { ascending: false })
        .limit(100),
    ]);
    const error = adminRes.error ?? flagRes.error;
    if (error) {
      logQueryFailure('audit', errorCode(error));
      return { ok: false, code: errorCode(error) };
    }
    return {
      ok: true,
      data: {
        adminAudit: rows<AdminAuditRecord>(adminRes.data),
        featureFlagAudit: rows<FeatureFlagAuditRecord>(flagRes.data),
      },
    };
  } catch (err) {
    const code = err instanceof Error ? err.name : 'exception';
    logQueryFailure('audit', code);
    return { ok: false, code };
  }
}
