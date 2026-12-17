// Default pipeline/stage definitions shared by the client seed in
// /pipelines and the server-side qualification seed. `name` is the
// canonical Spanish name used when the server creates the default
// pipeline; the client picks its localized label via `nameKey`.
export const DEFAULT_PIPELINE_NAME = 'Pipeline de ventas'
export const DEFAULT_PIPELINE_SEED_KEY = 'sales_default'

export const DEFAULT_PIPELINE_STAGES = [
  {
    nameKey: 'newLead',
    name: 'Nuevo lead',
    seedKey: 'new_lead',
    color: '#3b82f6',
    position: 0,
  },
  {
    nameKey: 'qualified',
    name: 'Calificado',
    seedKey: 'qualified',
    color: '#eab308',
    position: 1,
  },
  {
    nameKey: 'proposalSent',
    name: 'Propuesta enviada',
    seedKey: 'proposal_sent',
    color: '#f97316',
    position: 2,
  },
  {
    nameKey: 'negotiation',
    name: 'Negociación',
    seedKey: 'negotiation',
    color: '#8b5cf6',
    position: 3,
  },
  {
    nameKey: 'won',
    name: 'Ganado',
    seedKey: 'won',
    color: '#22c55e',
    position: 4,
  },
] as const

export function normalizeStageName(name: unknown): string {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
}

/**
 * Case/accent-insensitive match for the "Calificado" stage. Also
 * accepts the English/Portuguese default labels because the client
 * seed localizes those names at pipeline creation time.
 */
export function isQualifiedStageName(name: unknown): boolean {
  const normalized = normalizeStageName(name)
  return (
    normalized === 'calificado' ||
    normalized === 'qualified' ||
    normalized === 'qualificado'
  )
}
