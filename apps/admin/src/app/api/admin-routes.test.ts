import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/guard', () => ({
  getAdminAuth: vi.fn(),
}));

vi.mock('@/lib/admin/flag-actions', () => ({
  updateFlagAction: vi.fn(),
  createRuleAction: vi.fn(),
  deleteRuleAction: vi.fn(),
  upsertOverrideAction: vi.fn(),
  deleteOverrideAction: vi.fn(),
}));

import { getAdminAuth } from '@/lib/auth/guard';
import {
  createRuleAction,
  deleteOverrideAction,
  deleteRuleAction,
  updateFlagAction,
  upsertOverrideAction,
} from '@/lib/admin/flag-actions';
import { POST as createRuleRoute } from './flags/rules/create/route';
import { POST as deleteRuleRoute } from './flags/rules/delete/route';
import { POST as updateFlagRoute } from './flags/update/route';
import { POST as deleteOverrideRoute } from './overrides/delete/route';
import { POST as upsertOverrideRoute } from './overrides/upsert/route';

const ACTOR = {
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  email: 'admin@example.com',
  role: 'superadmin' as const,
};

function makeRequest(path: string, body: string): Request {
  return new Request(`https://admin.test${path}`, {
    method: 'POST',
    headers: {
      origin: 'https://admin.test',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAdminAuth).mockResolvedValue({ status: 'ok', admin: ACTOR });
  vi.mocked(updateFlagAction).mockResolvedValue({
    ok: true,
    notice: 'flag_updated',
  });
  vi.mocked(createRuleAction).mockResolvedValue({
    ok: true,
    notice: 'rule_created',
  });
  vi.mocked(deleteRuleAction).mockResolvedValue({
    ok: true,
    notice: 'rule_deleted',
  });
  vi.mocked(upsertOverrideAction).mockResolvedValue({
    ok: true,
    notice: 'override_saved',
  });
  vi.mocked(deleteOverrideAction).mockResolvedValue({
    ok: true,
    notice: 'override_deleted',
  });
});

describe('admin form route redirects', () => {
  it('redirects flag updates back to the submitted flag detail page', async () => {
    const res = await updateFlagRoute(
      makeRequest(
        '/api/flags/update',
        'key=scheduling_enabled&default_enabled=false&status=archived'
      )
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?notice=flag_updated'
    );
    expect(updateFlagAction).toHaveBeenCalledWith(ACTOR, expect.any(FormData));
  });

  it('falls back to /flags when the submitted flag key is unsafe', async () => {
    for (const key of ['..%2Fadmins', 'https%3A%2F%2Fevil.example', '']) {
      const res = await updateFlagRoute(
        makeRequest(
          '/api/flags/update',
          `key=${key}&default_enabled=false&status=archived`
        )
      );
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(
        'https://admin.test/flags?notice=flag_updated'
      );
    }
  });

  it('keeps the detail target on failed flag updates', async () => {
    vi.mocked(updateFlagAction).mockResolvedValue({
      ok: false,
      error: 'audit_failed',
    });
    const res = await updateFlagRoute(
      makeRequest(
        '/api/flags/update',
        'key=scheduling_enabled&default_enabled=false&status=archived'
      )
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?error=audit_failed'
    );
  });

  it('redirects rule create/delete back to the flag detail page', async () => {
    const created = await createRuleRoute(
      makeRequest(
        '/api/flags/rules/create',
        'flag_key=scheduling_enabled&subject_type=account'
      )
    );
    expect(created.status).toBe(303);
    expect(created.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?notice=rule_created'
    );

    const deleted = await deleteRuleRoute(
      makeRequest(
        '/api/flags/rules/delete',
        'rule_id=33333333-3333-4333-8333-333333333333&flag_key=scheduling_enabled'
      )
    );
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get('location')).toBe(
      'https://admin.test/flags/scheduling_enabled?notice=rule_deleted'
    );
  });

  it('falls back to /flags for rule redirects without a safe flag_key', async () => {
    const missingKey = await deleteRuleRoute(
      makeRequest(
        '/api/flags/rules/delete',
        'rule_id=33333333-3333-4333-8333-333333333333'
      )
    );
    expect(missingKey.headers.get('location')).toBe(
      'https://admin.test/flags?notice=rule_deleted'
    );

    const unsafe = await createRuleRoute(
      makeRequest(
        '/api/flags/rules/create',
        'flag_key=%2F%2Fevil.example&subject_type=account'
      )
    );
    expect(unsafe.headers.get('location')).toBe(
      'https://admin.test/flags?notice=rule_created'
    );
  });

  it('redirects override mutations to /overrides', async () => {
    const upserted = await upsertOverrideRoute(
      makeRequest(
        '/api/overrides/upsert',
        'account_id=11111111-1111-4111-8111-111111111111&feature_key=scheduling&enabled=true'
      )
    );
    expect(upserted.status).toBe(303);
    expect(upserted.headers.get('location')).toBe(
      'https://admin.test/overrides?notice=override_saved'
    );

    const deleted = await deleteOverrideRoute(
      makeRequest(
        '/api/overrides/delete',
        'override_id=44444444-4444-4444-8444-444444444444'
      )
    );
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get('location')).toBe(
      'https://admin.test/overrides?notice=override_deleted'
    );
  });
});
