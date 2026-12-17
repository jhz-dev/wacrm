import { AdminsView } from '@/components/admins-view';
import { PageError } from '@/components/page-error';
import {
  firstQueryValue,
  resolveError,
  resolveNotice,
} from '@/lib/admin/errors';
import { loadAdminsData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function AdminsPage({
  searchParams,
}: {
  searchParams: Promise<{
    notice?: string | string[] | undefined;
    error?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const result = await loadAdminsData();
  const params = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Admins unavailable"
        message="Could not load platform admins right now. Try again in a moment."
      />
    );
  }

  return (
    <AdminsView
      role={admin.role}
      email={admin.email}
      admins={result.data.admins}
      superadminCount={result.data.superadminCount}
      notice={resolveNotice(firstQueryValue(params.notice))}
      error={resolveError(firstQueryValue(params.error))}
    />
  );
}
