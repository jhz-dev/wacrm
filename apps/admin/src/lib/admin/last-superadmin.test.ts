import { describe, expect, it } from 'vitest';
import {
  countSuperadmins,
  isLastSuperadmin,
  wouldRemoveLastSuperadmin,
} from './last-superadmin';

const admins = [
  { user_id: 'u1', role: 'superadmin' as const },
  { user_id: 'u2', role: 'support' as const },
];

describe('last superadmin guard', () => {
  it('counts superadmins and identifies the only one', () => {
    expect(countSuperadmins(admins)).toBe(1);
    expect(isLastSuperadmin(admins, 'u1')).toBe(true);
    expect(isLastSuperadmin(admins, 'u2')).toBe(false);
  });

  it('blocks removing or demoting the last superadmin', () => {
    expect(
      wouldRemoveLastSuperadmin({ admins, targetUserId: 'u1', nextRole: null })
    ).toBe(true);
    expect(
      wouldRemoveLastSuperadmin({
        admins,
        targetUserId: 'u1',
        nextRole: 'support',
      })
    ).toBe(true);
    expect(
      wouldRemoveLastSuperadmin({
        admins,
        targetUserId: 'u1',
        nextRole: 'viewer',
      })
    ).toBe(true);
  });

  it('allows keeping the last superadmin as superadmin (role update/notes)', () => {
    expect(
      wouldRemoveLastSuperadmin({
        admins,
        targetUserId: 'u1',
        nextRole: 'superadmin',
      })
    ).toBe(false);
  });

  it('allows removing or demoting when another superadmin exists', () => {
    const two = [...admins, { user_id: 'u3', role: 'superadmin' as const }];
    expect(
      wouldRemoveLastSuperadmin({
        admins: two,
        targetUserId: 'u1',
        nextRole: null,
      })
    ).toBe(false);
    expect(
      wouldRemoveLastSuperadmin({
        admins: two,
        targetUserId: 'u1',
        nextRole: 'viewer',
      })
    ).toBe(false);
  });

  it('allows removing or demoting non-superadmins', () => {
    expect(
      wouldRemoveLastSuperadmin({ admins, targetUserId: 'u2', nextRole: null })
    ).toBe(false);
    expect(
      wouldRemoveLastSuperadmin({
        admins,
        targetUserId: 'u2',
        nextRole: 'viewer',
      })
    ).toBe(false);
  });
});
