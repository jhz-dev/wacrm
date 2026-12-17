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
  const t = await getTranslations('Legal.terms.meta');
  const title = t('title');
  const description = t('description');
  const url = canonicalUrl('/terminos');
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

export default async function TerminosPage() {
  const t = await getTranslations('Legal.terms');
  const common = await getTranslations('Legal.common');

  return (
    <LegalPage
      title={t('title')}
      current="terms"
      labels={{
        updated: common('updated'),
        related: common('related'),
        privacy: common('privacy'),
        terms: common('terms'),
        deletion: common('deletion'),
      }}
    >
      <LegalText>{t('intro')}</LegalText>

      <LegalSection title={t('sections.service.title')}>
        <LegalText>{t('sections.service.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.accounts.title')}>
        <LegalText>{t('sections.accounts.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.acceptableUse.title')}>
        <LegalText>{t('sections.acceptableUse.intro')}</LegalText>
        <LegalList
          items={[
            t('sections.acceptableUse.items.spam'),
            t('sections.acceptableUse.items.abuse'),
            t('sections.acceptableUse.items.automation'),
            t('sections.acceptableUse.items.policies'),
          ]}
        />
      </LegalSection>

      <LegalSection title={t('sections.payments.title')}>
        <LegalText>{t('sections.payments.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.cancellation.title')}>
        <LegalText>{t('sections.cancellation.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.availability.title')}>
        <LegalText>{t('sections.availability.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.ai.title')}>
        <LegalText>{t('sections.ai.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.liability.title')}>
        <LegalText>{t('sections.liability.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.ip.title')}>
        <LegalText>{t('sections.ip.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.law.title')}>
        <LegalText>{t('sections.law.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.changes.title')}>
        <LegalText>{t('sections.changes.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.contact.title')}>
        <LegalText>{t('sections.contact.body')}</LegalText>
      </LegalSection>
    </LegalPage>
  );
}
