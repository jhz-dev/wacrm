import Link from 'next/link';

import type { ReactNode } from 'react';

// ============================================================
// Marco común de las páginas legales públicas (/privacidad,
// /terminos, /eliminacion-datos). Mantiene la paleta fija de
// marketing — verde #065F46, ámbar #92400E, acento #D97706 — y
// enlaza entre los tres documentos sin duplicar el layout.
// ============================================================

export type LegalDocument = 'privacy' | 'terms' | 'deletion';

export interface LegalCommonLabels {
  updated: string;
  related: string;
  privacy: string;
  terms: string;
  deletion: string;
}

const LEGAL_DOCUMENTS: { key: LegalDocument; href: string }[] = [
  { key: 'privacy', href: '/privacidad' },
  { key: 'terms', href: '/terminos' },
  { key: 'deletion', href: '/eliminacion-datos' },
];

export function LegalLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className="font-medium text-[#92400E] underline decoration-[#065F46]/30 underline-offset-4 transition-colors hover:text-[#065F46]"
    >
      {children}
    </Link>
  );
}

export function LegalSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-8">
      <h2 className="text-xl font-bold tracking-tight text-[#065F46]">
        {title}
      </h2>
      {children}
    </section>
  );
}

export function LegalText({ children }: { children: ReactNode }) {
  return (
    <p className="mt-3 text-base leading-relaxed text-[#92400E]">
      {children}
    </p>
  );
}

export function LegalList({ items }: { items: string[] }) {
  return (
    <ul className="mt-3 list-disc space-y-2 pl-5 text-base leading-relaxed text-[#92400E]">
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

export function LegalPage({
  title,
  current,
  labels,
  children,
}: {
  title: string;
  current: LegalDocument;
  labels: LegalCommonLabels;
  children: ReactNode;
}) {
  const related = LEGAL_DOCUMENTS.filter((doc) => doc.key !== current);

  return (
    <article className="px-4 py-14 sm:px-6 sm:py-20">
      <div className="mx-auto max-w-3xl">
        <h1 className="text-balance text-3xl font-extrabold tracking-tight text-[#065F46] sm:text-4xl">
          {title}
        </h1>
        <p className="mt-3 text-sm font-medium text-[#92400E]/80">
          {labels.updated}
        </p>
        <div>{children}</div>
        <nav
          aria-label={labels.related}
          className="mt-12 border-t border-[#065F46]/15 pt-6"
        >
          <p className="text-sm font-semibold text-[#065F46]">
            {labels.related}
          </p>
          <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
            {related.map((doc) => (
              <li key={doc.key}>
                <LegalLink href={doc.href}>{labels[doc.key]}</LegalLink>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </article>
  );
}
