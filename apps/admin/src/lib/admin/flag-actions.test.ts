import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminIdentity } from '@/lib/auth/guard';
import type { FeatureFlagRow, OverrideRow, RuleRow } from './types';

vi.mock('./db', () => ({
  getFlagByKey: vi.fn(),
  updateFlagRow: vi.fn(),
  flagExists: vi.fn(),
  accountExists: vi.fn(),
  featureExists: vi.fn(),
  planExists: vi.fn(),
  getAuthUserById: vi.fn(),
  insertRuleRow: vi.fn(),
  getRuleById: vi.fn(),
  deleteRuleRow: vi.fn(),
  getOverride: vi.fn(),
  getOverrideById: vi.fn(),
  upsertOverrideRow: vi.fn(),
  deleteOverrideRow: vi.fn(),
}));

vi.mock('./audit', () => ({
  recordAdminAudit: vi.fn(),
}));

import * as db from './db';
import { recordAdminAudit } from './audit';
import {
  createRuleAction,
  deleteOverrideAction,
  deleteRuleAction,
  updateFlagAction,
  upsertOverrideAction,
} from './flag-actions';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const RULE_ID = '33333333-3333-4333-8333-333333333333';
const OVERRIDE_ID = '44444444-4444-4444-8444-444444444444';

const actor = (role: AdminIdentity['role']): AdminIdentity => ({
  userId: USER_ID,
  email: 'actor@example.com',
  role,
});

function makeForm(entries: Record<string, string>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(entries)) form.set(key, value);
  return form;
}

const flagRow: FeatureFlagRow = {
  key: 'scheduling_enabled',
  name: 'Scheduling',
  description: null,
  default_enabled: true,
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  updated_by: null,
};

function ruleRow(overrides: Partial<RuleRow> = {}): RuleRow {
  return {
    id: RULE_ID,
    flag_key: 'scheduling_enabled',
    priority: 0,
    subject_type: 'account',
    subject_id: ACCOUNT_ID,
    enabled: true,
    rollout_percentage: null,
    starts_at: null,
    ends_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function overrideRow(overrides: Partial<OverrideRow> = {}): OverrideRow {
  return {
    id: OVERRIDE_ID,
    account_id: ACCOUNT_ID,
    feature_key: 'scheduling',
    enabled: true,
    limit_value: null,
    reason: 'pilot',
    expires_at: null,
    granted_by: USER_ID,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(recordAdminAudit).mockResolvedValue(true);
});

describe('updateFlagAction', () => {
  const form = makeForm({
    key: 'scheduling_enabled',
    default_enabled: 'false',
    status: 'archived',
  });

  it('forbids support and viewer without touching the DB', async () => {
    for (const role of ['support', 'viewer'] as const) {
      const outcome = await updateFlagAction(actor(role), form);
      expect(outcome).toEqual({ ok: false, error: 'forbidden' });
    }
    expect(db.getFlagByKey).not.toHaveBeenCalled();
    expect(db.updateFlagRow).not.toHaveBeenCalled();
  });

  it('lets superadmin update default/status and audits before/after', async () => {
    vi.mocked(db.getFlagByKey).mockResolvedValue({ ok: true, data: flagRow });
    const updated = {
      ...flagRow,
      default_enabled: false,
      status: 'archived',
      updated_by: USER_ID,
    };
    vi.mocked(db.updateFlagRow).mockResolvedValue({ ok: true, data: updated });

    const outcome = await updateFlagAction(actor('superadmin'), form);

    expect(outcome).toEqual({ ok: true, notice: 'flag_updated' });
    expect(db.updateFlagRow).toHaveBeenCalledWith('scheduling_enabled', {
      default_enabled: false,
      status: 'archived',
      updated_by: USER_ID,
    });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      action: 'flag.update',
      entity: 'feature_flag',
      entityKey: 'scheduling_enabled',
      before: flagRow,
      after: updated,
    });
  });

  it('validates and reports missing flags / audit failures', async () => {
    expect(
      await updateFlagAction(
        actor('superadmin'),
        makeForm({
          key: 'scheduling_enabled',
          default_enabled: 'x',
          status: 'active',
        })
      )
    ).toEqual({ ok: false, error: 'invalid_default_enabled' });

    vi.mocked(db.getFlagByKey).mockResolvedValue({ ok: true, data: null });
    expect(await updateFlagAction(actor('superadmin'), form)).toEqual({
      ok: false,
      error: 'flag_not_found',
    });

    vi.mocked(db.getFlagByKey).mockResolvedValue({ ok: true, data: flagRow });
    vi.mocked(db.updateFlagRow).mockResolvedValue({ ok: true, data: flagRow });
    vi.mocked(recordAdminAudit).mockResolvedValue(false);
    expect(await updateFlagAction(actor('superadmin'), form)).toEqual({
      ok: false,
      error: 'audit_failed',
    });
  });

  it('returns safe errors on DB update failure', async () => {
    vi.mocked(db.getFlagByKey).mockResolvedValue({ ok: true, data: flagRow });
    vi.mocked(db.updateFlagRow).mockResolvedValue({ ok: false, code: '08006' });
    expect(await updateFlagAction(actor('superadmin'), form)).toEqual({
      ok: false,
      error: 'update_failed',
    });
  });
});

describe('createRuleAction', () => {
  function ruleForm(overrides: Record<string, string> = {}): FormData {
    return makeForm({
      flag_key: 'scheduling_enabled',
      subject_type: 'account',
      subject_id: ACCOUNT_ID,
      enabled: 'true',
      priority: '0',
      rollout_percentage: '',
      starts_at: '',
      ends_at: '',
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.mocked(db.flagExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.planExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.getAuthUserById).mockResolvedValue({
      ok: true,
      data: { id: USER_ID, email: 'user@example.com' },
    });
    vi.mocked(db.insertRuleRow).mockResolvedValue({
      ok: true,
      data: ruleRow(),
    });
  });

  it('lets support create an account rule and audits it', async () => {
    const outcome = await createRuleAction(actor('support'), ruleForm());
    expect(outcome).toEqual({ ok: true, notice: 'rule_created' });
    expect(db.insertRuleRow).toHaveBeenCalledWith({
      flag_key: 'scheduling_enabled',
      subject_type: 'account',
      subject_id: ACCOUNT_ID,
      enabled: true,
      priority: 0,
      rollout_percentage: null,
      starts_at: null,
      ends_at: null,
    });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      action: 'rule.create',
      entity: 'feature_flag_rule',
      entityKey: RULE_ID,
      before: null,
      after: ruleRow(),
    });
  });

  it('forbids support from creating non-account rules', async () => {
    for (const subjectType of ['global', 'user', 'plan', 'rollout']) {
      const extra: Record<string, string> = { subject_type: subjectType };
      if (subjectType === 'user') extra.subject_id = USER_ID;
      if (subjectType === 'plan') extra.subject_id = 'pro';
      if (subjectType === 'rollout') {
        extra.subject_id = '';
        extra.rollout_percentage = '10';
      }
      if (subjectType === 'global') extra.subject_id = '';
      const outcome = await createRuleAction(actor('support'), ruleForm(extra));
      expect(outcome).toEqual({ ok: false, error: 'forbidden' });
    }
    expect(db.insertRuleRow).not.toHaveBeenCalled();
  });

  it('lets superadmin create rollout rules with 0..100', async () => {
    vi.mocked(db.insertRuleRow).mockResolvedValue({
      ok: true,
      data: ruleRow({
        subject_type: 'rollout',
        subject_id: null,
        rollout_percentage: 25,
      }),
    });
    const outcome = await createRuleAction(
      actor('superadmin'),
      ruleForm({
        subject_type: 'rollout',
        subject_id: '',
        rollout_percentage: '25',
      })
    );
    expect(outcome).toEqual({ ok: true, notice: 'rule_created' });
    const saved = vi.mocked(db.insertRuleRow).mock.calls[0][0];
    expect(saved.subject_id).toBeNull();
    expect(saved.rollout_percentage).toBe(25);
  });

  it('rejects viewer and invalid/unsupported inputs before insert', async () => {
    expect(await createRuleAction(actor('viewer'), ruleForm())).toEqual({
      ok: false,
      error: 'forbidden',
    });
    expect(
      await createRuleAction(
        actor('superadmin'),
        ruleForm({ rollout_percentage: '30' })
      )
    ).toEqual({ ok: false, error: 'rollout_percentage_not_allowed' });
    expect(
      await createRuleAction(
        actor('superadmin'),
        ruleForm({ subject_type: 'global' })
      )
    ).toEqual({ ok: false, error: 'subject_id_not_allowed' });
    expect(db.insertRuleRow).not.toHaveBeenCalled();
  });

  it('checks that the flag and subject exist', async () => {
    vi.mocked(db.flagExists).mockResolvedValue({ ok: true, data: false });
    expect(await createRuleAction(actor('superadmin'), ruleForm())).toEqual({
      ok: false,
      error: 'flag_not_found',
    });

    vi.mocked(db.flagExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: false });
    expect(await createRuleAction(actor('superadmin'), ruleForm())).toEqual({
      ok: false,
      error: 'subject_not_found',
    });

    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.planExists).mockResolvedValue({ ok: true, data: false });
    expect(
      await createRuleAction(
        actor('superadmin'),
        ruleForm({ subject_type: 'plan', subject_id: 'missing-plan' })
      )
    ).toEqual({ ok: false, error: 'subject_not_found' });

    vi.mocked(db.getAuthUserById).mockResolvedValue({ ok: true, data: null });
    expect(
      await createRuleAction(
        actor('superadmin'),
        ruleForm({ subject_type: 'user', subject_id: USER_ID })
      )
    ).toEqual({ ok: false, error: 'subject_not_found' });
  });

  it('returns create_failed / audit_failed on persistence errors', async () => {
    vi.mocked(db.insertRuleRow).mockResolvedValue({ ok: false, code: '23514' });
    expect(await createRuleAction(actor('superadmin'), ruleForm())).toEqual({
      ok: false,
      error: 'create_failed',
    });

    vi.mocked(db.insertRuleRow).mockResolvedValue({
      ok: true,
      data: ruleRow(),
    });
    vi.mocked(recordAdminAudit).mockResolvedValue(false);
    expect(await createRuleAction(actor('superadmin'), ruleForm())).toEqual({
      ok: false,
      error: 'audit_failed',
    });
  });
});

describe('deleteRuleAction', () => {
  it('lets support delete account rules but not global rules', async () => {
    vi.mocked(db.getRuleById).mockResolvedValue({ ok: true, data: ruleRow() });
    vi.mocked(db.deleteRuleRow).mockResolvedValue({
      ok: true,
      data: ruleRow(),
    });
    expect(
      await deleteRuleAction(actor('support'), makeForm({ rule_id: RULE_ID }))
    ).toEqual({ ok: true, notice: 'rule_deleted' });
    expect(recordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'rule.delete', entityKey: RULE_ID })
    );

    vi.mocked(db.getRuleById).mockResolvedValue({
      ok: true,
      data: ruleRow({ subject_type: 'global', subject_id: null }),
    });
    expect(
      await deleteRuleAction(actor('support'), makeForm({ rule_id: RULE_ID }))
    ).toEqual({ ok: false, error: 'forbidden' });
  });

  it('forbids viewer and validates ids/missing rules', async () => {
    expect(
      await deleteRuleAction(actor('viewer'), makeForm({ rule_id: RULE_ID }))
    ).toEqual({ ok: false, error: 'forbidden' });
    expect(
      await deleteRuleAction(actor('superadmin'), makeForm({ rule_id: 'bad' }))
    ).toEqual({ ok: false, error: 'invalid_id' });

    vi.mocked(db.getRuleById).mockResolvedValue({ ok: true, data: null });
    expect(
      await deleteRuleAction(
        actor('superadmin'),
        makeForm({ rule_id: RULE_ID })
      )
    ).toEqual({ ok: false, error: 'rule_not_found' });
  });

  it('lets superadmin delete global rules', async () => {
    const globalRule = ruleRow({ subject_type: 'global', subject_id: null });
    vi.mocked(db.getRuleById).mockResolvedValue({ ok: true, data: globalRule });
    vi.mocked(db.deleteRuleRow).mockResolvedValue({
      ok: true,
      data: globalRule,
    });
    expect(
      await deleteRuleAction(
        actor('superadmin'),
        makeForm({ rule_id: RULE_ID })
      )
    ).toEqual({ ok: true, notice: 'rule_deleted' });
  });
});

describe('account override actions', () => {
  function overrideForm(overrides: Record<string, string> = {}): FormData {
    return makeForm({
      account_id: ACCOUNT_ID,
      feature_key: 'scheduling',
      enabled: 'true',
      limit_value: '',
      reason: 'pilot',
      expires_at: '',
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.featureExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.getOverride).mockResolvedValue({ ok: true, data: null });
    vi.mocked(db.upsertOverrideRow).mockResolvedValue({
      ok: true,
      data: overrideRow(),
    });
    vi.mocked(db.getOverrideById).mockResolvedValue({
      ok: true,
      data: overrideRow(),
    });
    vi.mocked(db.deleteOverrideRow).mockResolvedValue({
      ok: true,
      data: overrideRow(),
    });
  });

  it('lets support upsert overrides with audit', async () => {
    const outcome = await upsertOverrideAction(
      actor('support'),
      overrideForm()
    );
    expect(outcome).toEqual({ ok: true, notice: 'override_saved' });
    expect(db.upsertOverrideRow).toHaveBeenCalledWith({
      account_id: ACCOUNT_ID,
      feature_key: 'scheduling',
      enabled: true,
      limit_value: null,
      reason: 'pilot',
      expires_at: null,
      granted_by: USER_ID,
    });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      action: 'account_override.upsert',
      entity: 'account_feature_override',
      entityKey: `${ACCOUNT_ID}:scheduling`,
      before: null,
      after: overrideRow(),
    });
  });

  it('captures existing override as before snapshot', async () => {
    const existing = overrideRow({ enabled: false, reason: 'old' });
    vi.mocked(db.getOverride).mockResolvedValue({ ok: true, data: existing });
    await upsertOverrideAction(actor('superadmin'), overrideForm());
    expect(recordAdminAudit).toHaveBeenCalledWith(
      expect.objectContaining({ before: existing })
    );
  });

  it('forbids viewer and validates existence', async () => {
    expect(await upsertOverrideAction(actor('viewer'), overrideForm())).toEqual(
      {
        ok: false,
        error: 'forbidden',
      }
    );
    expect(
      await upsertOverrideAction(
        actor('support'),
        overrideForm({ account_id: 'bad' })
      )
    ).toEqual({ ok: false, error: 'invalid_account_id' });

    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: false });
    expect(
      await upsertOverrideAction(actor('support'), overrideForm())
    ).toEqual({
      ok: false,
      error: 'account_not_found',
    });
    vi.mocked(db.accountExists).mockResolvedValue({ ok: true, data: true });
    vi.mocked(db.featureExists).mockResolvedValue({ ok: true, data: false });
    expect(
      await upsertOverrideAction(actor('support'), overrideForm())
    ).toEqual({
      ok: false,
      error: 'feature_not_found',
    });
  });

  it('lets support delete overrides and audits before snapshot', async () => {
    const outcome = await deleteOverrideAction(
      actor('support'),
      makeForm({ override_id: OVERRIDE_ID })
    );
    expect(outcome).toEqual({ ok: true, notice: 'override_deleted' });
    expect(recordAdminAudit).toHaveBeenCalledWith({
      actorUserId: USER_ID,
      action: 'account_override.delete',
      entity: 'account_feature_override',
      entityKey: `${ACCOUNT_ID}:scheduling`,
      before: overrideRow(),
      after: null,
    });
  });

  it('forbids viewer delete and handles missing overrides', async () => {
    expect(
      await deleteOverrideAction(
        actor('viewer'),
        makeForm({ override_id: OVERRIDE_ID })
      )
    ).toEqual({ ok: false, error: 'forbidden' });
    vi.mocked(db.getOverrideById).mockResolvedValue({ ok: true, data: null });
    expect(
      await deleteOverrideAction(
        actor('superadmin'),
        makeForm({ override_id: OVERRIDE_ID })
      )
    ).toEqual({ ok: false, error: 'override_not_found' });
  });
});
