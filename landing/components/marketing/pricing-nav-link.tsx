'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

// ============================================================
// Link "Precios" del header — client component mínimo para marcar
// aria-current="page" cuando el pathname es /pricing. El resto del
// shell sigue siendo server component.
// ============================================================

export function PricingNavLink({ label }: { label: string }) {
  const pathname = usePathname();
  const active = pathname === '/pricing';

  return (
    <Link
      href="/pricing"
      aria-current={active ? 'page' : undefined}
      className={`inline-flex min-h-11 items-center whitespace-nowrap rounded-md px-1.5 text-xs font-medium transition-colors hover:text-[#065F46] sm:px-3 sm:text-sm ${
        active ? 'text-[#065F46] underline underline-offset-4' : 'text-[#92400E]'
      }`}
    >
      {label}
    </Link>
  );
}
