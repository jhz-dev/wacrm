import type { PlatformAdminRole, RuleSubjectType } from '@/lib/auth/roles';

export type FlagStatus = 'active' | 'archived';

export interface FeatureFlagRow {
  key: string;
  name: string;
  description: string | null;
  default_enabled: boolean;
  status: FlagStatus | string;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

export interface RuleRow {
  id: string;
  flag_key: string;
  priority: number;
  subject_type: RuleSubjectType;
  subject_id: string | null;
  enabled: boolean;
  rollout_percentage: number | null;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OverrideRow {
  id: string;
  account_id: string;
  feature_key: string;
  enabled: boolean;
  limit_value: number | null;
  reason: string | null;
  expires_at: string | null;
  granted_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface FeatureRow {
  key: string;
  name: string;
  description: string | null;
  kind: string;
}

export interface PlanRow {
  id: string;
  name: string;
}

export interface PlatformAdminRecord {
  user_id: string;
  role: PlatformAdminRole;
  notes: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlatformAdminWithEmail extends PlatformAdminRecord {
  email: string | null;
}

export interface AdminAuditRecord {
  id: string;
  actor_user_id: string | null;
  action: string;
  entity: string;
  entity_key: string | null;
  before: unknown;
  after: unknown;
  created_at: string;
}

export interface FeatureFlagAuditRecord {
  id: string;
  entity: string;
  entity_key: string;
  action: string;
  actor_user_id: string | null;
  before: unknown;
  after: unknown;
  created_at: string;
}

export type MutationOutcome =
  { ok: true; notice?: string } | { ok: false; error: string };
