import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import {
  LegalList,
  LegalPage,
  LegalSection,
  LegalText,
} from '@/components/marketing/legal-page';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';

export const revalidate = 300;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Legal.deletion.meta');
  const title = t('title');
  const description = t('description');
  const url = canonicalUrl('/eliminacion-datos');
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url ?? undefined },
    openGraph: {
      type: 'website',
      siteName: SITE_NAME,
      locale: OG_LOCALE,
      title,
      description,
      url: url ?? undefined,
    },
    twitter: {
      card: 'summary',
      title,
      description,
    },
  };
}

export default async function EliminacionDatosPage() {
  const t = await getTranslations('Legal.deletion');
  const common = await getTranslations('Legal.common');

  return (
    <LegalPage
      title={t('title')}
      current="deletion"
      labels={{
        updated: common('updated'),
        related: common('related'),
        privacy: common('privacy'),
        terms: common('terms'),
        deletion: common('deletion'),
      }}
    >
      <LegalText>{t('intro')}</LegalText>

      <LegalSection title={t('sections.how.title')}>
        <LegalText>{t('sections.how.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.what.title')}>
        <LegalList
          items={[
            t('sections.what.items.account'),
            t('sections.what.items.business'),
            t('sections.what.items.integrations'),
            t('sections.what.items.exceptions'),
          ]}
        />
      </LegalSection>

      <LegalSection title={t('sections.time.title')}>
        <LegalText>{t('sections.time.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.meta.title')}>
        <LegalText>{t('sections.meta.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.contact.title')}>
        <LegalText>{t('sections.contact.body')}</LegalText>
      </LegalSection>
    </LegalPage>
  );
}
