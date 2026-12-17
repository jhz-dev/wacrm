import {
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  PLATFORM_ADMIN_ROLES,
  canManageAdmins,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { isLastSuperadmin } from '@/lib/admin/last-superadmin';
import type { PlatformAdminWithEmail } from '@/lib/admin/types';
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
  inlineCodeClass,
  labelClass,
  monoClass,
  pageLeadClass,
  pageTitleClass,
  secondaryButtonClass,
  sectionTitleClass,
  selectClass,
  tableClass,
  tableWrapClass,
  tdClass,
  tdMutedClass,
  thClass,
  theadClass,
} from './styles';

export interface AdminsViewProps {
  role: PlatformAdminRole;
  email: string | null;
  admins: PlatformAdminWithEmail[];
  superadminCount: number;
  notice: string | null;
  error: string | null;
}

export function AdminsView({
  role,
  admins,
  superadminCount,
  notice,
  error,
}: AdminsViewProps) {
  const canManage = canManageAdmins(role);

  return (
    <div>
      <header>
        <h1 className={pageTitleClass}>Platform admins</h1>
        <p className={pageLeadClass}>
          Platform admins are Supabase Auth users allow-listed in{' '}
          <code className={inlineCodeClass}>platform_admins</code>. Tenant roles
          never grant admin access.
        </p>
      </header>

      <PageAlerts notice={notice} error={error} />

      <p className="text-muted-foreground mt-4 text-xs leading-5">
        {ROLE_DESCRIPTIONS[role]}
      </p>

      <section className="mt-8" aria-labelledby="admins-heading">
        <h2 id="admins-heading" className={sectionTitleClass}>
          Admins{' '}
          <span className="text-muted-foreground font-normal tabular-nums">
            ({admins.length}, {superadminCount}{' '}
            {superadminCount === 1 ? 'superadmin' : 'superadmins'})
          </span>
        </h2>

        {admins.length === 0 ? (
          <div className="border-border bg-card mt-4 rounded-xl border">
            <p className={emptyStateClass}>
              No platform admins yet. Add a Supabase Auth user by email to
              allow-list them for the console.
            </p>
          </div>
        ) : (
          <div className={tableWrapClass}>
            <table className={tableClass}>
              <thead className={theadClass}>
                <tr>
                  <th className={thClass}>Admin</th>
                  <th className={thClass}>Role</th>
                  <th className={thClass}>Notes</th>
                  <th className={thClass}>Updated (UTC)</th>
                  {canManage ? <th className={thClass}>Actions</th> : null}
                </tr>
              </thead>
              <tbody className="divide-border divide-y">
                {admins.map((admin) => {
                  const lastSuperadmin = isLastSuperadmin(
                    admins,
                    admin.user_id
                  );
                  const idPrefix = admin.user_id.slice(0, 8);
                  return (
                    <tr key={admin.user_id} data-admin-id={admin.user_id}>
                      <td className={tdClass}>
                        <span className="text-foreground font-medium">
                          {admin.email ?? '(email unavailable)'}
                        </span>
                        <span className={`mt-1 block ${monoClass}`}>
                          {admin.user_id}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <span
                          className={
                            admin.role === 'superadmin'
                              ? badgeEnabledClass
                              : badgeClass
                          }
                        >
                          {ROLE_LABELS[admin.role]}
                        </span>
                      </td>
                      <td className={`${tdClass} text-muted-foreground`}>
                        {admin.notes ?? '—'}
                      </td>
                      <td className={tdMutedClass}>{admin.updated_at}</td>
                      {canManage ? (
                        <td className={tdClass}>
                          {lastSuperadmin ? (
                            <p className="text-status-warning text-xs leading-5">
                              Last superadmin — cannot be removed or demoted.
                            </p>
                          ) : (
                            <div className="flex flex-col gap-2">
                              <form
                                method="post"
                                action="/api/admins/update"
                                className="flex flex-wrap items-end gap-2"
                              >
                                <input
                                  type="hidden"
                                  name="user_id"
                                  value={admin.user_id}
                                />
                                <div>
                                  <label
                                    htmlFor={`admin-role-${idPrefix}`}
                                    className="text-muted-foreground block text-xs font-medium"
                                  >
                                    Role
                                  </label>
                                  <select
                                    id={`admin-role-${idPrefix}`}
                                    name="role"
                                    defaultValue={admin.role}
                                    className={`${selectClass} w-32`}
                                  >
                                    {PLATFORM_ADMIN_ROLES.map((option) => (
                                      <option key={option} value={option}>
                                        {option}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label
                                    htmlFor={`admin-notes-${idPrefix}`}
                                    className="text-muted-foreground block text-xs font-medium"
                                  >
                                    Notes
                                  </label>
                                  <input
                                    id={`admin-notes-${idPrefix}`}
                                    name="notes"
                                    type="text"
                                    maxLength={500}
                                    defaultValue={admin.notes ?? ''}
                                    className={`${inputClass} w-44`}
                                  />
                                </div>
                                <button
                                  type="submit"
                                  className={secondaryButtonClass}
                                >
                                  Update
                                </button>
                              </form>
                              <form method="post" action="/api/admins/remove">
                                <input
                                  type="hidden"
                                  name="user_id"
                                  value={admin.user_id}
                                />
                                <ConfirmButton
                                  className={dangerButtonClass}
                                  message="Remove this platform admin? They will lose access to the admin console."
                                >
                                  Remove admin
                                </ConfirmButton>
                              </form>
                            </div>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!canManage ? (
          <p className="text-muted-foreground mt-3 text-sm">
            Only superadmins can add, update, or remove platform admins.
          </p>
        ) : null}
      </section>

      {canManage ? (
        <section className="mt-10" aria-labelledby="add-admin-heading">
          <h2 id="add-admin-heading" className={sectionTitleClass}>
            Add platform admin
          </h2>
          <div className={`mt-4 ${cardPaddedClass}`}>
            <p className={fieldHintClass}>
              The email must match an existing Supabase Auth user exactly. Ask
              the person to sign up in the CRM first if they do not have an
              account yet.
            </p>
            <form
              method="post"
              action="/api/admins/add"
              className={`mt-4 ${formGridClass}`}
            >
              <div>
                <label htmlFor="add-admin-email" className={labelClass}>
                  Email
                </label>
                <input
                  id="add-admin-email"
                  name="email"
                  type="email"
                  required
                  autoComplete="off"
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor="add-admin-role" className={labelClass}>
                  Role
                </label>
                <select
                  id="add-admin-role"
                  name="role"
                  required
                  defaultValue="viewer"
                  className={selectClass}
                >
                  {PLATFORM_ADMIN_ROLES.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="add-admin-notes" className={labelClass}>
                  Notes (optional, max 500)
                </label>
                <input
                  id="add-admin-notes"
                  name="notes"
                  type="text"
                  maxLength={500}
                  className={inputClass}
                />
              </div>
              <div className="flex items-end">
                <button type="submit" className={buttonClass}>
                  Add platform admin
                </button>
              </div>
            </form>
          </div>
        </section>
      ) : null}
    </div>
  );
}
