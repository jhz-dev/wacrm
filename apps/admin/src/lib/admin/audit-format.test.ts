import { describe, expect, it } from 'vitest';
import {
  formatAuditAction,
  formatAuditEntity,
  formatAuditJson,
  shortId,
} from './audit-format';

describe('audit formatting', () => {
  it('maps known actions/entities and falls back to raw values', () => {
    expect(formatAuditAction('flag.update')).toBe('Flag updated');
    expect(formatAuditAction('rule.create')).toBe('Rule created');
    expect(formatAuditAction('custom.action')).toBe('custom.action');
    expect(formatAuditEntity('feature_flag_rule')).toBe('Rule');
    expect(formatAuditEntity('platform_admin')).toBe('Platform admin');
    expect(formatAuditEntity('something_else')).toBe('something_else');
  });

  it('pretty-prints JSON and truncates long payloads', () => {
    expect(formatAuditJson(null)).toBe('—');
    expect(formatAuditJson(undefined)).toBe('—');
    expect(formatAuditJson({ a: 1 })).toBe('{\n  "a": 1\n}');
    const long = formatAuditJson({ text: 'x'.repeat(100) }, 20);
    expect(long.length).toBeLessThan(100);
    expect(long).toContain('truncated');
  });

  it('shortens ids safely', () => {
    expect(shortId(null)).toBe('—');
    expect(shortId('short')).toBe('short');
    expect(shortId('11400000-0000-4000-8000-000000000001')).toBe('11400000…');
  });
});
