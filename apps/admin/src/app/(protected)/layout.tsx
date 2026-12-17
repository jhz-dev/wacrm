import type { ReactNode } from 'react';
import { AdminNavClient } from '@/components/admin-nav-client';
import { requireAdminPage } from '@/lib/auth/guard';

export default async function ProtectedLayout({
  children,
}: {
  children: ReactNode;
}) {
  const admin = await requireAdminPage();
  return (
    <div className="min-h-screen bg-slate-50">
      <AdminNavClient email={admin.email} role={admin.role} />
      <main className="mx-auto w-full max-w-6xl px-4 py-8">{children}</main>
    </div>
  );
}
