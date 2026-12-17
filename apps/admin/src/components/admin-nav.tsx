import Link from 'next/link';
import { ROLE_LABELS, type PlatformAdminRole } from '@/lib/auth/roles';
import { badgeClass, secondaryButtonClass } from './styles';

const NAV_LINKS = [
  { href: '/', label: 'Overview' },
  { href: '/flags', label: 'Flags' },
  { href: '/overrides', label: 'Overrides' },
  { href: '/admins', label: 'Admins' },
  { href: '/audit', label: 'Audit' },
] as const;

function isActive(currentPath: string, href: string): boolean {
  if (href === '/') return currentPath === '/';
  return currentPath === href || currentPath.startsWith(`${href}/`);
}

function navLinkClass(active: boolean): string {
  return active
    ? 'inline-flex items-center rounded-lg bg-primary-soft px-3 py-2 text-sm font-medium text-foreground ring-1 ring-primary/25 ring-inset'
    : 'inline-flex items-center rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground';
}

function Brand() {
  return (
    <Link
      href="/"
      className="text-foreground inline-flex items-baseline gap-2 text-base font-semibold tracking-tight"
    >
      <span>Chatteo</span>
      <span className="border-border bg-card-2 text-muted-foreground rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wider uppercase">
        Admin
      </span>
    </Link>
  );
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
    <>
      {/* Desktop sidebar */}
      <aside className="border-sidebar-border bg-sidebar hidden w-64 shrink-0 border-r lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col">
        <div className="px-5 py-5">
          <Brand />
        </div>
        <nav
          aria-label="Admin navigation"
          className="flex flex-1 flex-col gap-1 px-3 py-2"
        >
          {NAV_LINKS.map((link) => {
            const active = isActive(currentPath, link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? 'page' : undefined}
                className={navLinkClass(active)}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>
        <div className="border-sidebar-border border-t p-4">
          <p
            className="text-foreground truncate text-sm"
            title={email ?? undefined}
          >
            {email ?? 'No email'}
          </p>
          <p className="mt-2">
            <span className={badgeClass}>{ROLE_LABELS[role]}</span>
          </p>
          <form method="post" action="/api/auth/logout" className="mt-3">
            <button type="submit" className={`w-full ${secondaryButtonClass}`}>
              Sign out
            </button>
          </form>
        </div>
      </aside>

      {/* Mobile / tablet top bar */}
      <header className="border-sidebar-border bg-sidebar border-b lg:hidden">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <Brand />
          <form method="post" action="/api/auth/logout">
            <button
              type="submit"
              className="border-border bg-card-2 text-foreground hover:border-muted-foreground/30 hover:bg-muted focus-visible:outline-ring rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Sign out
            </button>
          </form>
        </div>
        <nav
          aria-label="Admin navigation"
          className="flex gap-1 overflow-x-auto px-3 pb-3"
        >
          {NAV_LINKS.map((link) => {
            const active = isActive(currentPath, link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                aria-current={active ? 'page' : undefined}
                className={`${navLinkClass(active)} shrink-0`}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>
        <div className="border-sidebar-border flex items-center gap-2 border-t px-4 py-2">
          <span
            className="text-muted-foreground min-w-0 flex-1 truncate text-xs"
            title={email ?? undefined}
          >
            {email ?? 'No email'}
          </span>
          <span className={badgeClass}>{ROLE_LABELS[role]}</span>
        </div>
      </header>
    </>
  );
}
