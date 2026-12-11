-- ============================================================
-- 070_lead_qualification_unique
--
-- Idempotencia a nivel DB para los efectos de la calificación de
-- leads (T4.5 K1b FIX 2): `ensureTemperatureTags` hace get-or-create
-- de las tags de temperatura por nombre, y `createOrUpdateLeadDeal`
-- hace SELECT-then-INSERT del deal de lead. Dos dispatches concurrentes
-- (dos inbounds que aterrizan casi a la vez en la misma cuenta / el
-- mismo contacto) podían ver ambos "no existe" y duplicar el insert de
-- la tag o del deal.
--
-- Dos unique indexes PARCIALES hacen que el segundo insert muera con
-- 23505; el código (src/lib/ai/qualification.ts) traduce esa violación
-- a un re-SELECT post-conflicto (semántica upsert) y no duplica.
--
-- Por qué PARCIALES:
--  - tags: solo las de temperatura (lead_caliente / lead_tibio /
--    lead_frio) necesitan unicidad por (account_id, lower(name)) — el
--    get-or-create es case-insensitive, así que el índice debe serlo
--    también. Las tags libres del usuario pueden repetirse o cambiar de
--    nombre; no las tocamos.
--  - deals: solo el deal de lead (title = 'Lead WhatsApp') debe ser
--    único por (account_id, contact_id) — un contacto puede tener muchos
--    otros deals legítimos con títulos distintos (o incluso otros leads
--    si el negocio renombrara el flujo), y el partial index no los roza.
--
-- Test estático: src/lib/ai/lead-qualification-migration.test.ts
-- Idempotente — safe to re-run: IF NOT EXISTS.
-- ============================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_tags_lead_temperature
  ON tags (account_id, lower(name))
  WHERE lower(name) IN ('lead_caliente', 'lead_tibio', 'lead_frio');

CREATE UNIQUE INDEX IF NOT EXISTS uq_deals_lead_whatsapp
  ON deals (account_id, contact_id, title)
  WHERE title = 'Lead WhatsApp';
