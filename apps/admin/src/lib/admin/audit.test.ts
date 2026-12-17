import { beforeEach, describe, expect, it, vi } from 'vitest';

const { insertMock } = vi.hoisted(() => ({ insertMock: vi.fn() }));

vi.mock('@/lib/supabase/admin', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => ({
      insert: (row: unknown) => {
        insertMock(table, row);
        return insertPromise;
      },
    }),
  }),
}));

let insertPromise: Promise<{ error: { code?: string } | null }> =
  Promise.resolve({
    error: null,
  });

import { buildAdminAuditRow, recordAdminAudit } from './audit';

beforeEach(() => {
  insertMock.mockClear();
  insertPromise = Promise.resolve({ error: null });
});

describe('admin audit write helper', () => {
  it('builds a row with null-safe snapshots', () => {
    expect(
      buildAdminAuditRow({
        actorUserId: 'actor-1',
        action: 'flag.update',
        entity: 'feature_flag',
        entityKey: 'scheduling_enabled',
        before: { default_enabled: true },
        after: { default_enabled: false },
      })
    ).toEqual({
      actor_user_id: 'actor-1',
      action: 'flag.update',
      entity: 'feature_flag',
      entity_key: 'scheduling_enabled',
      before: { default_enabled: true },
      after: { default_enabled: false },
    });
  });

  it('inserts into admin_audit_log with the actor, action, entity and snapshots', async () => {
    const ok = await recordAdminAudit({
      actorUserId: 'actor-1',
      action: 'rule.create',
      entity: 'feature_flag_rule',
      entityKey: 'rule-1',
      before: null,
      after: { id: 'rule-1', subject_type: 'account' },
    });
    expect(ok).toBe(true);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledWith('admin_audit_log', {
      actor_user_id: 'actor-1',
      action: 'rule.create',
      entity: 'feature_flag_rule',
      entity_key: 'rule-1',
      before: null,
      after: { id: 'rule-1', subject_type: 'account' },
    });
  });

  it('returns false and logs only the error code when insert fails', async () => {
    insertPromise = Promise.resolve({ error: { code: '42501' } });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await recordAdminAudit({
      actorUserId: 'actor-1',
      action: 'flag.update',
      entity: 'feature_flag',
      entityKey: null,
      before: null,
      after: null,
    });
    expect(ok).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      '[admin-audit] write failed',
      JSON.stringify({ action: 'flag.update', code: '42501' })
    );
    errorSpy.mockRestore();
  });

  it('returns false when the admin client throws', async () => {
    insertPromise = Promise.reject(new Error('boom'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await recordAdminAudit({
      actorUserId: null,
      action: 'flag.update',
      entity: 'feature_flag',
      entityKey: 'x',
      before: null,
      after: null,
    });
    expect(ok).toBe(false);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
