import { FlagsView } from '@/components/flags-view';
import { PageError } from '@/components/page-error';
import {
  firstQueryValue,
  resolveError,
  resolveNotice,
} from '@/lib/admin/errors';
import { loadFlagsData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function FlagsPage({
  searchParams,
}: {
  searchParams: Promise<{
    notice?: string | string[] | undefined;
    error?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const result = await loadFlagsData();
  const params = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Flags unavailable"
        message="Could not load feature flags, rules and overrides right now. Try again in a moment."
      />
    );
  }

  return (
    <FlagsView
      role={admin.role}
      email={admin.email}
      data={result.data}
      notice={resolveNotice(firstQueryValue(params.notice))}
      error={resolveError(firstQueryValue(params.error))}
    />
  );
}
