import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdminAuditRecord,
  FeatureFlagAuditRecord,
  FeatureFlagRow,
} from '@/lib/admin/types';

vi.mock('@/lib/auth/guard', () => ({
  requireAdminPage: vi.fn(),
}));

vi.mock('@/lib/admin/queries', () => ({
  loadFlagsListData: vi.fn(),
  loadFlagDetailData: vi.fn(),
  loadOverridesData: vi.fn(),
  loadAuditData: vi.fn(),
}));

import { requireAdminPage } from '@/lib/auth/guard';
import {
  loadAuditData,
  loadFlagDetailData,
  loadFlagsListData,
  loadOverridesData,
} from '@/lib/admin/queries';
import AuditPage from './audit/page';
import FlagDetailPage from './flags/[key]/page';
import FlagsPage from './flags/page';
import OverridesPage from './overrides/page';

const ADMIN = {
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  email: 'root@example.com',
  role: 'superadmin' as const,
};

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';

const activeFlag: FeatureFlagRow = {
  key: 'scheduling_enabled',
  name: 'Scheduling enabled',
  description: 'Kill switch',
  default_enabled: true,
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  updated_by: null,
};

const archivedFlag: FeatureFlagRow = {
  key: 'legacy_invoicing',
  name: 'Legacy invoicing',
  description: null,
  default_enabled: false,
  status: 'archived',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  updated_by: null,
};

const adminAudit: AdminAuditRecord[] = [
  {
    id: 'audit-1',
    actor_user_id: ADMIN.userId,
    action: 'flag.update',
    entity: 'feature_flag',
    entity_key: 'scheduling_enabled',
    before: null,
    after: { default_enabled: false },
    created_at: '2026-01-03T00:00:00Z',
  },
];

const flagAudit: FeatureFlagAuditRecord[] = [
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdminPage).mockResolvedValue(ADMIN);
});

describe('FlagsPage', () => {
  it('passes status/search filters and notice/error codes to FlagsView', async () => {
    vi.mocked(loadFlagsListData).mockResolvedValue({
      ok: true,
      data: {
        flags: [activeFlag, archivedFlag],
        ruleCounts: { scheduling_enabled: 2 },
      },
    });
    const html = renderToStaticMarkup(
      await FlagsPage({
        searchParams: Promise.resolve({
          status: 'archived',
          notice: 'flag_updated',
          error: 'invalid_flag',
        }),
      })
    );
    expect(html).toContain('data-flag-key="legacy_invoicing"');
    expect(html).not.toContain('data-flag-key="scheduling_enabled"');
    expect(html).toContain('Flag updated.');
    expect(html).toContain('Invalid flag key.');
  });

  it('renders a clean error when flags cannot be loaded', async () => {
    vi.mocked(loadFlagsListData).mockResolvedValue({
      ok: false,
      code: '08006',
    });
    const html = renderToStaticMarkup(
      await FlagsPage({ searchParams: Promise.resolve({}) })
    );
    expect(html).toContain('Flags unavailable');
    expect(html).toContain('Try again');
  });
});

describe('FlagDetailPage', () => {
  it('renders the flag detail view with resolved notice codes', async () => {
    vi.mocked(loadFlagDetailData).mockResolvedValue({
      ok: true,
      data: {
        flag: activeFlag,
        rules: [],
        plans: [{ id: 'pro', name: 'Pro' }],
      },
    });
    const html = renderToStaticMarkup(
      await FlagDetailPage({
        params: Promise.resolve({ key: 'scheduling_enabled' }),
        searchParams: Promise.resolve({ notice: 'rule_created' }),
      })
    );
    expect(loadFlagDetailData).toHaveBeenCalledWith('scheduling_enabled');
    expect(html).toContain('Scheduling enabled');
    expect(html).toContain('Targeting rule created.');
    expect(html).toContain('action="/api/flags/update"');
  });

  it('renders a clean not-found error for unknown flag keys', async () => {
    vi.mocked(loadFlagDetailData).mockResolvedValue({ ok: true, data: null });
    const html = renderToStaticMarkup(
      await FlagDetailPage({
        params: Promise.resolve({ key: 'does_not_exist' }),
        searchParams: Promise.resolve({}),
      })
    );
    expect(html).toContain('Flag not found');
    expect(html).toContain('Back to flags');
    expect(html).toContain('href="/flags"');
  });

  it('renders an error when the flag query fails', async () => {
    vi.mocked(loadFlagDetailData).mockResolvedValue({
      ok: false,
      code: '08006',
    });
    const html = renderToStaticMarkup(
      await FlagDetailPage({
        params: Promise.resolve({ key: 'scheduling_enabled' }),
        searchParams: Promise.resolve({}),
      })
    );
    expect(html).toContain('Flag unavailable');
  });
});

describe('OverridesPage', () => {
  it('renders the dedicated overrides page with notice/error codes', async () => {
    vi.mocked(loadOverridesData).mockResolvedValue({
      ok: true,
      data: {
        overrides: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            account_id: ACCOUNT_ID,
            feature_key: 'scheduling',
            enabled: true,
            limit_value: 25,
            reason: 'pilot',
            expires_at: null,
            granted_by: ADMIN.userId,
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
      },
    });
    const html = renderToStaticMarkup(
      await OverridesPage({
        searchParams: Promise.resolve({
          notice: 'override_saved',
          error: 'invalid_account_id',
        }),
      })
    );
    expect(html).toContain('Account feature overrides');
    expect(html).toContain(ACCOUNT_ID);
    expect(html).toContain('action="/api/overrides/upsert"');
    expect(html).toContain('Account feature override saved.');
    expect(html).toContain('Account id must be a valid UUID.');
  });

  it('renders an error when overrides cannot be loaded', async () => {
    vi.mocked(loadOverridesData).mockResolvedValue({
      ok: false,
      code: '08006',
    });
    const html = renderToStaticMarkup(
      await OverridesPage({ searchParams: Promise.resolve({}) })
    );
    expect(html).toContain('Overrides unavailable');
  });
});

describe('AuditPage', () => {
  beforeEach(() => {
    vi.mocked(loadAuditData).mockResolvedValue({
      ok: true,
      data: { adminAudit, featureFlagAudit: flagAudit },
    });
  });

  it('defaults to the admin audit table and honors source=flags', async () => {
    const defaultHtml = renderToStaticMarkup(
      await AuditPage({ searchParams: Promise.resolve({}) })
    );
    expect(defaultHtml).toContain('data-audit-panel="admin"');
    expect(defaultHtml).not.toContain('data-audit-panel="flags"');

    const flagsHtml = renderToStaticMarkup(
      await AuditPage({
        searchParams: Promise.resolve({ source: 'flags' }),
      })
    );
    expect(flagsHtml).toContain('data-audit-panel="flags"');
    expect(flagsHtml).not.toContain('data-audit-panel="admin"');

    const invalidHtml = renderToStaticMarkup(
      await AuditPage({
        searchParams: Promise.resolve({ source: ['bogus'] }),
      })
    );
    expect(invalidHtml).toContain('data-audit-panel="admin"');
  });
});
