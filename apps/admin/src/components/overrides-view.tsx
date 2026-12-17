import Link from 'next/link';
import type { OverridesData } from '@/lib/admin/queries';
import type { OverrideRow } from '@/lib/admin/types';
import {
  canManageAccountOverrides,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { ConfirmButton } from './confirm-button';
import { PageAlerts } from './page-alerts';
import {
  badgeClass,
  badgeEnabledClass,
  buttonClass,
  cardPaddedClass,
  dangerButtonClass,
  emptyStateClass,
  fieldHintClass,
  formGridClass,
  inputClass,
  labelClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  roleNoteClass,
  secondaryButtonClass,
  sectionTitleClass,
  selectClass,
  tableClass,
  tableWrapClass,
  tdClass,
  thClass,
  theadClass,
} from './styles';

function BoolBadge({ value }: { value: boolean }) {
  return (
    <span className={value ? badgeEnabledClass : badgeClass}>
      {value ? 'Enabled' : 'Disabled'}
    </span>
  );
}

function OverrideRowView({
  override,
  canDelete,
}: {
  override: OverrideRow;
  canDelete: boolean;
}) {
  return (
    <tr data-override-id={override.id}>
      <td className={tdClass}>
        <span className={`${monoClass} block`}>{override.account_id}</span>
        <span className="mt-2 inline-flex">
          <span className={badgeClass}>{override.feature_key}</span>
        </span>
        <p className={`mt-1.5 ${monoClass}`}>
          id {override.id} · granted by {override.granted_by ?? '—'}
        </p>
      </td>
      <td className={tdClass}>
        <BoolBadge value={override.enabled} />
      </td>
      <td className={`${tdClass} tabular-nums`}>
        {override.limit_value !== null ? override.limit_value : '—'}
      </td>
      <td className={tdClass}>
        <p>{override.reason ?? '—'}</p>
        <p className="text-muted-foreground mt-1 text-xs">
          Expires:{' '}
          <span className="font-mono">{override.expires_at ?? 'never'}</span>
        </p>
      </td>
      {canDelete ? (
        <td className={tdClass}>
          <form method="post" action="/api/overrides/delete">
            <input type="hidden" name="override_id" value={override.id} />
            <ConfirmButton
              className={dangerButtonClass}
              message="Delete this account feature override? The account falls back to its plan entitlement."
            >
              Delete override
            </ConfirmButton>
          </form>
        </td>
      ) : null}
    </tr>
  );
}

export interface OverridesViewProps {
  role: PlatformAdminRole;
  email: string | null;
  data: OverridesData;
  notice: string | null;
  error: string | null;
}

export function OverridesView({
  role,
  data,
  notice,
  error,
}: OverridesViewProps) {
  const canManage = canManageAccountOverrides(role);

  return (
    <div>
      <header>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className={pageTitleClass}>Account feature overrides</h1>
            <p className={pageLeadClass}>
              Override plan entitlements for a single account. Every change is
              audited.
            </p>
          </div>
          <Link href="/flags" className={secondaryButtonClass}>
            Feature flags
          </Link>
        </div>
      </header>

      <PageAlerts notice={notice} error={error} />

      {!canManage ? (
        <p className={`mt-5 ${roleNoteClass}`}>
          <span className="text-foreground font-medium">
            Read-only for your role.
          </span>{' '}
          Your role has read-only access to account feature overrides.
        </p>
      ) : null}

      <section className="mt-8" aria-labelledby="overrides-heading">
        <h2 id="overrides-heading" className={sectionTitleClass}>
          Account feature overrides{' '}
          <span className="text-muted-foreground font-normal tabular-nums">
            ({data.overrides.length})
          </span>
        </h2>

        {data.overrides.length === 0 ? (
          <div className={`border-border bg-card mt-4 rounded-xl border`}>
            <p className={emptyStateClass}>
              No account feature overrides yet.{' '}
              {canManage
                ? 'Create one below to grant or deny a feature for a specific account.'
                : 'Overrides created by superadmins or support will appear here.'}
            </p>
          </div>
        ) : (
          <div className={tableWrapClass}>
            <table className={tableClass}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>Account / feature</th>
                  <th className={thClass}>State</th>
                  <th className={thClass}>Limit</th>
                  <th className={thClass}>Reason / expiry</th>
                  {canManage ? <th className={thClass}>Actions</th> : null}
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {data.overrides.map((override) => (
                  <OverrideRowView
                    key={override.id}
                    override={override}
                    canDelete={canManage}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {canManage ? (
          <div className={`mt-4 ${cardPaddedClass}`}>
            <h3 className="text-foreground text-base font-semibold">
              Create or update override
            </h3>
            <p className={`mt-1 ${fieldHintClass}`}>
              A live override takes precedence over the plan entitlement (
              {data.plans.length} plans configured). A false override denies the
              feature; an expired override is ignored.
            </p>
            <form
              method="post"
              action="/api/overrides/upsert"
              className={`mt-4 ${formGridClass}`}
            >
              <div>
                <label htmlFor="override-account-id" className={labelClass}>
                  Account id (UUID)
                </label>
                <input
                  id="override-account-id"
                  name="account_id"
                  type="text"
                  required
                  placeholder="00000000-0000-0000-0000-000000000000"
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="override-feature-key" className={labelClass}>
                  Feature
                </label>
                <select
                  id="override-feature-key"
                  name="feature_key"
                  required
                  className={selectClass}
                >
                  {data.features.map((feature) => (
                    <option key={feature.key} value={feature.key}>
                      {feature.key} — {feature.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="override-enabled" className={labelClass}>
                  Enabled
                </label>
                <select
                  id="override-enabled"
                  name="enabled"
                  defaultValue="true"
                  className={selectClass}
                >
                  <option value="true">Enabled</option>
                  <option value="false">Disabled</option>
                </select>
              </div>
              <div>
                <label htmlFor="override-limit" className={labelClass}>
                  Limit value (optional)
                </label>
                <input
                  id="override-limit"
                  name="limit_value"
                  type="number"
                  min={0}
                  step={1}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="override-reason" className={labelClass}>
                  Reason (optional, max 500)
                </label>
                <input
                  id="override-reason"
                  name="reason"
                  type="text"
                  maxLength={500}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="override-expires-at" className={labelClass}>
                  Expires at (ISO 8601, optional)
                </label>
                <input
                  id="override-expires-at"
                  name="expires_at"
                  type="text"
                  placeholder="2027-01-31T23:59:00Z"
                  className={inputClass}
                />
              </div>
              <div className="flex items-end">
                <button type="submit" className={buttonClass}>
                  Save override
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </section>
    </div>
  );
}
