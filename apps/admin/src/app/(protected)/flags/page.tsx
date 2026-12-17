import { FlagsView, parseFlagStatusFilter } from '@/components/flags-view';
import { PageError } from '@/components/page-error';
import {
  firstQueryValue,
  resolveError,
  resolveNotice,
} from '@/lib/admin/errors';
import { loadFlagsListData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function FlagsPage({
  searchParams,
}: {
  searchParams: Promise<{
    notice?: string | string[] | undefined;
    error?: string | string[] | undefined;
    status?: string | string[] | undefined;
    q?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const result = await loadFlagsListData();
  const params = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Flags unavailable"
        message="Could not load feature flags right now. Try again in a moment."
        backHref="/flags"
        backLabel="Try again"
      />
    );
  }

  const query = (firstQueryValue(params.q) ?? '').trim().slice(0, 100);

  return (
    <FlagsView
      role={admin.role}
      email={admin.email}
      data={result.data}
      statusFilter={parseFlagStatusFilter(firstQueryValue(params.status))}
      query={query}
      notice={resolveNotice(firstQueryValue(params.notice))}
      error={resolveError(firstQueryValue(params.error))}
    />
  );
}
