// Platform admin roles and the Slice 1 permission matrix.
// Pure module: safe to import from server components, client UI and tests.
// Tenant roles (profiles.account_role) never grant access here.

export const PLATFORM_ADMIN_ROLES = [
  'superadmin',
  'support',
  'viewer',
] as const;

export type PlatformAdminRole = (typeof PLATFORM_ADMIN_ROLES)[number];

export const ROLE_LABELS: Record<PlatformAdminRole, string> = {
  superadmin: 'Superadmin',
  support: 'Support',
  viewer: 'Viewer',
};

export const ROLE_DESCRIPTIONS: Record<PlatformAdminRole, string> = {
  superadmin:
    'Full access: flag defaults/status, all targeting rules, account overrides and platform admins.',
  support:
    'Read access plus audited account-scoped rules and account feature overrides. Cannot edit flag defaults/status, global/plan/rollout rules or platform admins.',
  viewer:
    'Read-only access to flags, rules, overrides, audit log and the platform admins list.',
};

export const RULE_SUBJECT_TYPES = [
  'global',
  'user',
  'account',
  'plan',
  'rollout',
] as const;

export type RuleSubjectType = (typeof RULE_SUBJECT_TYPES)[number];

export function parsePlatformAdminRole(
  value: unknown
): PlatformAdminRole | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return (PLATFORM_ADMIN_ROLES as readonly string[]).includes(normalized)
    ? (normalized as PlatformAdminRole)
    : null;
}

export function isValidPlatformAdminRole(
  value: unknown
): value is PlatformAdminRole {
  return parsePlatformAdminRole(value) !== null;
}

/** Any valid platform role can view the admin console. */
export function canViewAdmin(
  role: PlatformAdminRole | null | undefined
): boolean {
  return parsePlatformAdminRole(role) !== null;
}

export function canViewFlags(
  role: PlatformAdminRole | null | undefined
): boolean {
  return canViewAdmin(role);
}

/** Only superadmins can edit flag defaults/status. */
export function canEditFlags(
  role: PlatformAdminRole | null | undefined
): boolean {
  return role === 'superadmin';
}

export function canViewAudit(
  role: PlatformAdminRole | null | undefined
): boolean {
  return canViewAdmin(role);
}

/** All valid roles can read the platform admins list; only superadmins mutate it. */
export function canViewAdmins(
  role: PlatformAdminRole | null | undefined
): boolean {
  return canViewAdmin(role);
}

export function canManageAdmins(
  role: PlatformAdminRole | null | undefined
): boolean {
  return role === 'superadmin';
}

/** Superadmins can manage rules of any subject; support only account rules. */
export function canManageRuleSubject(
  role: PlatformAdminRole | null | undefined,
  subjectType: RuleSubjectType
): boolean {
  if (role === 'superadmin') return true;
  if (role === 'support') return subjectType === 'account';
  return false;
}

export function canManageAccountRules(
  role: PlatformAdminRole | null | undefined
): boolean {
  return role === 'superadmin' || role === 'support';
}

export function canManageAccountOverrides(
  role: PlatformAdminRole | null | undefined
): boolean {
  return role === 'superadmin' || role === 'support';
}
