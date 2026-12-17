import Link from 'next/link';
import type { FlagDetailData } from '@/lib/admin/queries';
import type { RuleRow } from '@/lib/admin/types';
import {
  RULE_SUBJECT_TYPES,
  canEditFlags,
  canManageRuleSubject,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { ConfirmButton } from './confirm-button';
import { PageAlerts } from './page-alerts';
import {
  backLinkClass,
  badgeClass,
  badgeEnabledClass,
  buttonClass,
  cardClass,
  cardPaddedClass,
  dangerButtonClass,
  emptyStateClass,
  fieldHintClass,
  formGridClass,
  inputClass,
  labelClass,
  linkClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  roleNoteClass,
  sectionHeaderClass,
  sectionTitleClass,
  selectClass,
} from './styles';

function BoolBadge({ value }: { value: boolean }) {
  return (
    <span className={value ? badgeEnabledClass : badgeClass}>
      {value ? 'Enabled' : 'Disabled'}
    </span>
  );
}

function RuleItem({ rule, canDelete }: { rule: RuleRow; canDelete: boolean }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-4 px-5 py-4">
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <BoolBadge value={rule.enabled} />
          <span className={badgeClass}>{rule.subject_type}</span>
          {rule.subject_id ? (
            <span className={monoClass}>{rule.subject_id}</span>
          ) : null}
          <span className="text-muted-foreground text-xs tabular-nums">
            priority {rule.priority}
          </span>
          {rule.rollout_percentage !== null ? (
            <span className="text-muted-foreground text-xs tabular-nums">
              rollout {rule.rollout_percentage}%
            </span>
          ) : null}
        </div>
        <p className="text-muted-foreground mt-1.5 text-xs">
          Window: <span className="font-mono">{rule.starts_at ?? '—'}</span> to{' '}
          <span className="font-mono">{rule.ends_at ?? '—'}</span> · Created{' '}
          <span className="font-mono">{rule.created_at}</span>
        </p>
        <p className={`mt-1 ${monoClass}`}>id {rule.id}</p>
      </div>
      {canDelete ? (
        <form method="post" action="/api/flags/rules/delete">
          <input type="hidden" name="rule_id" value={rule.id} />
          <input type="hidden" name="flag_key" value={rule.flag_key} />
          <ConfirmButton
            className={dangerButtonClass}
            message="Delete this targeting rule? This cannot be undone."
          >
            Delete rule
          </ConfirmButton>
        </form>
      ) : null}
    </li>
  );
}

export interface FlagDetailViewProps {
  role: PlatformAdminRole;
  email: string | null;
  data: FlagDetailData;
  notice: string | null;
  error: string | null;
}

export function FlagDetailView({
  role,
  data,
  notice,
  error,
}: FlagDetailViewProps) {
  const { flag, rules, plans } = data;
  const canEdit = canEditFlags(role);
  const allowedSubjects = RULE_SUBJECT_TYPES.filter((subject) =>
    canManageRuleSubject(role, subject)
  );
  const canCreateRule = allowedSubjects.length > 0;

  return (
    <div>
      <nav
        aria-label="Breadcrumb"
        className="text-muted-foreground flex items-center gap-2 text-sm"
      >
        <Link href="/flags" className={backLinkClass}>
          Flags
        </Link>
        <span aria-hidden="true">/</span>
        <span className="text-foreground truncate">{flag.key}</span>
      </nav>

      <header className="mt-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className={pageTitleClass}>{flag.name}</h1>
            <p className={`mt-1 ${monoClass}`}>{flag.key}</p>
            {flag.description ? (
              <p className={`${pageLeadClass} mt-2`}>{flag.description}</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={flag.default_enabled ? badgeEnabledClass : badgeClass}
            >
              Default: {flag.default_enabled ? 'on' : 'off'}
            </span>
            <span
              className={
                flag.status === 'active' ? badgeEnabledClass : badgeClass
              }
            >
              Status: {flag.status}
            </span>
            <span className={badgeClass}>
              {rules.length} {rules.length === 1 ? 'rule' : 'rules'}
            </span>
          </div>
        </div>
        <p className="text-muted-foreground mt-2 text-xs">
          Updated <span className="font-mono">{flag.updated_at}</span>
        </p>
      </header>

      <PageAlerts notice={notice} error={error} />

      {!canEdit ? (
        <p className={`mt-5 ${roleNoteClass}`}>
          {role === 'support' ? (
            <>
              <span className="text-foreground font-medium">
                Flag defaults and status are read-only for your role.
              </span>{' '}
              Support can create and delete account-scoped targeting rules.
            </>
          ) : (
            <>
              <span className="text-foreground font-medium">
                Read-only for your role.
              </span>{' '}
              Flag settings and targeting rules can only be changed by
              superadmins.
            </>
          )}
        </p>
      ) : null}

      {canEdit ? (
        <section className="mt-8" aria-labelledby="flag-settings-heading">
          <h2 id="flag-settings-heading" className={sectionTitleClass}>
            Flag settings
          </h2>
          <div className={`mt-4 ${cardPaddedClass}`}>
            <form
              method="post"
              action="/api/flags/update"
              className="flex flex-wrap items-end gap-4"
            >
              <input type="hidden" name="key" value={flag.key} />
              <div>
                <label htmlFor="flag-default" className={labelClass}>
                  Default
                </label>
                <select
                  id="flag-default"
                  name="default_enabled"
                  defaultValue={flag.default_enabled ? 'true' : 'false'}
                  className={selectClass}
                >
                  <option value="true">Enabled</option>
                  <option value="false">Disabled</option>
                </select>
              </div>
              <div>
                <label htmlFor="flag-status" className={labelClass}>
                  Status
                </label>
                <select
                  id="flag-status"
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
            <p className={`mt-3 ${fieldHintClass}`}>
              Default and status changes apply when no targeting rule matches.
              Use archived to retire a flag without deleting its rules.
            </p>
          </div>
        </section>
      ) : null}

      <section className="mt-10" aria-labelledby="rules-heading">
        <div className={sectionHeaderClass}>
          <h2 id="rules-heading" className={sectionTitleClass}>
            Targeting rules{' '}
            <span className="text-muted-foreground font-normal tabular-nums">
              ({rules.length})
            </span>
          </h2>
          <Link href="/audit?source=flags" className={linkClass}>
            Flag audit log
          </Link>
        </div>

        <div className={`mt-4 ${cardClass}`}>
          {rules.length === 0 ? (
            <p className={emptyStateClass}>
              No targeting rules for this flag yet.{' '}
              {canCreateRule
                ? 'Create one below to override the default for a specific subject or rollout.'
                : 'Targeting rules created by superadmins or support will appear here.'}
            </p>
          ) : (
            <ul className="divide-border divide-y">
              {rules.map((rule) => (
                <RuleItem
                  key={rule.id}
                  rule={rule}
                  canDelete={canManageRuleSubject(role, rule.subject_type)}
                />
              ))}
            </ul>
          )}
        </div>

        {canCreateRule ? (
          <div className={`mt-4 ${cardPaddedClass}`}>
            <h3 className="text-foreground text-base font-semibold">
              Create targeting rule
            </h3>
            <p className={`mt-1 ${fieldHintClass}`}>
              Global and rollout rules must leave subject id empty. User and
              account subject ids are UUIDs; plan subject id is a plan id.
              {role === 'support'
                ? ' Support role can only create account rules.'
                : ''}
            </p>
            <form
              method="post"
              action="/api/flags/rules/create"
              className={`mt-4 ${formGridClass}`}
            >
              <input type="hidden" name="flag_key" value={flag.key} />
              <div>
                <span className={labelClass}>Flag</span>
                <p className="border-border bg-card-2 text-foreground mt-1 rounded-lg border px-3 py-2 font-mono text-sm">
                  {flag.key}
                </p>
                <p className={fieldHintClass}>Locked to this flag.</p>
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
                {plans.length > 0 ? (
                  <p className={fieldHintClass}>
                    Plans: {plans.map((plan) => plan.id).join(', ')}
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
    </div>
  );
}
