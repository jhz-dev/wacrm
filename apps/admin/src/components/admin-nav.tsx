import Link from 'next/link';
import { ROLE_LABELS, type PlatformAdminRole } from '@/lib/auth/roles';

const NAV_LINKS = [
  { href: '/', label: 'Overview' },
  { href: '/flags', label: 'Flags' },
  { href: '/admins', label: 'Admins' },
  { href: '/audit', label: 'Audit' },
] as const;

function isActive(currentPath: string, href: string): boolean {
  if (href === '/') return currentPath === '/';
  return currentPath === href || currentPath.startsWith(`${href}/`);
}

export function AdminNav({
  email,
  role,
  currentPath,
}: {
  email: string | null;
  role: PlatformAdminRole;
  currentPath: string;
}) {
  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-6">
          <Link
            href="/"
            className="text-base font-semibold tracking-tight text-slate-900"
          >
            Chatteo Admin
          </Link>
          <nav
            aria-label="Admin navigation"
            className="flex items-center gap-1"
          >
            {NAV_LINKS.map((link) => {
              const active = isActive(currentPath, link.href);
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  aria-current={active ? 'page' : undefined}
                  className={
                    active
                      ? 'rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white'
                      : 'rounded-md px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }
                >
                  {link.label}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span
            className="max-w-[16rem] truncate text-slate-600"
            title={email ?? undefined}
          >
            {email ?? 'No email'}
          </span>
          <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
            {ROLE_LABELS[role]}
          </span>
          <form method="post" action="/api/auth/logout">
            <button
              type="submit"
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Sign out
            </button>
          </form>
        </div>
      </div>
    </header>
  );
}
