import { OverridesView } from '@/components/overrides-view';
import { PageError } from '@/components/page-error';
import {
  firstQueryValue,
  resolveError,
  resolveNotice,
} from '@/lib/admin/errors';
import { loadOverridesData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function OverridesPage({
  searchParams,
}: {
  searchParams: Promise<{
    notice?: string | string[] | undefined;
    error?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const result = await loadOverridesData();
  const params = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Overrides unavailable"
        message="Could not load account feature overrides right now. Try again in a moment."
        backHref="/overrides"
        backLabel="Try again"
      />
    );
  }

  return (
    <OverridesView
      role={admin.role}
      email={admin.email}
      data={result.data}
      notice={resolveNotice(firstQueryValue(params.notice))}
      error={resolveError(firstQueryValue(params.error))}
    />
  );
}
