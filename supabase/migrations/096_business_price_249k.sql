-- ============================================================
-- 096_business_price_249k.sql — precio Business a $249.000 COP/mes
--
-- Expand-only / idempotente. Actualiza solo precios del plan
-- `business` en la tabla `plans` (la fuente de verdad en runtime):
--   - price_cop_monthly = 249000 (COP/pesos)
--   - price_cop_yearly  = 2490000 (COP/pesos; 10 meses, misma
--     convención de 2 meses gratis que Starter/Pro)
-- Starter (90.000/900.000) y Pro (150.000/1.500.000) no cambian.
-- El paquete one-time +10 conversaciones IA ($30.000 COP) ya vive
-- en `ai_addon_packs` (094) y no se toca.
--
-- Wompi: amount_in_cents = price_cop_* × 100 (los montos de esta
-- tabla están en pesos colombianos, no en centavos).
-- ============================================================

UPDATE plans
SET price_cop_monthly = 249000,
    price_cop_yearly = 2490000
WHERE id = 'business';
