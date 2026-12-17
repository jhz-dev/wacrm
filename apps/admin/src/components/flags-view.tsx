import Link from 'next/link';
import type { FlagsListData } from '@/lib/admin/queries';
import type { FeatureFlagRow } from '@/lib/admin/types';
import {
  ROLE_LABELS,
  canEditFlags,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { PageAlerts } from './page-alerts';
import {
  badgeClass,
  badgeEnabledClass,
  cardClass,
  emptyStateClass,
  inputClass,
  labelClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  roleNoteClass,
  secondaryButtonClass,
  sectionTitleClass,
  tableClass,
  tableWrapClass,
  tdClass,
  tdMutedClass,
  thClass,
  theadClass,
} from './styles';

export const FLAG_STATUS_FILTERS = ['all', 'active', 'archived'] as const;
export type FlagStatusFilter = (typeof FLAG_STATUS_FILTERS)[number];

export function parseFlagStatusFilter(
  value: string | null | undefined
): FlagStatusFilter {
  if (value === 'active' || value === 'archived') return value;
  return 'all';
}

export function filterFlags(
  flags: readonly FeatureFlagRow[],
  status: FlagStatusFilter,
  query: string
): FeatureFlagRow[] {
  const needle = query.trim().toLowerCase();
  return flags.filter((flag) => {
    if (status !== 'all' && flag.status !== status) return false;
    if (!needle) return true;
    return [flag.key, flag.name, flag.description ?? ''].some((value) =>
      value.toLowerCase().includes(needle)
    );
  });
}

function filterHref(status: FlagStatusFilter, query: string): string {
  const params = new URLSearchParams();
  if (status !== 'all') params.set('status', status);
  if (query.trim()) params.set('q', query.trim());
  const search = params.toString();
  return search ? `/flags?${search}` : '/flags';
}

export interface FlagsViewProps {
  role: PlatformAdminRole;
  email: string | null;
  data: FlagsListData;
  statusFilter: FlagStatusFilter;
  query: string;
  notice: string | null;
  error: string | null;
}

export function FlagsView({
  role,
  email,
  data,
  statusFilter,
  query,
  notice,
  error,
}: FlagsViewProps) {
  const canEdit = canEditFlags(role);
  const filtered = filterFlags(data.flags, statusFilter, query);
  const counts = {
    all: data.flags.length,
    active: data.flags.filter((flag) => flag.status === 'active').length,
    archived: data.flags.filter((flag) => flag.status === 'archived').length,
  };

  return (
    <div>
      <header>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className={pageTitleClass}>Feature flags</h1>
            <p className={pageLeadClass}>
              {email ?? 'Unknown user'} · {ROLE_LABELS[role]}. Review flag
              defaults and status, then open a flag to manage its targeting
              rules. Every change is audited.
            </p>
          </div>
          <Link href="/overrides" className={secondaryButtonClass}>
            Account overrides
          </Link>
        </div>
      </header>

      <PageAlerts notice={notice} error={error} />

      {!canEdit ? (
        <p className={`mt-5 ${roleNoteClass}`}>
          <span className="text-foreground font-medium">
            Read-only for your role.
          </span>{' '}
          {role === 'support'
            ? 'Support can manage account-scoped targeting rules and account overrides, but not flag defaults or status.'
            : 'Flag defaults and status can only be changed by superadmins.'}
        </p>
      ) : null}

      <section className="mt-8" aria-labelledby="flags-heading">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2 id="flags-heading" className={sectionTitleClass}>
              Flags{' '}
              <span className="text-muted-foreground font-normal tabular-nums">
                ({data.flags.length})
              </span>
            </h2>
            <p className="text-muted-foreground mt-1 text-sm">
              {filtered.length}{' '}
              {filtered.length === 1 ? 'flag shown' : 'flags shown'}
            </p>
          </div>
          <form
            method="get"
            action="/flags"
            className="flex flex-wrap items-end gap-2"
          >
            {statusFilter !== 'all' ? (
              <input type="hidden" name="status" value={statusFilter} />
            ) : null}
            <div className="w-56">
              <label htmlFor="flags-search" className={labelClass}>
                Search
              </label>
              <input
                id="flags-search"
                name="q"
                type="search"
                defaultValue={query}
                placeholder="Key, name or description"
                className={inputClass}
              />
            </div>
            <button type="submit" className={secondaryButtonClass}>
              Search
            </button>
          </form>
        </div>

        <nav
          aria-label="Filter flags by status"
          className="mt-5 flex flex-wrap items-center gap-1"
        >
          {FLAG_STATUS_FILTERS.map((status) => {
            const active = statusFilter === status;
            return (
              <Link
                key={status}
                href={filterHref(status, query)}
                aria-current={active ? 'true' : undefined}
                className={
                  active
                    ? 'bg-primary-soft text-foreground ring-primary/25 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium ring-1 ring-inset'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors'
                }
              >
                <span className="capitalize">{status}</span>
                <span className="text-muted-foreground text-xs tabular-nums">
                  {counts[status]}
                </span>
              </Link>
            );
          })}
        </nav>

        {data.flags.length === 0 ? (
          <div className={`mt-4 ${cardClass}`}>
            <p className={emptyStateClass}>
              No feature flags found. Flags are seeded by the feature-flags
              migrations and appear here once created.
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className={`mt-4 ${cardClass}`}>
            <p className={emptyStateClass}>
              No flags match these filters. Clear the search or choose another
              status.
            </p>
          </div>
        ) : (
          <div className={tableWrapClass}>
            <table className={tableClass}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>Flag</th>
                  <th className={thClass}>Default</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Rules</th>
                  <th className={thClass}>Updated (UTC)</th>
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {filtered.map((flag) => {
                  const href = `/flags/${encodeURIComponent(flag.key)}`;
                  const rulesCount = data.ruleCounts[flag.key] ?? 0;
                  return (
                    <tr
                      key={flag.key}
                      data-flag-key={flag.key}
                      className="hover:bg-card-2/40 transition-colors"
                    >
                      <td className={tdClass}>
                        <Link href={href} className="group block">
                          <span className="text-foreground font-medium underline-offset-4 group-hover:underline">
                            {flag.name}
                          </span>
                          <span className={`block ${monoClass}`}>
                            {flag.key}
                          </span>
                          {flag.description ? (
                            <span className="text-muted-foreground mt-1 block max-w-md text-xs">
                              {flag.description}
                            </span>
                          ) : null}
                        </Link>
                      </td>
                      <td className={tdClass}>
                        <span
                          className={
                            flag.default_enabled
                              ? badgeEnabledClass
                              : badgeClass
                          }
                        >
                          {flag.default_enabled ? 'On' : 'Off'}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <span
                          className={
                            flag.status === 'active'
                              ? badgeEnabledClass
                              : badgeClass
                          }
                        >
                          {flag.status}
                        </span>
                      </td>
                      <td className={`${tdClass} tabular-nums`}>
                        {rulesCount}
                      </td>
                      <td className={tdMutedClass}>{flag.updated_at}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
