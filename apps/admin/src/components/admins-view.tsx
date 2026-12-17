import {
  ROLE_DESCRIPTIONS,
  ROLE_LABELS,
  PLATFORM_ADMIN_ROLES,
  canManageAdmins,
  type PlatformAdminRole,
} from '@/lib/auth/roles';
import { isLastSuperadmin } from '@/lib/admin/last-superadmin';
import type { PlatformAdminWithEmail } from '@/lib/admin/types';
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
  tableClass,
  tdClass,
  thClass,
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
  email,
  admins,
  superadminCount,
  notice,
  error,
}: AdminsViewProps) {
  const canManage = canManageAdmins(role);

  return (
    <div>
      <h1 className={pageTitleClass}>Platform admins</h1>
      <p className={pageLeadClass}>
        {email ?? 'Unknown user'} · {ROLE_LABELS[role]}. Platform admins are
        Supabase Auth users allow-listed in{' '}
        <code className={monoClass}>platform_admins</code>. Tenant roles never
        grant admin access.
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

      <p className="mt-4 text-xs text-slate-500">{ROLE_DESCRIPTIONS[role]}</p>

      <section className="mt-8" aria-labelledby="admins-heading">
        <h2 id="admins-heading" className={sectionTitleClass}>
          Admins ({admins.length}, {superadminCount}{' '}
          {superadminCount === 1 ? 'superadmin' : 'superadmins'})
        </h2>
        <div className={`mt-3 overflow-x-auto ${cardClass}`}>
          {admins.length === 0 ? (
            <p className="text-sm text-slate-600">No platform admins yet.</p>
          ) : (
            <table className={tableClass}>
              <thead>
                <tr>
                  <th className={thClass}>Email</th>
                  <th className={thClass}>Role</th>
                  <th className={thClass}>Notes</th>
                  <th className={thClass}>User id</th>
                  <th className={thClass}>Updated (UTC)</th>
                  {canManage ? <th className={thClass}>Actions</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {admins.map((admin) => {
                  const lastSuperadmin = isLastSuperadmin(
                    admins,
                    admin.user_id
                  );
                  const idPrefix = admin.user_id.slice(0, 8);
                  return (
                    <tr key={admin.user_id} data-admin-id={admin.user_id}>
                      <td className={tdClass}>
                        <span className="font-medium text-slate-900">
                          {admin.email ?? '(email unavailable)'}
                        </span>
                      </td>
                      <td className={tdClass}>
                        <span className={badgeClass}>
                          {ROLE_LABELS[admin.role]}
                        </span>
                      </td>
                      <td className={tdClass}>{admin.notes ?? '—'}</td>
                      <td className={`${tdClass} ${monoClass}`}>
                        {admin.user_id}
                      </td>
                      <td className={`${tdClass} font-mono text-xs`}>
                        {admin.updated_at}
                      </td>
                      {canManage ? (
                        <td className={tdClass}>
                          {lastSuperadmin ? (
                            <p className="text-xs text-amber-800">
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
                                    className={labelClass}
                                  >
                                    Role
                                  </label>
                                  <select
                                    id={`admin-role-${idPrefix}`}
                                    name="role"
                                    defaultValue={admin.role}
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
                                  <label
                                    htmlFor={`admin-notes-${idPrefix}`}
                                    className={labelClass}
                                  >
                                    Notes
                                  </label>
                                  <input
                                    id={`admin-notes-${idPrefix}`}
                                    name="notes"
                                    type="text"
                                    maxLength={500}
                                    defaultValue={admin.notes ?? ''}
                                    className={inputClass}
                                  />
                                </div>
                                <button type="submit" className={buttonClass}>
                                  Update
                                </button>
                              </form>
                              <form method="post" action="/api/admins/remove">
                                <input
                                  type="hidden"
                                  name="user_id"
                                  value={admin.user_id}
                                />
                                <button
                                  type="submit"
                                  className={dangerButtonClass}
                                >
                                  Remove admin
                                </button>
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
          )}
        </div>
        {!canManage ? (
          <p className="mt-3 text-sm text-slate-500">
            Only superadmins can add, update, or remove platform admins.
          </p>
        ) : null}
      </section>

      {canManage ? (
        <section className="mt-8" aria-labelledby="add-admin-heading">
          <h2 id="add-admin-heading" className={sectionTitleClass}>
            Add platform admin
          </h2>
          <div className={`mt-3 ${cardClass}`}>
            <p className="text-xs text-slate-500">
              The email must match an existing Supabase Auth user exactly. Ask
              the person to sign up in the CRM first if they do not have an
              account yet.
            </p>
            <form
              method="post"
              action="/api/admins/add"
              className={`mt-3 ${formGridClass}`}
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
