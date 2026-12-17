import { NextResponse } from 'next/server';
import { deleteRuleAction } from '@/lib/admin/flag-actions';
import { safeFlagDetailPath } from '@/lib/admin/paths';
import { formString } from '@/lib/admin/validation';
import { canManageAccountRules } from '@/lib/auth/roles';
import { runAdminFormAction } from '@/lib/http/admin-route';

export async function POST(request: Request): Promise<NextResponse> {
  return runAdminFormAction(request, {
    path: (form) => safeFlagDetailPath(formString(form, 'flag_key')),
    fallbackPath: '/flags',
    authorize: (actor) => canManageAccountRules(actor.role),
    execute: (actor, form) => deleteRuleAction(actor, form),
  });
}
