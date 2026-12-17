import { NextResponse } from 'next/server';
import { deleteOverrideAction } from '@/lib/admin/flag-actions';
import { canManageAccountOverrides } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: '/overrides',
    authorize: (actor) => canManageAccountOverrides(actor.role),
    execute: (actor, form) => deleteOverrideAction(actor, form),
  });
}
