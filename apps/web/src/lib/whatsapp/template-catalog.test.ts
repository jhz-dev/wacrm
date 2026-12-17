import { describe, expect, it } from 'vitest';

import {
  catalogRowToTemplatePayload,
  localeToTemplateLanguage,
  MAX_TEMPLATE_CATALOG_SELECTION,
  renderTemplatePreview,
  validateCatalogSelection,
  type TemplateCatalogRow,
} from './template-catalog';

describe('localeToTemplateLanguage', () => {
  it('maps supported UI locales to Meta languages', () => {
    expect(localeToTemplateLanguage('es')).toBe('es_CO');
    expect(localeToTemplateLanguage('en')).toBe('en_US');
    expect(localeToTemplateLanguage('pt')).toBe('pt_BR');
    expect(localeToTemplateLanguage('ko')).toBe('ko');
  });

  it('handles region tags and casing via the base language', () => {
    expect(localeToTemplateLanguage('es-CO')).toBe('es_CO');
    expect(localeToTemplateLanguage('pt_BR')).toBe('pt_BR');
    expect(localeToTemplateLanguage('EN-us')).toBe('en_US');
    expect(localeToTemplateLanguage('ko-KR')).toBe('ko');
  });

  it('falls back to es_CO for unknown or missing locales', () => {
    expect(localeToTemplateLanguage('fr')).toBe('es_CO');
    expect(localeToTemplateLanguage('')).toBe('es_CO');
    expect(localeToTemplateLanguage(null)).toBe('es_CO');
    expect(localeToTemplateLanguage(undefined)).toBe('es_CO');
  });
});

describe('catalogRowToTemplatePayload', () => {
  const row: TemplateCatalogRow = {
    slug: 'order_ready',
    name: 'order_ready',
    category: 'Utility',
    language: 'es_CO',
    header_type: null,
    header_content: null,
    body_text: 'Hola {{1}}, tu pedido de {{2}} está listo.',
    footer_text: null,
    buttons: null,
    sample_values: { body: ['Ana', 'café molido 500 g'] },
  };

  it('maps a text-only catalog row without null optional fields', () => {
    expect(catalogRowToTemplatePayload(row)).toEqual({
      name: 'order_ready',
      category: 'Utility',
      language: 'es_CO',
      body_text: 'Hola {{1}}, tu pedido de {{2}} está listo.',
      sample_values: { body: ['Ana', 'café molido 500 g'] },
    });
  });

  it('keeps text header, footer and buttons when present', () => {
    const payload = catalogRowToTemplatePayload({
      ...row,
      header_type: 'text',
      header_content: 'Pedido',
      footer_text: 'Chatteo',
      buttons: [{ type: 'QUICK_REPLY', text: 'Gracias' }],
    });
    expect(payload.header_type).toBe('text');
    expect(payload.header_content).toBe('Pedido');
    expect(payload.footer_text).toBe('Chatteo');
    expect(payload.buttons).toEqual([{ type: 'QUICK_REPLY', text: 'Gracias' }]);
  });
});

describe('validateCatalogSelection', () => {
  it('accepts and dedupes valid slugs preserving order', () => {
    expect(
      validateCatalogSelection(['order_ready', 'appointment_reminder', 'order_ready']),
    ).toEqual({
      ok: true,
      slugs: ['order_ready', 'appointment_reminder'],
    });
  });

  it('rejects non-arrays, empty arrays and more than the cap', () => {
    expect(validateCatalogSelection(null)).toEqual({
      ok: false,
      code: 'invalid_body',
    });
    expect(validateCatalogSelection('order_ready')).toEqual({
      ok: false,
      code: 'invalid_body',
    });
    expect(validateCatalogSelection([])).toEqual({ ok: false, code: 'empty' });
    const tooMany = Array.from(
      { length: MAX_TEMPLATE_CATALOG_SELECTION + 1 },
      (_, i) => `slug_${i}`,
    );
    expect(validateCatalogSelection(tooMany)).toEqual({
      ok: false,
      code: 'too_many',
    });
    const atCap = Array.from(
      { length: MAX_TEMPLATE_CATALOG_SELECTION },
      (_, i) => `slug_${i}`,
    );
    expect(validateCatalogSelection(atCap).ok).toBe(true);
  });

  it('rejects non-strings and malformed slug characters', () => {
    for (const bad of [
      [42],
      ['Order_Ready'],
      ['order-ready'],
      ['order ready'],
      [''],
      ['../order_ready'],
    ]) {
      expect(validateCatalogSelection(bad)).toEqual({
        ok: false,
        code: 'invalid_slug',
      });
    }
  });
});

describe('renderTemplatePreview', () => {
  it('substitutes positional sample values into the body', () => {
    expect(
      renderTemplatePreview('Hola {{1}}, te recordamos tu cita de {{2}} el {{3}}.', {
        body: ['Ana', 'Corte de cabello', 'viernes 10:00'],
      }),
    ).toBe('Hola Ana, te recordamos tu cita de Corte de cabello el viernes 10:00.');
  });

  it('keeps placeholders when a sample is missing or blank', () => {
    expect(renderTemplatePreview('Hola {{1}} y {{2}}', { body: ['Ana'] })).toBe(
      'Hola Ana y {{2}}',
    );
    expect(renderTemplatePreview('Hola {{1}}', { body: ['  '] })).toBe('Hola {{1}}');
    expect(renderTemplatePreview('Sin variables', null)).toBe('Sin variables');
  });
});
