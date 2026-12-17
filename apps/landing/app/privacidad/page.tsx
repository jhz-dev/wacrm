import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

import {
  LegalLink,
  LegalList,
  LegalPage,
  LegalSection,
  LegalText,
} from '@/components/marketing/legal-page';
import { OG_LOCALE, SITE_NAME, canonicalUrl } from '@/lib/marketing/seo';

export const revalidate = 300;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Legal.privacy.meta');
  const title = t('title');
  const description = t('description');
  const url = canonicalUrl('/privacidad');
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

export default async function PrivacidadPage() {
  const t = await getTranslations('Legal.privacy');
  const common = await getTranslations('Legal.common');

  return (
    <LegalPage
      title={t('title')}
      current="privacy"
      labels={{
        updated: common('updated'),
        related: common('related'),
        privacy: common('privacy'),
        terms: common('terms'),
        deletion: common('deletion'),
      }}
    >
      <LegalText>{t('intro')}</LegalText>

      <LegalSection title={t('sections.responsible.title')}>
        <LegalText>{t('sections.responsible.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.data.title')}>
        <LegalList
          items={[
            t('sections.data.items.account'),
            t('sections.data.items.business'),
            t('sections.data.items.whatsapp'),
            t('sections.data.items.payments'),
            t('sections.data.items.logs'),
          ]}
        />
      </LegalSection>

      <LegalSection title={t('sections.purposes.title')}>
        <LegalList
          items={[
            t('sections.purposes.items.service'),
            t('sections.purposes.items.payments'),
            t('sections.purposes.items.support'),
            t('sections.purposes.items.security'),
          ]}
        />
      </LegalSection>

      <LegalSection title={t('sections.processors.title')}>
        <LegalText>{t('sections.processors.intro')}</LegalText>
        <LegalList
          items={[
            t('sections.processors.items.supabase'),
            t('sections.processors.items.render'),
            t('sections.processors.items.cloudflare'),
            t('sections.processors.items.resend'),
            t('sections.processors.items.wompi'),
            t('sections.processors.items.meta'),
            t('sections.processors.items.openrouter'),
            t('sections.processors.items.mistral'),
            t('sections.processors.items.openai'),
            t('sections.processors.items.ai'),
          ]}
        />
        <LegalText>{t('sections.processors.transfers')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.retention.title')}>
        <LegalText>{t('sections.retention.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.security.title')}>
        <LegalText>{t('sections.security.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.rights.title')}>
        <LegalText>{t('sections.rights.body')}</LegalText>
        <p className="mt-3 text-base leading-relaxed text-[#92400E]">
          <LegalLink href="/eliminacion-datos">
            {t('sections.rights.deletionLink')}
          </LegalLink>
        </p>
      </LegalSection>

      <LegalSection title={t('sections.cookies.title')}>
        <LegalText>{t('sections.cookies.body')}</LegalText>
      </LegalSection>

      <LegalSection title={t('sections.contact.title')}>
        <LegalText>{t('sections.contact.body')}</LegalText>
      </LegalSection>
    </LegalPage>
  );
}
