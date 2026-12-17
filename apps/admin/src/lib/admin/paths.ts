// Safe redirect path builders for admin form actions. Any value that does
// not look like a plain flag key falls back to the flags list instead of
// being reflected into a Location header.

const FLAG_KEY_RE = /^[A-Za-z0-9_.-]{1,200}$/;

export function safeFlagDetailPath(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key || !FLAG_KEY_RE.test(key)) return '/flags';
  if (key === '.' || key === '..') return '/flags';
  return `/flags/${encodeURIComponent(key)}`;
}
