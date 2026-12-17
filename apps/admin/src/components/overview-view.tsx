import Link from 'next/link';
import type { OverviewData } from '@/lib/admin/queries';
import {
  formatAuditAction,
  formatAuditEntity,
  shortId,
} from '@/lib/admin/audit-format';
import {
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import {
  badgeClass,
  cardClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  sectionTitleClass,
  tableClass,
  tdClass,
  thClass,
} from './styles';

export function OverviewView({
  email,
  role,
  data,
}: {
  email: string | null;
  role: PlatformAdminRole;
  data: OverviewData;
}) {
  const { stats, recentAudit } = data;
  const cards = [
    {
      label: 'Active flags',
      value: stats.flagsActive,
      hint: `${stats.flagsTotal} total`,
    },
    {
      label: 'Archived flags',
      value: stats.flagsArchived,
      hint: 'inactive flags',
    },
    {
      label: 'Targeting rules',
      value: stats.rulesTotal,
      hint: 'across all flags',
    },
    {
      label: 'Platform admins',
      value: stats.platformAdminsTotal,
      hint: 'allow-listed users',
    },
    {
      label: 'Feature catalog',
      value: stats.featuresTotal,
      hint: 'modules + capabilities',
    },
    {
      label: 'Account overrides',
      value: stats.overridesTotal,
      hint: 'all accounts',
    },
  ];

  return (
    <div>
      <h1 className={pageTitleClass}>Overview</h1>
      <p className={pageLeadClass}>
        {email ?? 'Unknown user'} · {ROLE_LABELS[role]} —{' '}
        {ROLE_DESCRIPTIONS[role]}
      </p>

      <section
        className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
        aria-label="Platform counts"
      >
        {cards.map((card) => (
          <div key={card.label} className={cardClass}>
            <p className="text-sm font-medium text-slate-600">{card.label}</p>
            <p className="mt-2 text-3xl font-semibold tracking-tight text-slate-900">
              {card.value}
            </p>
            <p className="mt-1 text-xs text-slate-500">{card.hint}</p>
          </div>
        ))}
      </section>

      <section className="mt-8">
        <div className="flex items-center justify-between gap-4">
          <h2 className={sectionTitleClass}>Recent audit</h2>
          <Link
            href="/audit"
            className="text-sm font-medium text-slate-700 underline hover:text-slate-900"
          >
            View full audit log
          </Link>
        </div>
        <div className={`mt-3 overflow-x-auto ${cardClass}`}>
          {recentAudit.length === 0 ? (
            <p className="text-sm text-slate-600">No audit entries yet.</p>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Time (UTC)</th>
                  <th className={thClass}>Source</th>
                  <th className={thClass}>Action</th>
                  <th className={thClass}>Entity</th>
                  <th className={thClass}>Actor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recentAudit.map((item) => (
                  <tr key={item.key}>
                    <td
                      className={`${tdClass} font-mono text-xs whitespace-nowrap`}
                    >
                      {item.createdAt}
                    </td>
                    <td className={tdClass}>
                      <span className={badgeClass}>
                        {item.source === 'admin'
                          ? 'Admin action'
                          : 'Feature flags'}
                      </span>
                    </td>
                    <td className={tdClass}>
                      {formatAuditAction(item.action)}
                    </td>
                    <td className={tdClass}>
                      <span>{formatAuditEntity(item.entity)}</span>
                      {item.entityKey ? (
                        <span className={`ml-2 ${monoClass}`}>
                          {item.entityKey}
                        </span>
                      ) : null}
                    </td>
                    <td
                      className={`${tdClass} ${monoClass}`}
                      title={item.actorUserId ?? undefined}
                    >
                      {shortId(item.actorUserId)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
