import { AuditView, parseAuditSource } from '@/components/audit-view';
import { PageError } from '@/components/page-error';
import { firstQueryValue } from '@/lib/admin/errors';
import { loadAuditData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{
    source?: string | string[] | undefined;
  }>;
}) {
  const admin = await requireAdminPage();
  const result = await loadAuditData();
  const params = await searchParams;

  if (!result.ok) {
    return (
      <PageError
        title="Audit unavailable"
        message="Could not load the audit trail right now. Try again in a moment."
        backHref="/audit"
        backLabel="Try again"
      />
    );
  }
  return (
    <AuditView
      role={admin.role}
      email={admin.email}
      adminAudit={result.data.adminAudit}
      featureFlagAudit={result.data.featureFlagAudit}
      source={parseAuditSource(firstQueryValue(params.source))}
    />
  );
}
