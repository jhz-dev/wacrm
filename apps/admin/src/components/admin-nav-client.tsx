'use client';

import { usePathname } from 'next/navigation';
import type { PlatformAdminRole } from '@/lib/auth/roles';
import { AdminNav } from './admin-nav';

export function AdminNavClient({
  email,
  role,
}: {
  email: string | null;
  role: PlatformAdminRole;
}) {
  const pathname = usePathname();
  return <AdminNav email={email} role={role} currentPath={pathname ?? '/'} />;
}
