// ============================================================
// GET /api/whatsapp/broadcast/quota — monthly broadcasts quota
// for the caller's account (viewer+).
//
// Reads the service-role RPC `broadcast_quota_status` (migration 116)
// which resolves the live subscription plan + UTC-month counter. Used
// by the broadcasts page/wizard to show usage and disable CTAs before
// hitting the DB trigger.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    const limit = checkRateLimit(
      `broadcast-quota:${ctx.userId}`,
      RATE_LIMITS.billingRead,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { data, error } = await supabaseAdmin().rpc(
      'broadcast_quota_status',
      { target_account_id: ctx.accountId },
    );
    if (error) {
      console.error(
        '[broadcast/quota] rpc failed:',
        JSON.stringify({ code: error.code ?? null }),
      );
      return NextResponse.json(
        { error: t('broadcast.quotaFailed') },
        { status: 500 },
      );
    }

    const row = (Array.isArray(data) ? data[0] : data) as
      | {
          has_module?: unknown;
          period?: unknown;
          used?: unknown;
          limit_value?: unknown;
        }
      | null
      | undefined;

    return NextResponse.json({
      has_module: row?.has_module === true,
      period: typeof row?.period === 'string' ? row.period : null,
      used: Number(row?.used ?? 0) || 0,
      limit:
        row?.limit_value === null || row?.limit_value === undefined
          ? null
          : Number(row.limit_value),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
