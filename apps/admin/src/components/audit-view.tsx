import Link from 'next/link';
import type {
  AdminAuditRecord,
  FeatureFlagAuditRecord,
} from '@/lib/admin/types';
import {
  formatAuditAction,
  formatAuditEntity,
  formatAuditJson,
  shortId,
} from '@/lib/admin/audit-format';
import { ROLE_LABELS, type PlatformAdminRole } from '@/lib/auth/roles';
import {
  badgeClass,
  codePanelClass,
  emptyStateClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  sectionTitleClass,
  tableClass,
  tableWrapClass,
  tdClass,
  tdMutedClass,
  thClass,
  theadClass,
} from './styles';

export const AUDIT_SOURCES = ['admin', 'flags'] as const;
export type AuditSource = (typeof AUDIT_SOURCES)[number];

export function parseAuditSource(
  value: string | null | undefined
): AuditSource {
  return value === 'flags' ? 'flags' : 'admin';
}

function SnapshotDetails({
  before,
  after,
}: {
  before: unknown;
  after: unknown;
}) {
  return (
    <details>
      <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs font-medium transition-colors">
        Snapshot
      </summary>
      <div className="mt-2 grid gap-3">
        <div>
          <p className="text-muted-foreground text-xs font-semibold">Before</p>
          <pre className={codePanelClass}>{formatAuditJson(before)}</pre>
        </div>
        <div>
          <p className="text-muted-foreground text-xs font-semibold">After</p>
          <pre className={codePanelClass}>{formatAuditJson(after)}</pre>
        </div>
      </div>
    </details>
  );
}

function SourceTabs({
  source,
  adminCount,
  flagCount,
}: {
  source: AuditSource;
  adminCount: number;
  flagCount: number;
}) {
  const tabs = [
    { id: 'admin', label: 'Admin actions', count: adminCount },
    { id: 'flags', label: 'Feature flag ledger', count: flagCount },
  ] as const;
  return (
    <nav aria-label="Audit source" className="mt-6">
      <div className="border-border bg-card inline-flex flex-wrap items-center gap-1 rounded-xl border p-1">
        {tabs.map((tab) => {
          const active = source === tab.id;
          return (
            <Link
              key={tab.id}
              href={`/audit?source=${tab.id}`}
              aria-current={active ? 'true' : undefined}
              className={
                active
                  ? 'bg-primary-soft text-foreground ring-primary/25 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium ring-1 ring-inset'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors'
              }
            >
              <span>
                {tab.label} ({tab.count})
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}

export interface AuditViewProps {
  role: PlatformAdminRole;
  email: string | null;
  adminAudit: AdminAuditRecord[];
  featureFlagAudit: FeatureFlagAuditRecord[];
  source?: AuditSource;
}

export function AuditView({
  role,
  email,
  adminAudit,
  featureFlagAudit,
  source = 'admin',
}: AuditViewProps) {
  return (
    <div>
      <header>
        <h1 className={pageTitleClass}>Audit</h1>
        <p className={pageLeadClass}>
          {email ?? 'Unknown user'} · {ROLE_LABELS[role]}. Read-only audit
          trail, newest first. No secrets are stored or displayed here.
        </p>
      </header>

      <SourceTabs
        source={source}
        adminCount={adminAudit.length}
        flagCount={featureFlagAudit.length}
      />

      {source === 'admin' ? (
        <section
          className="mt-8"
          aria-labelledby="admin-audit-heading"
          data-audit-panel="admin"
        >
          <h2 id="admin-audit-heading" className={sectionTitleClass}>
            Admin actions{' '}
            <span className="text-muted-foreground font-normal tabular-nums">
              ({adminAudit.length})
            </span>
          </h2>
          <div className={tableWrapClass}>
            {adminAudit.length === 0 ? (
              <p className={emptyStateClass}>
                No admin audit entries yet. Flag, override and platform admin
                mutations will appear here.
              </p>
            ) : (
              <table className={tableClass}>
                <thead className={theadClass}>
                  <tr>
                    <th className={thClass}>Time (UTC)</th>
                    <th className={thClass}>Actor</th>
                    <th className={thClass}>Action</th>
                    <th className={thClass}>Entity</th>
                    <th className={thClass}>Details</th>
                  </tr>
                </thead>
                <tbody className="divide-border divide-y">
                  {adminAudit.map((row) => (
                    <tr key={row.id}>
                      <td className={tdMutedClass}>{row.created_at}</td>
                      <td
                        className={`${tdClass} ${monoClass}`}
                        title={row.actor_user_id ?? undefined}
                      >
                        {shortId(row.actor_user_id)}
                      </td>
                      <td className={tdClass}>
                        <span className={badgeClass}>
                          {formatAuditAction(row.action)}
                        </span>
                        <span className={`ml-2 ${monoClass}`}>
                          {row.action}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <span>{formatAuditEntity(row.entity)}</span>
                        {row.entity_key ? (
                          <span className={`ml-2 ${monoClass}`}>
                            {row.entity_key}
                          </span>
                        ) : null}
                      </td>
                      <td className={tdClass}>
                        <SnapshotDetails
                          before={row.before}
                          after={row.after}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      ) : (
        <section
          className="mt-8"
          aria-labelledby="flag-audit-heading"
          data-audit-panel="flags"
        >
          <h2 id="flag-audit-heading" className={sectionTitleClass}>
            Feature flag ledger{' '}
            <span className="text-muted-foreground font-normal tabular-nums">
              ({featureFlagAudit.length})
            </span>
          </h2>
          <div className={tableWrapClass}>
            {featureFlagAudit.length === 0 ? (
              <p className={emptyStateClass}>
                No feature flag audit entries yet. Row changes captured by the
                feature flag audit trigger will appear here.
              </p>
            ) : (
              <table className={tableClass}>
                <thead className={theadClass}>
                  <tr>
                    <th className={thClass}>Time (UTC)</th>
                    <th className={thClass}>Action</th>
                    <th className={thClass}>Entity</th>
                    <th className={thClass}>Actor</th>
                    <th className={thClass}>Details</th>
                  </tr>
                </thead>
                <tbody className="divide-border divide-y">
                  {featureFlagAudit.map((row) => (
                    <tr key={row.id}>
                      <td className={tdMutedClass}>{row.created_at}</td>
                      <td className={tdClass}>
                        <span className={badgeClass}>
                          {formatAuditAction(row.action)}
                        </span>
                        <span className={`ml-2 ${monoClass}`}>
                          {row.action}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <span>{formatAuditEntity(row.entity)}</span>
                        <span className={`ml-2 ${monoClass}`}>
                          {row.entity_key}
                        </span>
                      </td>
                      <td
                        className={`${tdClass} ${monoClass}`}
                        title={row.actor_user_id ?? undefined}
                      >
                        {shortId(row.actor_user_id)}
                      </td>
                      <td className={tdClass}>
                        <SnapshotDetails
                          before={row.before}
                          after={row.after}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
