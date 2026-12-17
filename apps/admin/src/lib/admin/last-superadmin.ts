import type { PlatformAdminRole } from '@/lib/auth/roles';

export interface AdminRoleRef {
  user_id: string;
  role: PlatformAdminRole;
}

export function countSuperadmins(
  admins: readonly Pick<AdminRoleRef, 'role'>[]
): number {
  return admins.filter((admin) => admin.role === 'superadmin').length;
}

export function isLastSuperadmin(
  admins: readonly AdminRoleRef[],
  userId: string
): boolean {
  const superadmins = admins.filter((admin) => admin.role === 'superadmin');
  return superadmins.length === 1 && superadmins[0].user_id === userId;
}

/**
 * Guard for removing (nextRole = null) or demoting a platform admin.
 * The last remaining superadmin can never be removed or demoted. Promoting
 * another admin or changing non-superadmins is always allowed.
 */
export function wouldRemoveLastSuperadmin(input: {
  admins: readonly AdminRoleRef[];
  targetUserId: string;
  nextRole: PlatformAdminRole | null;
}): boolean {
  if (input.nextRole === 'superadmin') return false;
  return isLastSuperadmin(input.admins, input.targetUserId);
}
