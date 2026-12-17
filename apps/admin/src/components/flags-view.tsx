import type { FlagsData } from '@/lib/admin/queries';
import type { FeatureFlagRow, OverrideRow, RuleRow } from '@/lib/admin/types';
import {
  RULE_SUBJECT_TYPES,
  canEditFlags,
  canManageAccountOverrides,
  canManageRuleSubject,
  ROLE_LABELS,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import {
  badgeClass,
  buttonClass,
  cardClass,
  dangerButtonClass,
  formGridClass,
  inputClass,
  labelClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  sectionTitleClass,
  selectClass,
} from './styles';

function fieldId(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function BoolBadge({ value }: { value: boolean }) {
  return (
    <span
      className={
        value
          ? 'inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-800'
          : 'inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600'
      }
    >
      {value ? 'Enabled' : 'Disabled'}
    </span>
  );
}

function FlagCard({
  flag,
  rulesCount,
  canEdit,
}: {
  flag: FeatureFlagRow;
  rulesCount: number;
  canEdit: boolean;
}) {
  const idPrefix = fieldId(flag.key);
  return (
    <article className={cardClass} data-flag-key={flag.key}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            {flag.name} <span className={`ml-1 ${monoClass}`}>{flag.key}</span>
          </h3>
          {flag.description ? (
            <p className="mt-1 text-sm text-slate-600">{flag.description}</p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={badgeClass}>
            Default: {flag.default_enabled ? 'on' : 'off'}
          </span>
          <span className={badgeClass}>Status: {flag.status}</span>
          <span className={badgeClass}>
            {rulesCount} {rulesCount === 1 ? 'rule' : 'rules'}
          </span>
        </div>
      </div>
      <p className="mt-2 text-xs text-slate-500">
        Updated <span className="font-mono">{flag.updated_at}</span>
      </p>

      {canEdit ? (
        <form
          method="post"
          action="/api/flags/update"
          className="mt-4 flex flex-wrap items-end gap-3"
        >
          <input type="hidden" name="key" value={flag.key} />
          <div>
            <label htmlFor={`${idPrefix}-default`} className={labelClass}>
              Default
            </label>
            <select
              id={`${idPrefix}-default`}
              name="default_enabled"
              defaultValue={flag.default_enabled ? 'true' : 'false'}
              className={selectClass}
            >
              <option value="true">Enabled</option>
              <option value="false">Disabled</option>
            </select>
          </div>
          <div>
            <label htmlFor={`${idPrefix}-status`} className={labelClass}>
              Status
            </label>
            <select
              id={`${idPrefix}-status`}
              name="status"
              defaultValue={flag.status}
              className={selectClass}
            >
              <option value="active">active</option>
              <option value="archived">archived</option>
            </select>
          </div>
          <button type="submit" className={buttonClass}>
            Save flag
          </button>
        </form>
      ) : (
        <p className="mt-3 text-xs text-slate-500">Read-only for your role.</p>
      )}
    </article>
  );
}

function RuleItem({ rule, canDelete }: { rule: RuleRow; canDelete: boolean }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 border-t border-slate-100 py-3 first:border-t-0">
      <div className="text-sm text-slate-700">
        <div className="flex flex-wrap items-center gap-2">
          <BoolBadge value={rule.enabled} />
          <span className={badgeClass}>{rule.subject_type}</span>
          {rule.subject_id ? (
            <span className={monoClass}>{rule.subject_id}</span>
          ) : null}
          <span className="text-xs text-slate-500">
            priority {rule.priority}
          </span>
          {rule.rollout_percentage !== null ? (
            <span className="text-xs text-slate-500">
              rollout {rule.rollout_percentage}%
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-slate-500">
          Window: {rule.starts_at ?? '—'} → {rule.ends_at ?? '—'} · Created{' '}
          <span className="font-mono">{rule.created_at}</span>
        </p>
        <p className={`mt-0.5 ${monoClass}`}>id {rule.id}</p>
      </div>
      {canDelete ? (
        <form method="post" action="/api/flags/rules/delete">
          <input type="hidden" name="rule_id" value={rule.id} />
          <button type="submit" className={dangerButtonClass}>
            Delete rule
          </button>
        </form>
      ) : null}
    </li>
  );
}

function OverrideItem({
  override,
  canDelete,
}: {
  override: OverrideRow;
  canDelete: boolean;
}) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 border-t border-slate-100 py-3 first:border-t-0">
      <div className="text-sm text-slate-700">
        <div className="flex flex-wrap items-center gap-2">
          <BoolBadge value={override.enabled} />
          <span className={badgeClass}>{override.feature_key}</span>
          {override.limit_value !== null ? (
            <span className="text-xs text-slate-500">
              limit {override.limit_value}
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs text-slate-600">
          Account <span className={monoClass}>{override.account_id}</span>
        </p>
        <p className="mt-0.5 text-xs text-slate-500">
          Reason: {override.reason ?? '—'} · Expires:{' '}
          {override.expires_at ?? 'never'}
        </p>
        <p className={`mt-0.5 ${monoClass}`}>
          id {override.id} · granted by {override.granted_by ?? '—'}
        </p>
      </div>
      {canDelete ? (
        <form method="post" action="/api/overrides/delete">
          <input type="hidden" name="override_id" value={override.id} />
          <button type="submit" className={dangerButtonClass}>
            Delete override
          </button>
        </form>
      ) : null}
    </li>
  );
}

export interface FlagsViewProps {
  role: PlatformAdminRole;
  email: string | null;
  data: FlagsData;
  notice: string | null;
  error: string | null;
}

export function FlagsView({
  role,
  email,
  data,
  notice,
  error,
}: FlagsViewProps) {
  const canEdit = canEditFlags(role);
  const canOverride = canManageAccountOverrides(role);
  const allowedSubjects = RULE_SUBJECT_TYPES.filter((subject) =>
    canManageRuleSubject(role, subject)
  );
  const canCreateRule = allowedSubjects.length > 0;

  const rulesByFlag = new Map<string, RuleRow[]>();
  for (const rule of data.rules) {
    const list = rulesByFlag.get(rule.flag_key) ?? [];
    list.push(rule);
    rulesByFlag.set(rule.flag_key, list);
  }

  return (
    <div>
      <h1 className={pageTitleClass}>Feature flags</h1>
      <p className={pageLeadClass}>
        {email ?? 'Unknown user'} · {ROLE_LABELS[role]}. Manage flag defaults,
        targeting rules and account feature overrides. Every change is audited.
      </p>

      {notice ? (
        <div
          role="status"
          className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900"
        >
          {notice}
        </div>
      ) : null}
      {error ? (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900"
        >
          {error}
        </div>
      ) : null}

      <section className="mt-8" aria-labelledby="flags-heading">
        <h2 id="flags-heading" className={sectionTitleClass}>
          Flags ({data.flags.length})
        </h2>
        <div className="mt-3 grid gap-4">
          {data.flags.length === 0 ? (
            <p className={cardClass}>No feature flags found.</p>
          ) : (
            data.flags.map((flag) => (
              <FlagCard
                key={flag.key}
                flag={flag}
                rulesCount={rulesByFlag.get(flag.key)?.length ?? 0}
                canEdit={canEdit}
              />
            ))
          )}
        </div>
      </section>

      <section className="mt-10" aria-labelledby="rules-heading">
        <h2 id="rules-heading" className={sectionTitleClass}>
          Targeting rules ({data.rules.length})
        </h2>
        <div className={`mt-3 ${cardClass}`}>
          {data.flags.length === 0 ? (
            <p className="text-sm text-slate-600">No flags available.</p>
          ) : (
            data.flags.map((flag) => {
              const flagRules = rulesByFlag.get(flag.key) ?? [];
              return (
                <div key={flag.key} className="mb-4 last:mb-0">
                  <h3 className="text-sm font-semibold text-slate-900">
                    {flag.key}{' '}
                    <span className="font-normal text-slate-500">
                      ({flagRules.length})
                    </span>
                  </h3>
                  {flagRules.length === 0 ? (
                    <p className="mt-1 text-sm text-slate-500">
                      No rules for this flag.
                    </p>
                  ) : (
                    <ul className="mt-2">
                      {flagRules.map((rule) => (
                        <RuleItem
                          key={rule.id}
                          rule={rule}
                          canDelete={canManageRuleSubject(
                            role,
                            rule.subject_type
                          )}
                        />
                      ))}
                    </ul>
                  )}
                </div>
              );
            })
          )}
        </div>

        {canCreateRule ? (
          <div className={`mt-4 ${cardClass}`}>
            <h3 className="text-base font-semibold text-slate-900">
              Create targeting rule
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              Global and rollout rules must leave subject id empty. User and
              account subject ids are UUIDs; plan subject id is a plan id.
              {role === 'support'
                ? ' Support role can only create account rules.'
                : ''}
            </p>
            <form
              method="post"
              action="/api/flags/rules/create"
              className={`mt-3 ${formGridClass}`}
            >
              <div>
                <label htmlFor="rule-flag-key" className={labelClass}>
                  Flag
                </label>
                <select
                  id="rule-flag-key"
                  name="flag_key"
                  required
                  className={selectClass}
                >
                  {data.flags.map((flag) => (
                    <option key={flag.key} value={flag.key}>
                      {flag.key}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="rule-subject-type" className={labelClass}>
                  Subject type
                </label>
                <select
                  id="rule-subject-type"
                  name="subject_type"
                  required
                  className={selectClass}
                >
                  {allowedSubjects.map((subject) => (
                    <option key={subject} value={subject}>
                      {subject}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="rule-subject-id" className={labelClass}>
                  Subject id
                </label>
                <input
                  id="rule-subject-id"
                  name="subject_id"
                  type="text"
                  placeholder="UUID for user/account, plan id for plan"
                  className={inputClass}
                />
                {data.plans.length > 0 ? (
                  <p className="mt-1 text-xs text-slate-500">
                    Plans: {data.plans.map((plan) => plan.id).join(', ')}
                  </p>
                ) : null}
              </div>
              <div>
                <label htmlFor="rule-enabled" className={labelClass}>
                  Enabled
                </label>
                <select
                  id="rule-enabled"
                  name="enabled"
                  defaultValue="true"
                  className={selectClass}
                >
                  <option value="true">Enabled</option>
                  <option value="false">Disabled</option>
                </select>
              </div>
              <div>
                <label htmlFor="rule-priority" className={labelClass}>
                  Priority
                </label>
                <input
                  id="rule-priority"
                  name="priority"
                  type="number"
                  step={1}
                  defaultValue={0}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="rule-rollout" className={labelClass}>
                  Rollout % (rollout rules only)
                </label>
                <input
                  id="rule-rollout"
                  name="rollout_percentage"
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="rule-starts-at" className={labelClass}>
                  Starts at (ISO 8601, optional)
                </label>
                <input
                  id="rule-starts-at"
                  name="starts_at"
                  type="text"
                  placeholder="2026-12-31T23:59:00Z"
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="rule-ends-at" className={labelClass}>
                  Ends at (ISO 8601, optional)
                </label>
                <input
                  id="rule-ends-at"
                  name="ends_at"
                  type="text"
                  placeholder="2027-01-31T23:59:00Z"
                  className={inputClass}
                />
              </div>
              <div className="flex items-end">
                <button type="submit" className={buttonClass}>
                  Create rule
                </button>
              </div>
            </form>
          </div>
        ) : null}
      </section>

      <section className="mt-10" aria-labelledby="overrides-heading">
        <h2 id="overrides-heading" className={sectionTitleClass}>
          Account feature overrides ({data.overrides.length})
        </h2>
        <div className={`mt-3 ${cardClass}`}>
          {data.overrides.length === 0 ? (
            <p className="text-sm text-slate-600">
              No account feature overrides yet.
            </p>
          ) : (
            <ul>
              {data.overrides.map((override) => (
                <OverrideItem
                  key={override.id}
                  override={override}
                  canDelete={canOverride}
                />
              ))}
            </ul>
          )}
        </div>

        {canOverride ? (
          <div className={`mt-4 ${cardClass}`}>
            <h3 className="text-base font-semibold text-slate-900">
              Create or update override
            </h3>
            <p className="mt-1 text-xs text-slate-500">
              A live override takes precedence over the plan entitlement. A
              false override denies the feature; an expired override is ignored.
            </p>
            <form
              method="post"
              action="/api/overrides/upsert"
              className={`mt-3 ${formGridClass}`}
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
        ) : (
          <p className="mt-3 text-xs text-slate-500">
            Your role has read-only access to flags, rules and overrides.
          </p>
        )}
      </section>
    </div>
  );
}
