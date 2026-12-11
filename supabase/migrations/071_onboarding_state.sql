-- ============================================================
-- 071_onboarding_state — estado del wizard de onboarding (T5.2).
--
-- Persistencia del wizard post-signup (3 pasos: WhatsApp, Wompi
-- BYOA, vertical). Decisión: UNA columna JSONB en `accounts` en vez
-- de una tabla nueva —
--   * es un documento chico y de un solo renglón por cuenta,
--   * no hay consultas relacionales sobre el estado (se lee entero),
--   * los writes ocurren solo durante el onboarding (tráfico bajo),
--   * evita una migración de RLS/grants para una tabla dedicada.
--
-- Forma esperada (validada en src/lib/onboarding/state.ts, la DB no
-- impone schema): {} | { vertical, businessName, skipped, completedAt }
--
-- NOT NULL DEFAULT '{}': las cuentas existentes quedan con estado
-- vacío (= wizard pendiente) sin backfill. RLS sin cambios: las
-- políticas de accounts (017) ya cubren la columna — members leen,
-- admins+ actualizan; /api/onboarding escribe vía service role con
-- requireRole('agent') en la ruta (mismo patrón que /api/flows).
-- ============================================================

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS onboarding_state JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN accounts.onboarding_state IS
  'Estado del wizard de onboarding self-serve (T5.2): { vertical?, businessName?, skipped?, completedAt? }. Documento validado en aplicación (src/lib/onboarding/state.ts).';
