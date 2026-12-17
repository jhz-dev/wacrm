import { NextResponse } from 'next/server';
import { upsertOverrideAction } from '@/lib/admin/flag-actions';
import { canManageAccountOverrides } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: '/flags',
    authorize: (actor) => canManageAccountOverrides(actor.role),
    execute: (actor, form) => upsertOverrideAction(actor, form),
  });
}
