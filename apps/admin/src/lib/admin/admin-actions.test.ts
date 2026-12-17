import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminIdentity } from '@/lib/auth/guard';
import type { PlatformAdminRecord } from './types';

vi.mock('./db', () => ({
  findAuthUserByEmail: vi.fn(),
  getPlatformAdminRow: vi.fn(),
  insertPlatformAdmin: vi.fn(),
  listPlatformAdmins: vi.fn(),
  updatePlatformAdminRow: vi.fn(),
  deletePlatformAdminRow: vi.fn(),
}));

vi.mock('./audit', () => ({
  recordAdminAudit: vi.fn(),
}));

import * as db from './db';
import { recordAdminAudit } from './audit';
import {
  addPlatformAdminAction,
  removePlatformAdminAction,
  updatePlatformAdminAction,
} from './admin-actions';

const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TARGET_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_SUPER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const actor = (role: AdminIdentity['role']): AdminIdentity => ({
  userId: ACTOR_ID,
  email: 'actor@example.com',
  role,
});

function makeForm(entries: Record<string, string>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(entries)) form.set(key, value);
  return form;
}

function adminRow(
  userId: string,
  role: PlatformAdminRecord['role'],
  overrides: Partial<PlatformAdminRecord> = {}
): PlatformAdminRecord {
  return {
    user_id: userId,
    role,
    notes: null,
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(recordAdminAudit).mockResolvedValue(true);
});

describe('addPlatformAdminAction', () => {
  it('forbids non-superadmins', async () => {
    for (const role of ['support', 'viewer'] as const) {
      expect(
        await addPlatformAdminAction(
          actor(role),
          makeForm({ email: 'new@example.com', role: 'viewer' })
        )
      ).toEqual({ ok: false, error: 'forbidden' });
    }
  });

  it('validates and requires an exact auth user email', async () => {
    expect(
      await addPlatformAdminAction(
        actor('superadmin'),
        makeForm({ email: 'not-an-email', role: 'viewer' })
      )
    ).toEqual({ ok: false, error: 'invalid_email' });

    vi.mocked(db.findAuthUserByEmail).mockResolvedValue({
      ok: true,
      data: null,
    });
    expect(
      await addPlatformAdminAction(
        actor('superadmin'),
        makeForm({ email: 'missing@example.com', role: 'viewer' })
      )
    ).toEqual({ ok: false, error: 'user_not_found' });
  });

  it('rejects existing platform admins', async () => {
    vi.mocked(db.findAuthUserByEmail).mockResolvedValue({
      ok: true,
      data: { id: TARGET_ID, email: 'target@example.com' },
    });
    vi.mocked(db.getPlatformAdminRow).mockResolvedValue({
      ok: true,
      data: adminRow(TARGET_ID, 'viewer'),
    });
    expect(
      await addPlatformAdminAction(
        actor('superadmin'),
        makeForm({ email: 'target@example.com', role: 'support' })
      )
    ).toEqual({ ok: false, error: 'already_admin' });
  });

  it('adds the admin, records created_by and audits', async () => {
    vi.mocked(db.findAuthUserByEmail).mockResolvedValue({
      ok: true,
      data: { id: TARGET_ID, email: 'target@example.com' },
    });
    vi.mocked(db.getPlatformAdminRow).mockResolvedValue({
      ok: true,
      data: null,
    });
    const inserted = adminRow(TARGET_ID, 'support', {
      notes: 'ops',
      created_by: ACTOR_ID,
    });
    vi.mocked(db.insertPlatformAdmin).mockResolvedValue({
      ok: true,
      data: inserted,
    });

    const outcome = await addPlatformAdminAction(
      actor('superadmin'),
      makeForm({ email: 'target@example.com', role: 'support', notes: 'ops' })
    );

    expect(outcome).toEqual({ ok: true, notice: 'admin_added' });
    expect(db.insertPlatformAdmin).toHaveBeenCalledWith({
      user_id: TARGET_ID,
      role: 'support',
      notes: 'ops',
      created_by: ACTOR_ID,
    });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: ACTOR_ID,
      action: 'platform_admin.add',
      entity: 'platform_admin',
      entityKey: TARGET_ID,
      before: null,
      after: { ...inserted, email: 'target@example.com' },
    });
  });
});

describe('updatePlatformAdminAction', () => {
  it('forbids non-superadmins', async () => {
    expect(
      await updatePlatformAdminAction(
        actor('support'),
        makeForm({ user_id: TARGET_ID, role: 'viewer' })
      )
    ).toEqual({ ok: false, error: 'forbidden' });
  });

  it('blocks demoting the last superadmin', async () => {
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [adminRow(ACTOR_ID, 'superadmin'), adminRow(TARGET_ID, 'support')],
    });
    expect(
      await updatePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: ACTOR_ID, role: 'viewer' })
      )
    ).toEqual({ ok: false, error: 'last_superadmin' });
    expect(db.updatePlatformAdminRow).not.toHaveBeenCalled();
  });

  it('allows demoting one of two superadmins and audits', async () => {
    const target = adminRow(TARGET_ID, 'superadmin');
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [adminRow(ACTOR_ID, 'superadmin'), target],
    });
    const updated = adminRow(TARGET_ID, 'support', { notes: 'moved' });
    vi.mocked(db.updatePlatformAdminRow).mockResolvedValue({
      ok: true,
      data: updated,
    });

    const outcome = await updatePlatformAdminAction(
      actor('superadmin'),
      makeForm({ user_id: TARGET_ID, role: 'support', notes: 'moved' })
    );

    expect(outcome).toEqual({ ok: true, notice: 'admin_updated' });
    expect(db.updatePlatformAdminRow).toHaveBeenCalledWith(TARGET_ID, {
      role: 'support',
      notes: 'moved',
    });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: ACTOR_ID,
      action: 'platform_admin.update',
      entity: 'platform_admin',
      entityKey: TARGET_ID,
      before: target,
      after: updated,
    });
  });

  it('allows keeping the last superadmin as superadmin and handles missing targets', async () => {
    const target = adminRow(ACTOR_ID, 'superadmin');
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [target],
    });
    vi.mocked(db.updatePlatformAdminRow).mockResolvedValue({
      ok: true,
      data: target,
    });
    expect(
      await updatePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: ACTOR_ID, role: 'superadmin', notes: 'keep' })
      )
    ).toEqual({ ok: true, notice: 'admin_updated' });

    vi.mocked(db.listPlatformAdmins).mockResolvedValue({ ok: true, data: [] });
    expect(
      await updatePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: TARGET_ID, role: 'viewer' })
      )
    ).toEqual({ ok: false, error: 'admin_not_found' });
  });
});

describe('removePlatformAdminAction', () => {
  it('blocks removing the last superadmin', async () => {
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [
        adminRow(ACTOR_ID, 'superadmin'),
        adminRow(OTHER_SUPER_ID, 'support'),
      ],
    });
    expect(
      await removePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: ACTOR_ID })
      )
    ).toEqual({ ok: false, error: 'last_superadmin' });
    expect(db.deletePlatformAdminRow).not.toHaveBeenCalled();
  });

  it('allows removing a support admin when another superadmin exists', async () => {
    const target = adminRow(TARGET_ID, 'support');
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [adminRow(ACTOR_ID, 'superadmin'), target],
    });
    vi.mocked(db.deletePlatformAdminRow).mockResolvedValue({
      ok: true,
      data: target,
    });
    const outcome = await removePlatformAdminAction(
      actor('superadmin'),
      makeForm({ user_id: TARGET_ID })
    );
    expect(outcome).toEqual({ ok: true, notice: 'admin_removed' });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: ACTOR_ID,
      action: 'platform_admin.remove',
      entity: 'platform_admin',
      entityKey: TARGET_ID,
      before: target,
      after: null,
    });
  });

  it('allows removing one of two superadmins', async () => {
    const target = adminRow(TARGET_ID, 'superadmin');
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [adminRow(ACTOR_ID, 'superadmin'), target],
    });
    vi.mocked(db.deletePlatformAdminRow).mockResolvedValue({
      ok: true,
      data: target,
    });
    expect(
      await removePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: TARGET_ID })
      )
    ).toEqual({ ok: true, notice: 'admin_removed' });
  });

  it('reports audit failures after mutation', async () => {
    const target = adminRow(TARGET_ID, 'viewer');
    vi.mocked(db.listPlatformAdmins).mockResolvedValue({
      ok: true,
      data: [adminRow(ACTOR_ID, 'superadmin'), target],
    });
    vi.mocked(db.deletePlatformAdminRow).mockResolvedValue({
      ok: true,
      data: target,
    });
    vi.mocked(recordAdminAudit).mockResolvedValue(false);
    expect(
      await removePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: TARGET_ID })
      )
    ).toEqual({ ok: false, error: 'audit_failed' });
  });

  it('forbids non-superadmins and validates ids', async () => {
    expect(
      await removePlatformAdminAction(
        actor('viewer'),
        makeForm({ user_id: TARGET_ID })
      )
    ).toEqual({ ok: false, error: 'forbidden' });
    expect(
      await removePlatformAdminAction(
        actor('superadmin'),
        makeForm({ user_id: 'bad' })
      )
    ).toEqual({ ok: false, error: 'invalid_id' });
  });
});
