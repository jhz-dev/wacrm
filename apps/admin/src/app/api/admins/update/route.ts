import { NextResponse } from 'next/server';
import { updatePlatformAdminAction } from '@/lib/admin/admin-actions';
import { canManageAdmins } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: '/admins',
    authorize: (actor) => canManageAdmins(actor.role),
    execute: (actor, form) => updatePlatformAdminAction(actor, form),
  });
}
