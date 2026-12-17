import { FlagDetailView } from '@/components/flag-detail-view';
import { PageError } from '@/components/page-error';
import {
  firstQueryValue,
  resolveError,
  resolveNotice,
} from '@/lib/admin/errors';
import { loadFlagDetailData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function FlagDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<{
    notice?: string | string[] | undefined;
    error?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const { key } = await params;
  const result = await loadFlagDetailData(key);
  const query = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Flag unavailable"
        message="Could not load this feature flag right now. Try again in a moment."
        backHref="/flags"
        backLabel="Back to flags"
      />
    );
  }

  if (result.data === null) {
    return (
      <PageError
        title="Flag not found"
        message="No feature flag exists with that key. It may have been removed or the link may be wrong."
        backHref="/flags"
        backLabel="Back to flags"
      />
    );
  }

  return (
    <FlagDetailView
      role={admin.role}
      email={admin.email}
      data={result.data}
      notice={resolveNotice(firstQueryValue(query.notice))}
      error={resolveError(firstQueryValue(query.error))}
    />
  );
}
