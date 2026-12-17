import { NextResponse } from 'next/server';
import { updateFlagAction } from '@/lib/admin/flag-actions';
import { canEditFlags } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: '/flags',
    authorize: (actor) => canEditFlags(actor.role),
    execute: (actor, form) => updateFlagAction(actor, form),
  });
}
