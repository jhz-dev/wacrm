import { describe, expect, it } from 'vitest';
import {
  formString,
  isUuid,
  validateAdminAddInput,
  validateAdminRemoveInput,
  validateAdminUpdateInput,
  validateFlagUpdateInput,
  validateIdInput,
  validateOverrideInput,
  validateRuleInput,
} from './validation';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

describe('form helpers', () => {
  it('reads trimmed strings from FormData', () => {
    const form = new FormData();
    form.set('key', '  scheduling_enabled  ');
    form.set('empty', '   ');
    expect(formString(form, 'key')).toBe('scheduling_enabled');
    expect(formString(form, 'empty')).toBe('');
    expect(formString(form, 'missing')).toBe('');
  });

  it('validates UUIDs', () => {
    expect(isUuid(ACCOUNT_ID)).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
  });
});

describe('validateFlagUpdateInput', () => {
  it('accepts valid default/status pairs', () => {
    expect(
      validateFlagUpdateInput({ defaultEnabled: 'true', status: 'active' })
    ).toEqual({ ok: true, value: { defaultEnabled: true, status: 'active' } });
    expect(
      validateFlagUpdateInput({ defaultEnabled: 'false', status: 'archived' })
    ).toEqual({
      ok: true,
      value: { defaultEnabled: false, status: 'archived' },
    });
  });

  it('rejects invalid booleans and statuses', () => {
    expect(
      validateFlagUpdateInput({ defaultEnabled: 'maybe', status: 'active' })
    ).toEqual({
      ok: false,
      error: 'invalid_default_enabled',
    });
    expect(
      validateFlagUpdateInput({ defaultEnabled: 'true', status: 'deleted' })
    ).toEqual({
      ok: false,
      error: 'invalid_status',
    });
  });
});

describe('validateRuleInput', () => {
  it('validates a global rule without subject or rollout', () => {
    const result = validateRuleInput({
      flagKey: 'scheduling_enabled',
      subjectType: 'global',
      subjectId: '',
      enabled: 'true',
      priority: '',
      rolloutPercentage: '',
      startsAt: '',
      endsAt: '',
    });
    expect(result).toEqual({
      ok: true,
      value: {
        flagKey: 'scheduling_enabled',
        subjectType: 'global',
        subjectId: null,
        enabled: true,
        priority: 0,
        rolloutPercentage: null,
        startsAt: null,
        endsAt: null,
      },
    });
  });

  it('rejects subject ids on global/rollout and rollout on other types', () => {
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'global',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
      })
    ).toEqual({ ok: false, error: 'subject_id_not_allowed' });

    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
        rolloutPercentage: '10',
      })
    ).toEqual({ ok: false, error: 'rollout_percentage_not_allowed' });

    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'global',
        enabled: 'true',
        rolloutPercentage: '10',
      })
    ).toEqual({ ok: false, error: 'rollout_percentage_not_allowed' });
  });

  it('validates rollout percentage 0..100 and requires it', () => {
    const valid = validateRuleInput({
      flagKey: 'f',
      subjectType: 'rollout',
      subjectId: '',
      enabled: 'true',
      priority: '5',
      rolloutPercentage: '25',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.rolloutPercentage).toBe(25);
      expect(valid.value.priority).toBe(5);
      expect(valid.value.subjectId).toBeNull();
    }

    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'rollout',
        enabled: 'true',
        rolloutPercentage: '',
      })
    ).toEqual({ ok: false, error: 'invalid_rollout_percentage' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'rollout',
        enabled: 'true',
        rolloutPercentage: '101',
      })
    ).toEqual({ ok: false, error: 'invalid_rollout_percentage' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'rollout',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
        rolloutPercentage: '10',
      })
    ).toEqual({ ok: false, error: 'subject_id_not_allowed' });
  });

  it('requires UUIDs for user/account and non-empty plan ids', () => {
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: ACCOUNT_ID,
        enabled: 'false',
      }).ok
    ).toBe(true);
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'user',
        subjectId: USER_ID,
        enabled: 'true',
      }).ok
    ).toBe(true);
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'plan',
        subjectId: 'business',
        enabled: 'true',
      }).ok
    ).toBe(true);
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: 'nope',
        enabled: 'true',
      })
    ).toEqual({ ok: false, error: 'invalid_subject_id' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: '',
        enabled: 'true',
      })
    ).toEqual({ ok: false, error: 'subject_id_required' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'plan',
        subjectId: '',
        enabled: 'true',
      })
    ).toEqual({ ok: false, error: 'subject_id_required' });
  });

  it('normalizes optional timestamps and enforces start < end', () => {
    const valid = validateRuleInput({
      flagKey: 'f',
      subjectType: 'account',
      subjectId: ACCOUNT_ID,
      enabled: 'true',
      startsAt: '2027-01-01T00:00:00Z',
      endsAt: '2027-01-02T00:00:00Z',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.startsAt).toBe('2027-01-01T00:00:00.000Z');
      expect(valid.value.endsAt).toBe('2027-01-02T00:00:00.000Z');
    }
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
        startsAt: '2027-01-02T00:00:00Z',
        endsAt: '2027-01-01T00:00:00Z',
      })
    ).toEqual({ ok: false, error: 'invalid_window' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
        startsAt: 'tomorrow',
      })
    ).toEqual({ ok: false, error: 'invalid_starts_at' });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'account',
        subjectId: ACCOUNT_ID,
        enabled: 'true',
        endsAt: 'never',
      })
    ).toEqual({ ok: false, error: 'invalid_ends_at' });
  });

  it('rejects malformed basic fields', () => {
    expect(
      validateRuleInput({ flagKey: '', subjectType: 'global', enabled: 'true' })
    ).toEqual({
      ok: false,
      error: 'invalid_flag',
    });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'tenant',
        enabled: 'true',
      })
    ).toEqual({
      ok: false,
      error: 'invalid_subject_type',
    });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'global',
        enabled: 'maybe',
      })
    ).toEqual({
      ok: false,
      error: 'invalid_enabled',
    });
    expect(
      validateRuleInput({
        flagKey: 'f',
        subjectType: 'global',
        enabled: 'true',
        priority: '1.5',
      })
    ).toEqual({ ok: false, error: 'invalid_priority' });
  });
});

describe('validateOverrideInput', () => {
  it('accepts a complete override and normalizes optionals', () => {
    const result = validateOverrideInput({
      accountId: ACCOUNT_ID,
      featureKey: 'scheduling',
      enabled: 'true',
      limitValue: '25',
      reason: '  pilot  ',
      expiresAt: '2027-02-01T00:00:00Z',
    });
    expect(result).toEqual({
      ok: true,
      value: {
        accountId: ACCOUNT_ID,
        featureKey: 'scheduling',
        enabled: true,
        limitValue: 25,
        reason: 'pilot',
        expiresAt: '2027-02-01T00:00:00.000Z',
      },
    });
  });

  it('allows blank optionals', () => {
    const result = validateOverrideInput({
      accountId: ACCOUNT_ID,
      featureKey: 'dian',
      enabled: 'false',
      limitValue: '',
      reason: '',
      expiresAt: '',
    });
    expect(result).toEqual({
      ok: true,
      value: {
        accountId: ACCOUNT_ID,
        featureKey: 'dian',
        enabled: false,
        limitValue: null,
        reason: null,
        expiresAt: null,
      },
    });
  });

  it('rejects invalid fields', () => {
    const base = {
      accountId: ACCOUNT_ID,
      featureKey: 'scheduling',
      enabled: 'true',
      limitValue: '',
      reason: '',
      expiresAt: '',
    };
    expect(validateOverrideInput({ ...base, accountId: 'x' })).toEqual({
      ok: false,
      error: 'invalid_account_id',
    });
    expect(validateOverrideInput({ ...base, featureKey: '' })).toEqual({
      ok: false,
      error: 'invalid_feature_key',
    });
    expect(validateOverrideInput({ ...base, enabled: 'nah' })).toEqual({
      ok: false,
      error: 'invalid_enabled',
    });
    expect(validateOverrideInput({ ...base, limitValue: '-1' })).toEqual({
      ok: false,
      error: 'invalid_limit_value',
    });
    expect(validateOverrideInput({ ...base, limitValue: '2.5' })).toEqual({
      ok: false,
      error: 'invalid_limit_value',
    });
    expect(validateOverrideInput({ ...base, reason: 'x'.repeat(501) })).toEqual(
      {
        ok: false,
        error: 'invalid_reason',
      }
    );
    expect(validateOverrideInput({ ...base, expiresAt: 'soon' })).toEqual({
      ok: false,
      error: 'invalid_expires_at',
    });
  });
});

describe('platform admin validation', () => {
  it('validates add input (email, role, notes)', () => {
    expect(
      validateAdminAddInput({
        email: '  Admin@Example.com ',
        role: 'support',
        notes: ' ops ',
      })
    ).toEqual({
      ok: true,
      value: { email: 'admin@example.com', role: 'support', notes: 'ops' },
    });
    expect(validateAdminAddInput({ email: 'nope', role: 'support' })).toEqual({
      ok: false,
      error: 'invalid_email',
    });
    expect(validateAdminAddInput({ email: 'a@b.co', role: 'root' })).toEqual({
      ok: false,
      error: 'invalid_role',
    });
    expect(
      validateAdminAddInput({
        email: 'a@b.co',
        role: 'viewer',
        notes: 'x'.repeat(501),
      })
    ).toEqual({ ok: false, error: 'invalid_notes' });
  });

  it('validates update/remove/id inputs', () => {
    expect(
      validateAdminUpdateInput({
        userId: USER_ID,
        role: 'superadmin',
        notes: '',
      })
    ).toEqual({
      ok: true,
      value: { userId: USER_ID, role: 'superadmin', notes: null },
    });
    expect(validateAdminUpdateInput({ userId: 'bad', role: 'viewer' })).toEqual(
      {
        ok: false,
        error: 'invalid_id',
      }
    );
    expect(
      validateAdminUpdateInput({ userId: USER_ID, role: 'owner' })
    ).toEqual({
      ok: false,
      error: 'invalid_role',
    });
    expect(validateAdminRemoveInput({ userId: USER_ID })).toEqual({
      ok: true,
      value: { userId: USER_ID },
    });
    expect(validateIdInput('not-a-uuid')).toEqual({
      ok: false,
      error: 'invalid_id',
    });
    expect(validateIdInput(ACCOUNT_ID)).toEqual({
      ok: true,
      value: ACCOUNT_ID,
    });
  });
});
