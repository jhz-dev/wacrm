import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  FlagDetailData,
  FlagsListData,
  OverridesData,
} from '@/lib/admin/queries';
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
import { AuditView, parseAuditSource, type AuditSource } from './audit-view';
import { FlagDetailView } from './flag-detail-view';
import { FlagsView, filterFlags, parseFlagStatusFilter } from './flags-view';
import { LoginForm } from './login-form';
import { OverviewView } from './overview-view';
import { OverridesView } from './overrides-view';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const RULE_ACCOUNT_ID = '33333333-3333-4333-8333-333333333331';
const RULE_GLOBAL_ID = '33333333-3333-4333-8333-333333333332';
const OVERRIDE_ID = '44444444-4444-4444-8444-444444444444';

const activeFlag = {
  key: 'scheduling_enabled',
  name: 'Scheduling enabled',
  description: 'Kill switch',
  default_enabled: true,
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  updated_by: null,
};

const archivedFlag = {
  key: 'legacy_invoicing',
  name: 'Legacy invoicing',
  description: null,
  default_enabled: false,
  status: 'archived',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  updated_by: null,
};

const flagsListData: FlagsListData = {
  flags: [activeFlag, archivedFlag],
  ruleCounts: { scheduling_enabled: 2 },
};

const rules = [
  {
    id: RULE_ACCOUNT_ID,
    flag_key: 'scheduling_enabled',
    priority: 5,
    subject_type: 'account' as const,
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
    subject_type: 'global' as const,
    subject_id: null,
    enabled: false,
    rollout_percentage: null,
    starts_at: null,
    ends_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  },
];

const flagDetailData: FlagDetailData = {
  flag: activeFlag,
  rules,
  plans: [{ id: 'pro', name: 'Pro' }],
};

const overrideRow = {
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
};

const overridesData: OverridesData = {
  overrides: [overrideRow],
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

describe('FlagsView role gating and filtering', () => {
  it('viewer sees a read-only flag list linking to flag detail and overrides', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="viewer"
        email="viewer@example.com"
        data={flagsListData}
        statusFilter="all"
        query=""
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('scheduling_enabled');
    expect(html).toContain('href="/flags/scheduling_enabled"');
    expect(html).toContain('href="/flags/legacy_invoicing"');
    expect(html).toContain('href="/overrides"');
    expect(html).toContain('Read-only for your role.');
    expect(html).toContain(
      'Flag defaults and status can only be changed by superadmins.'
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).not.toContain('action="/api/flags/rules/create"');
    expect(html).not.toContain('action="/api/flags/rules/delete"');
    expect(html).not.toContain('action="/api/overrides/upsert"');
    expect(html).not.toContain('action="/api/overrides/delete"');
    expect(html).not.toContain('Save flag');
    expect(html).not.toContain('Save override');
  });

  it('support sees the role-aware note and no mutation forms on the list', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="support"
        email="support@example.com"
        data={flagsListData}
        statusFilter="all"
        query=""
        notice={null}
        error={null}
      />
    );
    expect(html).toContain(
      'Support can manage account-scoped targeting rules and account overrides'
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).not.toContain('action="/api/flags/rules/create"');
    expect(html).not.toContain('action="/api/overrides/upsert"');
  });

  it('renders alerts and no inline mutation forms for superadmin', () => {
    const html = renderToStaticMarkup(
      <FlagsView
        role="superadmin"
        email="root@example.com"
        data={flagsListData}
        statusFilter="all"
        query=""
        notice="Flag updated."
        error="Something failed."
      />
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).not.toContain('Save flag');
    expect(html).toContain('role="status"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Flag updated.');
    expect(html).toContain('Something failed.');
    expect(html).toContain('href="/flags/scheduling_enabled"');
  });

  it('filters by status and query, and shows filter links and empty state', () => {
    expect(filterFlags(flagsListData.flags, 'active', '')).toHaveLength(1);
    expect(filterFlags(flagsListData.flags, 'archived', '')).toHaveLength(1);
    expect(filterFlags(flagsListData.flags, 'all', 'kill')).toHaveLength(1);
    expect(filterFlags(flagsListData.flags, 'all', 'missing')).toHaveLength(0);
    expect(parseFlagStatusFilter('active')).toBe('active');
    expect(parseFlagStatusFilter('archived')).toBe('archived');
    expect(parseFlagStatusFilter('bogus')).toBe('all');
    expect(parseFlagStatusFilter(null)).toBe('all');

    const filtered = renderToStaticMarkup(
      <FlagsView
        role="superadmin"
        email="root@example.com"
        data={flagsListData}
        statusFilter="archived"
        query=""
        notice={null}
        error={null}
      />
    );
    expect(filtered).toContain('data-flag-key="legacy_invoicing"');
    expect(filtered).not.toContain('data-flag-key="scheduling_enabled"');
    expect(filtered).toContain('href="/flags?status=active"');
    expect(filtered).toContain('href="/flags?status=archived"');
    expect(filtered).toContain('method="get"');
    expect(filtered).toContain('action="/flags"');

    const empty = renderToStaticMarkup(
      <FlagsView
        role="superadmin"
        email="root@example.com"
        data={flagsListData}
        statusFilter="all"
        query="not-a-real-flag"
        notice={null}
        error={null}
      />
    );
    expect(empty).toContain('No flags match these filters.');
  });
});

describe('FlagDetailView role gating', () => {
  it('viewer sees the flag and rules read-only with no mutation forms', () => {
    const html = renderToStaticMarkup(
      <FlagDetailView
        role="viewer"
        email="viewer@example.com"
        data={flagDetailData}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('Scheduling enabled');
    expect(html).toContain('scheduling_enabled');
    expect(html).toContain('Default: on');
    expect(html).toContain('Status: active');
    expect(html).toContain(RULE_ACCOUNT_ID);
    expect(html).toContain('href="/flags"');
    expect(html).toContain('href="/audit?source=flags"');
    expect(html).toContain('Read-only for your role.');
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).not.toContain('action="/api/flags/rules/create"');
    expect(html).not.toContain('action="/api/flags/rules/delete"');
    expect(html).not.toContain('Save flag');
  });

  it('support can manage account rules only and delete carries flag_key', () => {
    const html = renderToStaticMarkup(
      <FlagDetailView
        role="support"
        email="support@example.com"
        data={flagDetailData}
        notice={null}
        error={null}
      />
    );
    expect(html).not.toContain('action="/api/flags/update"');
    expect(html).toContain('action="/api/flags/rules/create"');
    expect(html).toContain('action="/api/flags/rules/delete"');
    expect(count(html, 'action="/api/flags/rules/delete"')).toBe(1);
    expect(count(html, 'name="flag_key" value="scheduling_enabled"')).toBe(2);
    expect(html).toContain('value="account"');
    expect(html).not.toContain('value="global"');
    expect(html).not.toContain('value="rollout"');
    expect(html).toContain('Support role can only create account rules.');
    expect(html).toContain(
      'Flag defaults and status are read-only for your role.'
    );
  });

  it('superadmin sees the flag edit form, all subjects and every delete form', () => {
    const html = renderToStaticMarkup(
      <FlagDetailView
        role="superadmin"
        email="root@example.com"
        data={flagDetailData}
        notice="Flag updated."
        error="Something failed."
      />
    );
    expect(html).toContain('action="/api/flags/update"');
    expect(html).toContain('name="key" value="scheduling_enabled"');
    expect(html).toContain('Save flag');
    expect(html).toContain('action="/api/flags/rules/create"');
    expect(count(html, 'action="/api/flags/rules/delete"')).toBe(2);
    expect(count(html, 'name="flag_key" value="scheduling_enabled"')).toBe(3);
    for (const subject of ['global', 'user', 'account', 'plan', 'rollout']) {
      expect(html).toContain(`value="${subject}"`);
    }
    expect(html).toContain('role="status"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Flag updated.');
    expect(html).toContain('Something failed.');
  });

  it('shows a teaching empty state when a flag has no rules', () => {
    const html = renderToStaticMarkup(
      <FlagDetailView
        role="viewer"
        email="viewer@example.com"
        data={{ ...flagDetailData, rules: [] }}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('No targeting rules for this flag yet.');
  });
});

describe('OverridesView role gating', () => {
  it('viewer sees the list read-only with no mutation forms', () => {
    const html = renderToStaticMarkup(
      <OverridesView
        role="viewer"
        email="viewer@example.com"
        data={overridesData}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain(ACCOUNT_ID);
    expect(html).toContain('scheduling');
    expect(html).toContain('pilot');
    expect(html).toContain('Read-only for your role.');
    expect(html).toContain(
      'Your role has read-only access to account feature overrides.'
    );
    expect(html).not.toContain('action="/api/overrides/upsert"');
    expect(html).not.toContain('action="/api/overrides/delete"');
    expect(html).not.toContain('Save override');
  });

  it('support and superadmin see upsert/delete forms and catalog options', () => {
    for (const role of ['support', 'superadmin'] as const) {
      const html = renderToStaticMarkup(
        <OverridesView
          role={role}
          email={`${role}@example.com`}
          data={overridesData}
          notice="Account feature override saved."
          error={null}
        />
      );
      expect(html).toContain('action="/api/overrides/upsert"');
      expect(html).toContain('action="/api/overrides/delete"');
      expect(count(html, 'action="/api/overrides/delete"')).toBe(1);
      expect(html).toContain('Save override');
      expect(html).toContain('value="scheduling"');
      expect(html).toContain('role="status"');
      expect(html).toContain('Account feature override saved.');
    }
  });

  it('shows an empty state with a creation hint for managers', () => {
    const html = renderToStaticMarkup(
      <OverridesView
        role="support"
        email="support@example.com"
        data={{ ...overridesData, overrides: [] }}
        notice={null}
        error={null}
      />
    );
    expect(html).toContain('No account feature overrides yet.');
    expect(html).toContain('Create one below');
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

describe('AuditView source filter', () => {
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

  function renderAudit(source?: AuditSource): string {
    return renderToStaticMarkup(
      <AuditView
        role="viewer"
        email="viewer@example.com"
        adminAudit={adminAudit}
        featureFlagAudit={featureFlagAudit}
        source={source}
      />
    );
  }

  it('defaults to the admin actions table only, with tokenized snapshots', () => {
    const html = renderAudit();
    expect(html).toContain('Admin actions (1)');
    expect(html).toContain('Feature flag ledger (1)');
    expect(html).toContain('data-audit-panel="admin"');
    expect(html).not.toContain('data-audit-panel="flags"');
    expect(count(html, '<table')).toBe(1);
    expect(html).toContain('Flag updated');
    expect(html).not.toContain('Row updated');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('<details>');
    expect(html).toContain('href="/audit?source=flags"');
    expect(html).toContain('href="/audit?source=admin"');
    expect(html).not.toContain('bg-slate-950');
  });

  it('renders only the feature flag ledger when source=flags', () => {
    const html = renderAudit('flags');
    expect(html).toContain('data-audit-panel="flags"');
    expect(html).not.toContain('data-audit-panel="admin"');
    expect(count(html, '<table')).toBe(1);
    expect(html).toContain('Row updated');
    expect(html).not.toContain('Flag updated');
    expect(html).toContain('href="/audit?source=admin"');
  });

  it('shows empty states for each source', () => {
    const adminEmpty = renderToStaticMarkup(
      <AuditView
        role="viewer"
        email="viewer@example.com"
        adminAudit={[]}
        featureFlagAudit={[]}
      />
    );
    expect(adminEmpty).toContain('No admin audit entries yet.');
    expect(adminEmpty).not.toContain('No feature flag audit entries yet.');

    const flagsEmpty = renderToStaticMarkup(
      <AuditView
        role="viewer"
        email="viewer@example.com"
        adminAudit={[]}
        featureFlagAudit={[]}
        source="flags"
      />
    );
    expect(flagsEmpty).toContain('No feature flag audit entries yet.');
    expect(flagsEmpty).not.toContain('No admin audit entries yet.');
  });

  it('parses the source query safely with admin as the default', () => {
    expect(parseAuditSource('flags')).toBe('flags');
    expect(parseAuditSource('admin')).toBe('admin');
    expect(parseAuditSource('bogus')).toBe('admin');
    expect(parseAuditSource(null)).toBe('admin');
  });
});

describe('OverviewView and AdminNav', () => {
  it('renders a compact summary panel with quick links and recent audit', () => {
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
    expect(html).toContain('Platform summary');
    expect(html).toContain('Active flags');
    expect(html).toContain('>12<');
    expect(html).toContain('archived');
    expect(html).toContain('Targeting rules');
    expect(html).toContain('Account overrides');
    expect(html).toContain('Platform admins');
    expect(html).toContain('Feature catalog');
    expect(html).toContain('Rule created');
    expect(html).toContain('href="/audit"');
    expect(html).toContain('href="/flags"');
    expect(html).toContain('href="/overrides"');
    expect(html).toContain('href="/admins"');
    expect(html).not.toContain('bg-slate-50');
  });

  it('renders nav links, brand marker, current email/role and logout', () => {
    const html = renderToStaticMarkup(
      <AdminNav
        email="root@example.com"
        role="superadmin"
        currentPath="/flags"
      />
    );
    expect(html).toContain('Chatteo');
    expect(html).toContain('Overview');
    expect(html).toContain('Flags');
    expect(html).toContain('Overrides');
    expect(html).toContain('Admins');
    expect(html).toContain('Audit');
    expect(html).toContain('href="/overrides"');
    expect(html).toContain('root@example.com');
    expect(html).toContain('Superadmin');
    expect(html).toContain('action="/api/auth/logout"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('bg-primary-soft');
  });
});

describe('LoginForm SSR', () => {
  it('renders email/password form without touching Supabase during render', () => {
    const html = renderToStaticMarkup(<LoginForm reason={null} />);
    expect(html).toContain('name="email"');
    expect(html).toContain('name="password"');
    expect(html).toContain('Sign in');
    expect(html).toContain('Tenant roles do not grant admin access.');
    expect(html).toContain('Chatteo');
    expect(html).toContain('bg-background');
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
