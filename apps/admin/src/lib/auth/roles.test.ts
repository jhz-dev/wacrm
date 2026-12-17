import { describe, expect, it } from 'vitest';
import {
  RULE_SUBJECT_TYPES,
  canEditFlags,
  canManageAccountOverrides,
  canManageAccountRules,
  canManageAdmins,
  canManageRuleSubject,
  canViewAdmin,
  canViewAdmins,
  canViewAudit,
  canViewFlags,
  parsePlatformAdminRole,
} from './roles';

describe('platform admin roles', () => {
  it('parses only the three platform roles', () => {
    expect(parsePlatformAdminRole('superadmin')).toBe('superadmin');
    expect(parsePlatformAdminRole(' SUPPORT ')).toBe('support');
    expect(parsePlatformAdminRole('viewer')).toBe('viewer');
    expect(parsePlatformAdminRole('owner')).toBeNull();
    expect(parsePlatformAdminRole('admin')).toBeNull();
    expect(parsePlatformAdminRole(null)).toBeNull();
    expect(parsePlatformAdminRole(42)).toBeNull();
  });

  it('viewer is read-only across flags, rules, overrides, audit and admins', () => {
    expect(canViewAdmin('viewer')).toBe(true);
    expect(canViewFlags('viewer')).toBe(true);
    expect(canViewAudit('viewer')).toBe(true);
    expect(canViewAdmins('viewer')).toBe(true);
    expect(canEditFlags('viewer')).toBe(false);
    expect(canManageAdmins('viewer')).toBe(false);
    expect(canManageAccountRules('viewer')).toBe(false);
    expect(canManageAccountOverrides('viewer')).toBe(false);
    for (const subject of RULE_SUBJECT_TYPES) {
      expect(canManageRuleSubject('viewer', subject)).toBe(false);
    }
  });

  it('support can manage only account rules and account overrides', () => {
    expect(canEditFlags('support')).toBe(false);
    expect(canManageAdmins('support')).toBe(false);
    expect(canManageAccountRules('support')).toBe(true);
    expect(canManageAccountOverrides('support')).toBe(true);
    expect(canManageRuleSubject('support', 'account')).toBe(true);
    expect(canManageRuleSubject('support', 'global')).toBe(false);
    expect(canManageRuleSubject('support', 'user')).toBe(false);
    expect(canManageRuleSubject('support', 'plan')).toBe(false);
    expect(canManageRuleSubject('support', 'rollout')).toBe(false);
  });

  it('superadmin can do everything in the Slice 1 matrix', () => {
    expect(canEditFlags('superadmin')).toBe(true);
    expect(canManageAdmins('superadmin')).toBe(true);
    expect(canManageAccountRules('superadmin')).toBe(true);
    expect(canManageAccountOverrides('superadmin')).toBe(true);
    for (const subject of RULE_SUBJECT_TYPES) {
      expect(canManageRuleSubject('superadmin', subject)).toBe(true);
    }
  });

  it('denies everything for missing/invalid roles', () => {
    expect(canViewAdmin(null)).toBe(false);
    expect(canViewAdmin(undefined)).toBe(false);
    expect(canEditFlags(null)).toBe(false);
    expect(canManageAdmins(null)).toBe(false);
    expect(canManageRuleSubject(null, 'account')).toBe(false);
  });
});
