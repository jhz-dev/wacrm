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
    <div className="bg-background text-foreground min-h-screen lg:flex">
      <AdminNavClient email={admin.email} role={admin.role} />
      <main className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 lg:px-8 lg:py-10">
          {children}
        </div>
      </main>
    </div>
  );
}
