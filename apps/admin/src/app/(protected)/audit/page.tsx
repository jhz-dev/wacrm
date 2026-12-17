import { AuditView } from '@/components/audit-view';
import { PageError } from '@/components/page-error';
import { loadAuditData } from '@/lib/admin/queries';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function AuditPage() {
  const admin = await requireAdminPage();
  const result = await loadAuditData();
  if (!result.ok) {
    return (
      <PageError
        title="Audit unavailable"
        message="Could not load the audit trail right now. Try again in a moment."
      />
    );
  }
  return (
    <AuditView
      role={admin.role}
      email={admin.email}
      adminAudit={result.data.adminAudit}
      featureFlagAudit={result.data.featureFlagAudit}
    />
  );
}
