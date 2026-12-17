import { OverviewView } from '@/components/overview-view';
import { PageError } from '@/components/page-error';
import { loadOverviewData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function OverviewPage() {
  const admin = await requireAdminPage();
  const result = await loadOverviewData();
  if (!result.ok) {
    return (
      <PageError
        title="Overview unavailable"
        message="Could not load platform counts right now. Try again in a moment."
      />
    );
  }
  return (
    <OverviewView email={admin.email} role={admin.role} data={result.data} />
  );
}
