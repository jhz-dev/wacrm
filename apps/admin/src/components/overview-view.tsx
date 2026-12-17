import Link from 'next/link';
import type { ReactNode } from 'react';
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
  emptyStateClass,
  linkClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  panelHeaderClass,
  sectionHeaderClass,
  sectionTitleClass,
  tableClass,
  tableWrapClass,
  tdClass,
  tdMutedClass,
  thClass,
  theadClass,
} from './styles';

const QUICK_LINKS = [
  { href: '/flags', label: 'Flags' },
  { href: '/overrides', label: 'Overrides' },
  { href: '/admins', label: 'Admins' },
  { href: '/audit', label: 'Audit' },
] as const;

function CountRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-3">
      <dt className="text-muted-foreground text-sm">{label}</dt>
      <dd className="text-foreground flex flex-wrap items-baseline justify-end gap-x-2 gap-y-0.5 text-sm">
        {children}
      </dd>
    </div>
  );
}

function CountValue({ value, suffix }: { value: number; suffix?: string }) {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <span className="text-lg font-semibold tracking-tight tabular-nums">
        {value}
      </span>
      {suffix ? (
        <span className="text-muted-foreground text-xs">{suffix}</span>
      ) : null}
    </span>
  );
}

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

  return (
    <div>
      <header>
        <h1 className={pageTitleClass}>Overview</h1>
        <p className={pageLeadClass}>
          {email ?? 'Unknown user'} · {ROLE_LABELS[role]} —{' '}
          {ROLE_DESCRIPTIONS[role]}
        </p>
      </header>

      <section aria-label="Platform summary" className={`mt-8 ${cardClass}`}>
        <div className={panelHeaderClass}>
          <h2 className="text-foreground text-sm font-semibold">
            Platform summary
          </h2>
          <nav
            aria-label="Quick links"
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm"
          >
            {QUICK_LINKS.map((link) => (
              <Link key={link.href} href={link.href} className={linkClass}>
                {link.label}
              </Link>
            ))}
          </nav>
        </div>
        <dl className="divide-border divide-y">
          <CountRow label="Active flags">
            <CountValue value={stats.flagsActive} suffix="active" />
            <span className="text-muted-foreground">·</span>
            <CountValue value={stats.flagsArchived} suffix="archived" />
          </CountRow>
          <CountRow label="Targeting rules">
            <CountValue value={stats.rulesTotal} suffix="across all flags" />
          </CountRow>
          <CountRow label="Account overrides">
            <CountValue value={stats.overridesTotal} suffix="all accounts" />
          </CountRow>
          <CountRow label="Platform admins">
            <CountValue
              value={stats.platformAdminsTotal}
              suffix="allow-listed"
            />
          </CountRow>
          <CountRow label="Feature catalog">
            <CountValue
              value={stats.featuresTotal}
              suffix="modules + capabilities"
            />
          </CountRow>
        </dl>
      </section>

      <section className="mt-10">
        <div className={sectionHeaderClass}>
          <h2 className={sectionTitleClass}>Recent audit</h2>
          <Link href="/audit" className={linkClass}>
            View full audit log
          </Link>
        </div>
        <div className={tableWrapClass}>
          {recentAudit.length === 0 ? (
            <p className={emptyStateClass}>
              No audit entries yet. Changes to flags, overrides and platform
              admins will appear here.
            </p>
          ) : (
            <table className={tableClass}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>Time (UTC)</th>
                  <th className={thClass}>Source</th>
                  <th className={thClass}>Action</th>
                  <th className={thClass}>Entity</th>
                  <th className={thClass}>Actor</th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {recentAudit.map((item) => (
                  <tr key={item.key}>
                    <td className={tdMutedClass}>{item.createdAt}</td>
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
