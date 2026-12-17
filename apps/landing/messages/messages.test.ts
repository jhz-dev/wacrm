// ============================================================
// Paridad del subconjunto de mensajes del landing.
//
// El landing mantiene SU propio catálogo (landing/messages/*.json)
// con solo los namespaces que usa: `Marketing` (landing, pricing,
// shell) y `Collections.thanks` (/gracias). Este test es el análogo
// reducido del src/i18n/messages.test.ts del app:
//
//   1. Los 4 idiomas (en/es/pt/ko) tienen EXACTAMENTE las mismas
//      claves — sin faltantes ni huérfanas.
//   2. Los placeholders ICU ({year}, {price}, {days}, {max},
//      {default}) son idénticos entre idiomas: el subconjunto no usa
//      plurales ni rich-text tags, así que basta comparar el conjunto
//      de argumentos de cada string.
//   3. El subconjunto no crece de más: solo Marketing +
//      Collections.thanks + Legal (nada de namespaces del dashboard).
//   4. Las claves dinámicas que los componentes expanden
//      (`modules.${mod}`, `valueProps.${key}.*`,
//      `howItWorks.stepN*`, `cta.assurance*`) existen en el
//      catálogo: una clave ausente se renderizaría como keypath
//      crudo en el sitio público.
// ============================================================
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { MODULE_IDS } from '@/lib/billing/types';

const MESSAGES_DIR = join(process.cwd(), 'messages');
const LOCALES = ['en', 'es', 'pt', 'ko'] as const;
const SOURCE_LOCALE = 'en';

type Catalogue = Record<string, unknown>;

function loadCatalogue(locale: string): Catalogue {
  return JSON.parse(readFileSync(join(MESSAGES_DIR, `${locale}.json`), 'utf8'));
}

function loadLeaves(locale: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: unknown, path: string) => {
    if (node && typeof node === 'object' && !Array.isArray(node)) {
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
      return;
    }
    out.set(path, typeof node === 'string' ? node : String(node));
  };
  walk(loadCatalogue(locale), '');
  return out;
}

/** Argumentos ICU simples del subconjunto: {year}, {price}, {days}, {max}, {default}. */
function icuArgs(message: string): string[] {
  return [...message.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)]
    .map((m) => m[1])
    .sort();
}

describe('subconjunto de mensajes del landing', () => {
  it('contiene exactamente los namespaces Marketing, Legal y Collections.thanks', () => {
    for (const locale of LOCALES) {
      const catalogue = loadCatalogue(locale);
      expect(Object.keys(catalogue).sort(), `${locale}.json namespaces`).toEqual(
        ['Collections', 'Legal', 'Marketing'],
      );
      expect(Object.keys(catalogue.Collections as Catalogue), `${locale}.json Collections`).toEqual([
        'thanks',
      ]);
    }
  });

  const source = loadLeaves(SOURCE_LOCALE);

  it.each(LOCALES.filter((l) => l !== SOURCE_LOCALE))(
    '%s.json cubre todas las claves de en.json, sin huérfanas',
    (locale) => {
      const keys = new Set(loadLeaves(locale).keys());
      const missing = [...source.keys()].filter((k) => !keys.has(k)).sort();
      const orphaned = [...keys].filter((k) => !source.has(k)).sort();
      expect(missing, `${locale}.json missing keys`).toEqual([]);
      expect(orphaned, `${locale}.json orphaned keys`).toEqual([]);
    },
  );

  it.each(LOCALES.filter((l) => l !== SOURCE_LOCALE))(
    '%s.json conserva cada {argumento} ICU de en.json',
    (locale) => {
      const translated = loadLeaves(locale);
      const mismatches: string[] = [];
      for (const [key, en] of source) {
        const tr = translated.get(key);
        if (tr === undefined) continue; // reportado por el test de claves
        if (JSON.stringify(icuArgs(en)) !== JSON.stringify(icuArgs(tr))) {
          mismatches.push(`${key}: en ${JSON.stringify(icuArgs(en))} vs ${locale} ${JSON.stringify(icuArgs(tr))}`);
        }
      }
      expect(mismatches, `${locale}.json placeholder mismatches`).toEqual([]);
    },
  );

  it('las claves dinámicas de los componentes existen en los 4 idiomas', () => {
    const dynamicKeys = [
      ...MODULE_IDS.map((mod) => `Marketing.modules.${mod}`),
      ...['crmAi', 'collections', 'cop'].flatMap((key) => [
        `Marketing.valueProps.${key}.title`,
        `Marketing.valueProps.${key}.description`,
      ]),
      ...['step1', 'step2', 'step3'].flatMap((step) => [
        `Marketing.howItWorks.${step}Title`,
        `Marketing.howItWorks.${step}Description`,
      ]),
      ...['assuranceNoCard', 'assuranceCancel', 'assuranceCop'].map(
        (key) => `Marketing.cta.${key}`,
      ),
      ...[
        'monthlyPrice',
        'annualPrice',
        'annualSavings',
        'extraSeat',
        'seats',
        'whatsappConversations',
        'aiConversations',
        'aiReplies',
        'trial',
      ].map((row) => `Marketing.pricing.rows.${row}`),
      ...['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8'].flatMap((n) => [
        `Marketing.pricing.faq.${n}`,
        `Marketing.pricing.faq.a${n.slice(1)}`,
      ]),
      ...['free', 'starter', 'pro', 'business'].map(
        (id) => `Marketing.pricing.audience.${id}`,
      ),
      ...['title', 'step1', 'step2', 'step3', 'step4'].map(
        (key) => `Marketing.pricing.flow.${key}`,
      ),
    ];
    for (const locale of LOCALES) {
      const keys = new Set(loadLeaves(locale).keys());
      const missing = dynamicKeys.filter((k) => !keys.has(k));
      expect(missing, `${locale}.json dynamic keys`).toEqual([]);
    }
  });

  it('renombra agentes→usuarios del equipo en pricing y conserva claves nuevas', () => {
    const requiredKeys = [
      'Marketing.pricing.seatsValue',
      'Marketing.pricing.seatsValueOne',
      'Marketing.pricing.seatsUnlimited',
      'Marketing.pricing.conversationsValue',
      'Marketing.pricing.conversationsUnlimited',
      'Marketing.pricing.aiConversationsValue',
      'Marketing.pricing.aiConversationsUnlimited',
      'Marketing.pricing.aiRepliesValue',
      'Marketing.pricing.aiRepliesConfigurable',
      'Marketing.pricing.fairUseNote',
      'Marketing.pricing.freePrice',
      'Marketing.pricing.freeForever',
      'Marketing.pricing.yearlyNote',
      'Marketing.pricing.yearlyEquivalent',
      'Marketing.pricing.yearlyCta',
      'Marketing.pricing.businessSeatNote',
      'Marketing.pricing.freeCta',
      'Marketing.pricing.trialCta',
      'Marketing.pricing.ctaAria',
      'Marketing.pricing.includesTitle',
      'Marketing.pricing.comparisonModulesTitle',
      'Marketing.pricing.seatsIncluded',
      'Marketing.pricing.byokIncluded',
      'Marketing.pricing.byokBusinessOnly',
      'Marketing.pricing.taxNote',
      'Marketing.pricing.reassurance',
      'Marketing.pricing.aiConversationHelp',
      'Marketing.pricing.seeAllDetails',
      'Marketing.pricing.comparisonTitle',
      'Marketing.pricing.faq.title',
    ];
    for (const locale of LOCALES) {
      const keys = new Set(loadLeaves(locale).keys());
      const missing = requiredKeys.filter((k) => !keys.has(k));
      expect(missing, `${locale}.json required pricing keys`).toEqual([]);
      expect(keys.has('Marketing.pricing.agentsValue')).toBe(false);
      expect(keys.has('Marketing.pricing.agentsUnlimited')).toBe(false);
    }
  });

  it('no llama "agentes" a las personas en hero, cta ni pricing (4 locales)', () => {
    const scopes = ['Marketing.hero', 'Marketing.cta', 'Marketing.pricing'];
    for (const locale of LOCALES) {
      for (const [key, value] of loadLeaves(locale)) {
        if (!scopes.some((scope) => key === scope || key.startsWith(`${scope}.`))) {
          continue;
        }
        expect(value, `${locale} ${key} no debe usar "agentes"`).not.toMatch(
          /\b(agents?|agentes?)\b/i,
        );
        expect(value, `${locale} ${key} no debe usar "에이전트"`).not.toContain(
          '에이전트',
        );
      }
    }
  });

  it('hero y cta anuncian prueba gratis de 15 a 20 días en los 4 idiomas', () => {
    for (const locale of LOCALES) {
      const leaves = loadLeaves(locale);
      for (const key of ['Marketing.hero.ctaPrimary', 'Marketing.cta.title']) {
        const value = leaves.get(key) ?? '';
        expect(value, `${locale} ${key} debe mencionar 15`).toContain('15');
        expect(value, `${locale} ${key} debe mencionar 20`).toContain('20');
      }
    }
  });

  it('explica cobros con link Wompi o transferencia/Bre-B y revisión humana en los 4 idiomas', () => {
    const breBKeys = [
      'Marketing.meta.landingDescription',
      'Marketing.hero.mockLabel',
      'Marketing.hero.mockMsg2',
      'Marketing.hero.mockPayTitle',
      'Marketing.valueProps.collections.description',
      'Marketing.howItWorks.step3Description',
      'Marketing.pricing.flow.step3',
      'Marketing.pricing.faq.a8',
      'Legal.terms.sections.payments.body',
    ];
    const receiptWord = {
      en: 'receipt',
      es: 'comprobante',
      pt: 'comprovante',
      ko: '증빙',
    } as const;
    const noFundsCustody = {
      en: 'does not hold these funds',
      es: 'no retiene esos fondos',
      pt: 'não retém esses fundos',
      ko: '보관하지 않으며',
    } as const;
    const responsible = {
      en: 'responsible for its account',
      es: 'responsable de su cuenta',
      pt: 'responsável por sua conta',
      ko: '책임이 있습니다',
    } as const;

    for (const locale of LOCALES) {
      const leaves = loadLeaves(locale);
      for (const key of breBKeys) {
        const value = leaves.get(key) ?? '';
        expect(value, `${locale} ${key} debe mencionar Bre-B`).toContain(
          'Bre-B',
        );
      }
      expect(
        leaves.get('Marketing.pricing.faq.a8'),
        `${locale} faq.a8 debe mencionar Wompi`,
      ).toContain('Wompi');
      expect(
        leaves.get('Marketing.pricing.flow.step4'),
        `${locale} flow.step4 no debe prometer confirmación automática de Wompi`,
      ).not.toMatch(/wompi/i);

      const terms = leaves.get('Legal.terms.sections.payments.body') ?? '';
      expect(terms, `${locale} terms debe mencionar Wompi`).toContain('Wompi');
      expect(terms, `${locale} terms debe mencionar WhatsApp`).toContain(
        'WhatsApp',
      );
      expect(
        terms.toLowerCase(),
        `${locale} terms debe mencionar el comprobante`,
      ).toContain(receiptWord[locale]);
      expect(
        terms,
        `${locale} terms debe aclarar que Chatteo no retiene fondos`,
      ).toContain(noFundsCustody[locale]);
      expect(
        terms,
        `${locale} terms debe responsabilizar al negocio de su cuenta`,
      ).toContain(responsible[locale]);
    }
  });

  it('no quedan claves ICU con plurales ni tags (el parser simple basta)', () => {
    for (const [key, value] of source) {
      expect(value, `${key} usa plural/select`).not.toMatch(/\{\s*[A-Za-z_][\w]*\s*,\s*(plural|select|selectordinal)/);
      expect(value, `${key} usa rich-text tags`).not.toMatch(/<[A-Za-z]/);
    }
  });
});
