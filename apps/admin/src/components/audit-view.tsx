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
  cardClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  sectionTitleClass,
  tableClass,
  tdClass,
  thClass,
} from './styles';

function SnapshotDetails({
  before,
  after,
}: {
  before: unknown;
  after: unknown;
}) {
  return (
    <details>
      <summary className="cursor-pointer text-xs font-medium text-slate-600">
        Snapshot
      </summary>
      <div className="mt-2 grid gap-2">
        <div>
          <p className="text-xs font-semibold text-slate-500">Before</p>
          <pre className="mt-1 max-h-64 overflow-auto rounded bg-slate-950 p-2 text-xs text-slate-100">
            {formatAuditJson(before)}
          </pre>
        </div>
        <div>
          <p className="text-xs font-semibold text-slate-500">After</p>
          <pre className="mt-1 max-h-64 overflow-auto rounded bg-slate-950 p-2 text-xs text-slate-100">
            {formatAuditJson(after)}
          </pre>
        </div>
      </div>
    </details>
  );
}

export interface AuditViewProps {
  role: PlatformAdminRole;
  email: string | null;
  adminAudit: AdminAuditRecord[];
  featureFlagAudit: FeatureFlagAuditRecord[];
}

export function AuditView({
  role,
  email,
  adminAudit,
  featureFlagAudit,
}: AuditViewProps) {
  return (
    <div>
      <h1 className={pageTitleClass}>Audit</h1>
      <p className={pageLeadClass}>
        {email ?? 'Unknown user'} · {ROLE_LABELS[role]}. Read-only audit trail,
        newest first. No secrets are stored or displayed here.
      </p>

      <section className="mt-8" aria-labelledby="admin-audit-heading">
        <h2 id="admin-audit-heading" className={sectionTitleClass}>
          Admin actions ({adminAudit.length})
        </h2>
        <div className={`mt-3 overflow-x-auto ${cardClass}`}>
          {adminAudit.length === 0 ? (
            <p className="text-sm text-slate-600">
              No admin audit entries yet.
            </p>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Time (UTC)</th>
                  <th className={thClass}>Actor</th>
                  <th className={thClass}>Action</th>
                  <th className={thClass}>Entity</th>
                  <th className={thClass}>Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {adminAudit.map((row) => (
                  <tr key={row.id}>
                    <td
                      className={`${tdClass} font-mono text-xs whitespace-nowrap`}
                    >
                      {row.created_at}
                    </td>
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
                      <span className={`ml-2 ${monoClass}`}>{row.action}</span>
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
                      <SnapshotDetails before={row.before} after={row.after} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="mt-10" aria-labelledby="flag-audit-heading">
        <h2 id="flag-audit-heading" className={sectionTitleClass}>
          Feature flag ledger ({featureFlagAudit.length})
        </h2>
        <div className={`mt-3 overflow-x-auto ${cardClass}`}>
          {featureFlagAudit.length === 0 ? (
            <p className="text-sm text-slate-600">
              No feature flag audit entries yet.
            </p>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Time (UTC)</th>
                  <th className={thClass}>Action</th>
                  <th className={thClass}>Entity</th>
                  <th className={thClass}>Actor</th>
                  <th className={thClass}>Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {featureFlagAudit.map((row) => (
                  <tr key={row.id}>
                    <td
                      className={`${tdClass} font-mono text-xs whitespace-nowrap`}
                    >
                      {row.created_at}
                    </td>
                    <td className={tdClass}>
                      <span className={badgeClass}>
                        {formatAuditAction(row.action)}
                      </span>
                      <span className={`ml-2 ${monoClass}`}>{row.action}</span>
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
                      <SnapshotDetails before={row.before} after={row.after} />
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
