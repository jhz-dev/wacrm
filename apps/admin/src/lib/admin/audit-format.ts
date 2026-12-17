// Safe presentation helpers for audit rows. Pure and client-safe.

const ACTION_LABELS: Record<string, string> = {
  'flag.update': 'Flag updated',
  'rule.create': 'Rule created',
  'rule.delete': 'Rule deleted',
  'account_override.upsert': 'Account override saved',
  'account_override.delete': 'Account override deleted',
  'platform_admin.add': 'Platform admin added',
  'platform_admin.update': 'Platform admin updated',
  'platform_admin.remove': 'Platform admin removed',
  insert: 'Row inserted',
  update: 'Row updated',
  delete: 'Row deleted',
};

const ENTITY_LABELS: Record<string, string> = {
  feature_flag: 'Flag',
  feature_flag_rule: 'Rule',
  account_feature_override: 'Account override',
  platform_admin: 'Platform admin',
  flag: 'Flag',
  rule: 'Rule',
  plan_feature: 'Plan feature',
  account_override: 'Account override',
};

export function formatAuditAction(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

export function formatAuditEntity(entity: string): string {
  return ENTITY_LABELS[entity] ?? entity;
}

export function formatAuditJson(value: unknown, maxLength = 2000): string {
  if (value === null || value === undefined) return '—';
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    return '[unserializable]';
  }
  if (typeof text !== 'string') return '—';
  if (text.length > maxLength) {
    return `${text.slice(0, maxLength)}\n… (truncated)`;
  }
  return text;
}

export function shortId(value: string | null | undefined): string {
  if (!value) return '—';
  return value.length > 12 ? `${value.slice(0, 8)}…` : value;
}
