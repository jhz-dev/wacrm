import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FlagsData } from '@/lib/admin/queries';
import type {
  AdminAuditRecord,
  FeatureFlagAuditRecord,
  PlatformAdminWithEmail,
} from '@/lib/admin/types';

vi.mock('@/lib/supabase/browser', () => ({
  createClient: vi.fn(() => {
    throw new Error('browser client must not be created during SSR');
  }),
}));

import { createClient } from '@/lib/supabase/browser';
import { AdminsView } from './admins-view';
import { AdminNav } from './admin-nav';
import { AuditView } from './audit-view';
import { FlagsView } from './flags-view';
import { LoginForm } from './login-form';
import { OverviewView } from './overview-view';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const RULE_ACCOUNT_ID = '33333333-3333-4333-8333-333333333331';
const RULE_GLOBAL_ID = '33333333-3333-4333-8333-333333333332';
const OVERRIDE_ID = '44444444-4444-4444-8444-444444444444';

const flagsData: FlagsData = {
  flags: [
    {
      key: 'scheduling_enabled',
      name: 'Scheduling enabled',
      description: 'Kill switch',
      default_enabled: true,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      updated_by: null,
    },
  ],
  rules: [
    {
      id: RULE_ACCOUNT_ID,
      flag_key: 'scheduling_enabled',
      priority: 5,
      subject_type: 'account',
      subject_id: ACCOUNT_ID,
      enabled: true,
      rollout_percentage: null,
      starts_at: null,
      ends_at: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
    {
      id: RULE_GLOBAL_ID,
      flag_key: 'scheduling_enabled',
      priority: 0,
      subject_type: 'global',
      subject_id: null,
      enabled: false,
      rollout_percentage: null,
      starts_at: null,
      ends_at: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ],
  overrides: [
    {
      id: OVERRIDE_ID,
      account_id: ACCOUNT_ID,
      feature_key: 'scheduling',
      enabled: true,
      limit_value: 25,
      reason: 'pilot',
      expires_at: null,
      granted_by: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ],
  features: [
    {
      key: 'scheduling',
      name: 'Scheduling',
      description: null,
      kind: 'module',
    },
  ],
  plans: [{ id: 'pro', name: 'Pro' }],
};

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

describe('FlagsView role gating', () => {
  it('viewer sees flags, rules and overrides read-only with no mutation forms', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="viewer"
        email="viewer@example.com"
        data={flagsData}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('scheduling_enabled');
    expect(html).toContain('Read-only for your role.');
    expect(html).toContain(
      'Your role has read-only access to flags, rules and overrides.'
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).not.toContain('action="/api/flags/rules/create"');
    expect(html).not.toContain('action="/api/flags/rules/delete"');
    expect(html).not.toContain('action="/api/overrides/upsert"');
    expect(html).not.toContain('action="/api/overrides/delete"');
    expect(html).not.toContain('Save flag');
  });

  it('support can create/delete account rules and overrides but cannot edit flags or other subjects', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="support"
        email="support@example.com"
        data={flagsData}
        notice={null}
        error={null}
      />
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).toContain('action="/api/flags/rules/create"');
    expect(html).toContain('action="/api/overrides/upsert"');
    expect(html).toContain('Save override');
    expect(count(html, 'action="/api/flags/rules/delete"')).toBe(1);
    expect(count(html, 'action="/api/overrides/delete"')).toBe(1);
    expect(html).toContain('value="account"');
    expect(html).not.toContain('value="global"');
    expect(html).not.toContain('value="rollout"');
    expect(html).toContain('Support role can only create account rules.');
  });

  it('superadmin sees all mutation forms and every rule subject option', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="superadmin"
        email="root@example.com"
        data={flagsData}
        notice="Flag updated."
        error="Something failed."
      />
    );
    expect(html).toContain('action="/api/flags/update"');
    expect(html).toContain('Save flag');
    expect(html).toContain('action="/api/flags/rules/create"');
    expect(html).toContain('action="/api/overrides/upsert"');
    expect(count(html, 'action="/api/flags/rules/delete"')).toBe(2);
    for (const subject of ['global', 'user', 'account', 'plan', 'rollout']) {
      expect(html).toContain(`value="${subject}"`);
    }
    expect(html).toContain('role="status"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Flag updated.');
    expect(html).toContain('Something failed.');
  });
});

const admins: PlatformAdminWithEmail[] = [
  {
    user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    role: 'superadmin',
    notes: 'bootstrap',
    created_by: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    email: 'root@example.com',
  },
  {
    user_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    role: 'support',
    notes: 'ops',
    created_by: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    created_at: '2026-01-02T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z',
    email: 'support@example.com',
  },
];

describe('AdminsView role gating and last-superadmin guard', () => {
  it('viewer and support see the list read-only', () => {
    for (const role of ['viewer', 'support'] as const) {
      const html = renderToStaticMarkup(
        <AdminsView
          role={role}
          email={`${role}@example.com`}
          admins={admins}
          superadminCount={1}
          notice={null}
          error={null}
        />
      );
      expect(html).toContain('root@example.com');
      expect(html).toContain('support@example.com');
      expect(html).toContain(
        'Only superadmins can add, update, or remove platform admins.'
      );
      expect(html).not.toContain('action="/api/admins/add"');
      expect(html).not.toContain('action="/api/admins/update"');
      expect(html).not.toContain('action="/api/admins/remove"');
    }
  });

  it('superadmin sees add form but the last superadmin cannot be removed or demoted', () => {
    const html = renderToStaticMarkup(
      <AdminsView
        role="superadmin"
        email="root@example.com"
        admins={admins}
        superadminCount={1}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('action="/api/admins/add"');
    expect(html).toContain('Last superadmin — cannot be removed or demoted.');
    expect(count(html, 'action="/api/admins/update"')).toBe(1);
    expect(count(html, 'action="/api/admins/remove"')).toBe(1);
  });

  it('superadmin can manage every row when another superadmin exists', () => {
    const twoSuperadmins: PlatformAdminWithEmail[] = [
      ...admins,
      {
        ...admins[0],
        user_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        email: 'root2@example.com',
      },
    ];
    const html = renderToStaticMarkup(
      <AdminsView
        role="superadmin"
        email="root@example.com"
        admins={twoSuperadmins}
        superadminCount={2}
        notice={null}
        error={null}
      />
    );
    expect(html).not.toContain(
      'Last superadmin — cannot be removed or demoted.'
    );
    expect(count(html, 'action="/api/admins/remove"')).toBe(3);
  });
});

describe('AuditView', () => {
  it('renders labels and escapes snapshot JSON', () => {
    const adminAudit: AdminAuditRecord[] = [
      {
        id: 'audit-1',
        actor_user_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        action: 'flag.update',
        entity: 'feature_flag',
        entity_key: 'scheduling_enabled',
        before: { note: '<script>alert(1)</script>' },
        after: { default_enabled: false },
        created_at: '2026-01-03T00:00:00Z',
      },
    ];
    const featureFlagAudit: FeatureFlagAuditRecord[] = [
      {
        id: 'ff-1',
        entity: 'flag',
        entity_key: 'scheduling_enabled',
        action: 'update',
        actor_user_id: null,
        before: null,
        after: { default_enabled: false },
        created_at: '2026-01-03T00:00:00Z',
      },
    ];
    const html = renderToStaticMarkup(
      <AuditView
        role="viewer"
        email="viewer@example.com"
        adminAudit={adminAudit}
        featureFlagAudit={featureFlagAudit}
      />
    );
    expect(html).toContain('Admin actions (1)');
    expect(html).toContain('Feature flag ledger (1)');
    expect(html).toContain('Flag updated');
    expect(html).toContain('Row updated');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('<details>');
  });

  it('shows empty states', () => {
    const html = renderToStaticMarkup(
      <AuditView
        role="viewer"
        email="viewer@example.com"
        adminAudit={[]}
        featureFlagAudit={[]}
      />
    );
    expect(html).toContain('No admin audit entries yet.');
    expect(html).toContain('No feature flag audit entries yet.');
  });
});

describe('OverviewView and AdminNav', () => {
  it('renders counts and recent audit', () => {
    const html = renderToStaticMarkup(
      <OverviewView
        email="root@example.com"
        role="superadmin"
        data={{
          stats: {
            flagsTotal: 13,
            flagsActive: 12,
            flagsArchived: 1,
            rulesTotal: 4,
            platformAdminsTotal: 2,
            featuresTotal: 8,
            overridesTotal: 3,
          },
          recentAudit: [
            {
              key: 'admin:1',
              source: 'admin',
              action: 'rule.create',
              entity: 'feature_flag_rule',
              entityKey: 'rule-1',
              actorUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              createdAt: '2026-01-03T00:00:00Z',
            },
          ],
        }}
      />
    );
    expect(html).toContain('Active flags');
    expect(html).toContain('>12<');
    expect(html).toContain('Archived flags');
    expect(html).toContain('Platform admins');
    expect(html).toContain('Feature catalog');
    expect(html).toContain('Rule created');
    expect(html).toContain('href="/audit"');
  });

  it('renders nav links, current email/role and logout', () => {
    const html = renderToStaticMarkup(
      <AdminNav
        email="root@example.com"
        role="superadmin"
        currentPath="/flags"
      />
    );
    expect(html).toContain('Overview');
    expect(html).toContain('Flags');
    expect(html).toContain('Admins');
    expect(html).toContain('Audit');
    expect(html).toContain('root@example.com');
    expect(html).toContain('Superadmin');
    expect(html).toContain('action="/api/auth/logout"');
    expect(html).toContain('aria-current="page"');
  });
});

describe('LoginForm SSR', () => {
  it('renders email/password form without touching Supabase during render', () => {
    const html = renderToStaticMarkup(<LoginForm reason={null} />);
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('Sign in');
    expect(html).toContain('Tenant roles do not grant admin access.');
    expect(html).not.toContain('not a platform admin');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('renders not_admin and unavailable banners', () => {
    const notAdmin = renderToStaticMarkup(<LoginForm reason="not_admin" />);
    expect(notAdmin).toContain('not a platform admin');
    expect(notAdmin).toContain('action="/api/auth/logout"');

    const unavailable = renderToStaticMarkup(
      <LoginForm reason="unavailable" />
    );
    expect(unavailable).toContain('temporarily unavailable');
    expect(createClient).not.toHaveBeenCalled();
  });
});
