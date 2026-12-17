import { NextResponse } from 'next/server';
import { createRuleAction } from '@/lib/admin/flag-actions';
import { canManageAccountRules } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: '/flags',
    authorize: (actor) => canManageAccountRules(actor.role),
    execute: (actor, form) => createRuleAction(actor, form),
  });
}
