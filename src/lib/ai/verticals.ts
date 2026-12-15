// ============================================================
// Vertical slugs (client-safe).
//
// Kept separate from `vertical-knowledge.ts`: that module imports
// server-only embedding/SSRF code (through `knowledge.ts` →
// `embeddings.ts`), while client components (onboarding wizard,
// onboarding state) only need the slug list/guard. Splitting keeps
// `node:dns` / `node:net` out of the client bundle.
// ============================================================

export const VERTICALS = ['gym', 'classes', 'clinic', 'shop'] as const
export type Vertical = (typeof VERTICALS)[number]

export function isVertical(value: unknown): value is Vertical {
  return typeof value === 'string' && (VERTICALS as readonly string[]).includes(value)
}
