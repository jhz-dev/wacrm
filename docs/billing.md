# Billing: planes, suscripciones, uso y cobros

La capa comercial (Fase 1) vive en la base de datos y en `apps/web/src/lib/billing/`.
Este documento describe el modelo de datos, las máquinas de estado, las RPCs,
el cron de renovaciones y el dunning, y cierra con una receta completa para
probar todo en local. Todo lo que aparece acá está verificado contra las
migraciones `061`–`068` y contra el código de la rama actual.

Para la pasarela (Wompi) ver [docs/wompi.md](./wompi.md). Para operar un
caso de soporte ver [docs/runbook-billing.md](./runbook-billing.md).

## Regla de oro: escrituras manuales

> **Toda escritura manual en las tablas de billing se registra.**
> Y **jamás se edita `usage_counters` a mano sin anotar el motivo** (ticket,
> fecha, quién y por qué).
>
> Los contadores y las facturas son contabilidad: si un número cambia y nadie
> sabe por qué, la cuenta deja de ser auditable y el siguiente incidente se
> vuelve indiagnósticable. Cuando corrijas algo a mano, dejá la razón en la
> propia fila siempre que exista el campo (`billing_invoices.failure_code`) y
> en el ticket siempre. El procedimiento y la plantilla de registro están en el
> [runbook](./runbook-billing.md#reglas-antes-de-tocar-nada).

## Dónde vive cada cosa

| Capa | Archivo | Qué hace |
| --- | --- | --- |
| Schema + RPCs + seed de planes | `supabase/migrations/073_billing_saas.sql` | `plans`, `subscriptions`, `usage_counters`, `billing_invoices`, `wompi_events` |
| Catálogo comercial vigente (106) | `supabase/migrations/106_pricing_free_seats.sql` | columnas de catálogo, seed Free/Starter/Pro/Business híbrido, `start_trial`, `account_allows_byok`, `billing_invoices.plan_id` |
| Asientos + downgrade Free (107) | `supabase/migrations/107_seat_management.sql` | `seats` en subscriptions/checkout_sessions/billing_invoices, `pending_plan_id/at`, RPCs atómicas de invitación/canje/asientos/estado y downgrade |
| Facturación anual 11× (111) | `supabase/migrations/111_annual_billing.sql` | precios anuales (11× mensual), `billing_interval` en subscriptions/checkout_sessions/billing_invoices, reset a monthly en downgrade a Free |
| Entitlements + feature flags (112) | `supabase/migrations/112_feature_flags.sql` | `features`, `plan_features`, `account_feature_overrides`, `feature_flags`, `feature_flag_rules`, `feature_flag_audit`; RPCs `account_has_feature` (y `account_has_module` delegando); ver [docs/feature-flags.md](./feature-flags.md) |
| Módulo Difusiones + cuota (116) | `supabase/migrations/116_broadcasts_module.sql` | feature `broadcasts` (solo Pro/Business), `plans.max_broadcasts_mo` (Pro 20, Business NULL), métrica `broadcasts` en `usage_counters`, trigger `broadcasts_enforce_module_quota` y RPCs `claim_broadcast_quota`/`broadcast_quota_status` |
| Manual payments (113) | `supabase/migrations/113_manual_payments.sql` | `account_bank_accounts`, `manual_payment_requests`, `manual_payment_receipts`, `parser_documents.purpose`/`payment_request_id`, flags `payments_bank_transfer_enabled`/`payments_receipt_review_enabled` (default `false`); Slice 1 (cuentas/solicitudes/AI tool) y Slice 2 (comprobantes + revisión `/pagos`) ver [docs/manual-payments.md](./manual-payments.md) |
| Trial desde el signup + grants | `supabase/migrations/074_billing_trial_grants.sql` | trigger `on_auth_user_created_trial`; RPCs restringidas a `service_role` |
| Estado de dunning | `supabase/migrations/075_billing_dunning.sql` | `attempts`, `last_attempt_at`, `failure_code`; tipos `billing_*` de `notifications` |
| Estado 3DS | `supabase/migrations/076_checkout_sessions.sql` | `checkout_sessions` |
| Tipos y constantes | `apps/web/src/lib/billing/types.ts` | enums espejo, `DUNNING_OFFSET_DAYS`, `MAX_CHARGE_ATTEMPTS` |
| Catálogo TS | `apps/web/src/lib/billing/plans.ts` | espejo del seed 106 (validado por `plans.test.ts`) |
| Lectura de suscripción / gating | `apps/web/src/lib/billing/subscription.ts`, `require-module.ts` | `getCurrentSubscription`, `hasModule`, `requireModule` |
| Metering | `apps/web/src/lib/billing/usage.ts` | `incrementUsage`, `getMonthlyUsage` |
| Primer cobro | `apps/web/src/lib/billing/checkout.ts` | `runCheckout`, numeración, activación |
| Renovaciones / dunning | `apps/web/src/lib/billing/renewals.ts` | `runDailyBilling` |
| Abstracción de pasarela | `apps/web/src/lib/billing/gateway.ts` | interfaz `PaymentGateway` + adapter Wompi |
| Rutas HTTP | `apps/web/src/app/api/billing/{plans,subscription,usage,invoices,checkout,cron}/route.ts` | superficie del panel y del cron |

## Modelo de datos

### `plans` (catálogo, 061 + 106)

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | TEXT PK | `free` \| `starter` \| `pro` \| `business` |
| `name` | TEXT | |
| `price_cop_monthly` | INTEGER | pesos; Wompi `amount_in_cents` = precio × 100 |
| `price_cop_yearly` | INTEGER | pesos; anual = 11× mensual (1 mes gratis; 111) |
| `modules` | TEXT[] | `crm_ai`, `collections`, `scheduling`, `dian`, `parser`, `broadcasts` |
| `max_agents` | INTEGER | NULL = sin límite estático (Business se gobierna por asientos) |
| `max_conversations_mo` | INTEGER | NULL = sin límite |
| `max_broadcasts_mo` | INTEGER | Campañas de difusión lanzadas por mes UTC (116): Pro = 20, Business = NULL (ilimitado), Free/Starter = 0 |
| `is_active` | BOOLEAN | la política `plans_read_active` solo expone los activos |
| `sort_order` | INTEGER | orden del catálogo |
| `ai_conversations_mo` / `ai_messages_mo` / `ai_max_per_conversation` | INTEGER | límites IA (089/092/106) |
| `is_free` | BOOLEAN NOT NULL DEFAULT false | plan gratuito (sin trial ni cobro) |
| `allow_byok` | BOOLEAN NOT NULL DEFAULT false | BYOK permitido solo en `business` |
| `allow_ai_packs` | BOOLEAN NOT NULL DEFAULT false | packs IA comprables (`starter`/`pro`) |
| `trial_days` | INTEGER NOT NULL DEFAULT 0 | días de prueba (0 = sin trial) |
| `included_seats` | INTEGER NOT NULL DEFAULT 1 | asientos incluidos en la base |
| `extra_seat_price_cop_monthly` | INTEGER | NULL = no se venden asientos extra |
| `extra_seat_price_cop_yearly` | INTEGER | NULL = no se venden asientos extra |

Seed vigente (migraciones 106 + 111, expand-only/idempotentes; los precios
anuales son **11× el mensual: pagás 11 meses, el 12.º es gratis**):

| id | mensual | anual | módulos | usuarios | WhatsApp/mes | IA/mes | resp/conv | trial | BYOK | packs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `free` | 0 | 0 | `crm_ai` | 1 | 50 | 5 | 10 | — (active rodante) | no | no |
| `starter` | 90.000 | 990.000 | `crm_ai`, `collections` | 2 | 200 | 30 | 10 | 15 días | no | sí |
| `pro` | 150.000 | 1.650.000 | + `scheduling`, `broadcasts` (20 difusiones/mes) | 5 | 500 | 100 | 10 | 20 días | no | sí |
| `business` | 249.000 | 2.739.000 | todos + `broadcasts` ilimitadas | 2 incluidos + extra $69.000/mes ($759.000/año) | ilimitado | ilimitado fair-use (10.000 resp/mes) | 1–50 (default 10) | 20 días | sí | no |

### Entitlements por plan (112)

Además de `plans.modules` (columna legacy sincronizada por el seed), la
migración 112 agrega `features` (módulos y capabilities como
`payments.wompi_byoa`, `payments.bank_transfer`, `payments.receipt_review`),
`plan_features` (matriz plan × feature con `enabled`/`limit_value`) y
`account_feature_overrides` (excepciones por cuenta con `expires_at` y
`reason`). La RPC `account_has_feature(uuid, text)` (solo `service_role`)
resuelve override vigente > `plan_features` de la suscripción viva
(`active` o `trialing` no vencido) > `false`; `account_has_module(uuid, text)`
delega en ella. Las tablas son server-only (RLS sin policies, grants solo
`service_role`) y tienen auditoría en `feature_flag_audit`. Los flags de
producto (incluidos `conversation_send_enforcement`, `ai_quota_enforcement`
y `ai_addon_packs_enabled`) viven en `feature_flags` / `feature_flag_rules`;
detalles, runtime y SQL de administración en
[docs/feature-flags.md](./feature-flags.md).

Manual payments (migration 113) adds manual transfer / Bre-B collections
gated by `payments.bank_transfer` (already on Starter/Pro/Business) AND
the DB flag `payments_bank_transfer_enabled` (default `false`). Receipt
capture/review (Slice 2) is gated by `payments.receipt_review` AND
`payments_receipt_review_enabled` (default `false`), exposing
`/api/payments/receipts*` and `/pagos`. See
[docs/manual-payments.md](./manual-payments.md).

Business es híbrido: el precio base ($249.000/mes · $2.739.000/año) incluye
`included_seats = 2`; cada asiento adicional cuesta $69.000/mes ($759.000/año).
La venta, facturación y enforcement de asientos viven desde la migración 107:
`subscriptions.seats` guarda el total asignado (mínimo 2, máximo 100),
`checkout_sessions.seats` conserva la cantidad en el resume 3DS y
`billing_invoices.seats` es el snapshot de facturación/auditoría.

### Asientos y downgrade a Free (107)

**Cupo efectivo (`account_seat_limit`)**: cuenta legacy sin suscripción viva
(`trialing`/`active`/`past_due`) → `NULL` (ilimitado, no rompe usuarios
existentes); plan con `max_agents NOT NULL` → `max_agents` (Free 1, Starter 2,
Pro 5); Business (`max_agents IS NULL`) → `GREATEST(seats, included_seats, 1)`.

**Ocupación** = perfiles de la cuenta (el owner siempre cuenta y no se puede
quitar) + invitaciones pendientes vigentes (`accepted_at IS NULL AND
expires_at > now()`). Expirar/revocar una invitación o quitar a un miembro
libera el asiento de forma dinámica.

**RPCs atómicas (`SECURITY DEFINER`, `search_path = public`)**:
- `create_account_invitation(role, label, expires_at, token_hash)` — admin+;
  toma `accounts ... FOR UPDATE`, cuenta miembros + pendientes vigentes y si
  `used >= seat_limit` lanza `P0001 seat_limit_reached` con
  `DETAIL {limit, used, plan}`. Es la única vía de `POST /api/account/invitations`.
- `redeem_invitation(token_hash)` — redeclarada desde 104 conservando todo el
  data-guard (`lead_qualifications`, DIAN, parser, etc.); toma lock de la
  cuenta destino y revalida asientos excluyendo la propia invitación antes de
  mover el perfil. Sin cupo → `P0001 seat_limit_reached` y la invitación NO
  queda aceptada (rollback total).
- `account_seat_state(target_account_id DEFAULT NULL)` — miembro de la cuenta
  o `service_role`; alimenta `GET /api/account/seats` y la UI de Miembros.
- `set_business_seats(seats)` — admin+; solo Business con suscripción
  `active` o `trialing` vigente; valida `included_seats <= seats <= 100` y
  `seats >= ocupación` (`seats_below_usage` / `seats_below_included` /
  `not_per_seat_plan` / `seat_change_not_allowed`). Durante trial el cambio es
  gratis. En activo: aumentar aplica al instante y se cobra completo en la
  próxima renovación; reducir aplica al instante sin reembolso.
- `account_seat_limit(uuid)` — helper interno, EXECUTE solo `service_role`.

**Billing por asientos**: `checkoutAmountCop` (y el cálculo en
`runCheckout`/renovaciones) = precio base del plan + `max(seats - included_seats,
0) × extra_seat_price_cop_{monthly,yearly}`. El checkout Business normaliza
asientos (default/min 2, max 100) y exige `seats >= ocupación actual` (400 si
no alcanza). `PATCH /api/billing/seats` expone `set_business_seats` (admin+);
`GET /api/account/seats` expone el estado (cualquier miembro). El webhook de
Wompi activa con `billing_invoices.seats` (snapshot, sirve también para PSE
pendiente) y las renovaciones facturan `subscriptions.seats`. Sin prorrateo ni
reembolsos v1.

**Downgrade pago/trial → Free (107)**:
- `POST /api/billing/downgrade` — **solo owner**; agenda `pending_plan_id =
  'free'` y `pending_plan_at` = fin del período actual (o `trial_ends_at` si
  está en trial; si el período ya venció, `now()`). No aplica en el instante.
  `DELETE /api/billing/downgrade` cancela el downgrade programado.
- El cron de renovaciones aplica el downgrade al vencer (`apply_scheduled_downgrade`,
  `service_role` only) ANTES de cobrar/dunning: pasa la suscripción a
  `plan_id = 'free'`, `status = 'active'`, período rodante de 1 mes, `seats =
  1`, `trial_ends_at = NULL`, limpia `pending_plan_*` y
  `gateway_source_token`, anula invoices `open` del plan anterior (un PSE
  tardío no debe reactivar el plan pago) y elimina invitaciones no aceptadas.
- **Conservación**: el owner (`accounts.owner_user_id`) mantiene cuenta, rol,
  datos, conversaciones y acceso. Los demás miembros se desvinculan con
  `detach_member_to_personal_account` (reciben una cuenta personal nueva y
  pierden acceso a la original); **no se borra `auth.users`** ni datos de la
  cuenta. Aplica igual desde trial o desde plan pago.

**Backfill de Business existentes**: al aplicar 107, las suscripciones Business
vivas con `seats = 1` se backfillean a `GREATEST(included_seats, ocupación
actual)`; las fijas a `max_agents`. Esas cuentas pagarán esos asientos desde la
próxima renovación — comunicar antes de desplegar y revisar cuentas con
ocupación > 2.

Los días de trial salen de `plans.trial_days` (usado por `start_trial()` en
106) y están espejados en `TRIAL_DAYS` (`apps/web/src/lib/billing/plans.ts`,
`apps/landing/lib/billing/plans.ts`). Los valores históricos de 073/089/092/096
quedan como historia: 106 es la fuente vigente.

### `subscriptions` (061)

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | UUID PK | |
| `account_id` | UUID FK → `accounts` | ON DELETE CASCADE |
| `plan_id` | TEXT FK → `plans` | |
| `status` | `subscription_status` | `trialing` \| `active` \| `past_due` \| `canceled` |
| `trial_ends_at` | TIMESTAMPTZ | nullable |
| `current_period_start` / `current_period_end` | TIMESTAMPTZ | el ciclo que el cron factura |
| `cancel_at_period_end` | BOOLEAN | cancelación programada |
| `seats` | INTEGER NOT NULL DEFAULT 1 | total de asientos (Business híbrido; mínimo 2, CHECK >= 1; 107) |
| `billing_interval` | TEXT NOT NULL DEFAULT 'monthly' | `monthly` \| `yearly`; CHECK; filas existentes backfilled a `monthly` (111) |
| `pending_plan_id` / `pending_plan_at` | TEXT FK → `plans` / TIMESTAMPTZ | downgrade programado (Free al fin del período/trial; 107) |
| `payment_provider` | TEXT | default `wompi` (multi-pasarela desde el día 1) |
| `gateway_customer_id` | TEXT | email usado en el gateway (fuentes de pago) |
| `gateway_source_token` | TEXT | fuente tokenizada; **sin esto no hay cobro automático** |
| `created_at` / `updated_at` | TIMESTAMPTZ | `updated_at` por trigger |

Índice crítico: `subscriptions_one_active_per_account` es **único y parcial**
sobre `account_id WHERE status IN ('trialing','active','past_due')`. Una sola
suscripción viva por cuenta; las `canceled` quedan como historial.

### `usage_counters` (061)

PK `(account_id, period, metric)`, con `period DATE` = `date_trunc('month', now())::date`
(corte UTC) y `metric` del enum `billing_metric`: `conversations`, `ai_messages`,
`payment_links`, `invoices_dian`, `appointments` (las dos últimas son
forward-compat de Fase 2).

Quién suma cada métrica (verificado en el código):

| Métrica | Dónde se incrementa |
| --- | --- |
| `conversations` | RPC `record_inbound_conversation_usage` (093, copy update 109) invoked from `apps/web/src/app/api/whatsapp/webhook/route.ts` on persisted customer inbound |
| `ai_messages` | `apps/web/src/lib/ai/auto-reply.ts` (respuesta del bot) |
| `payment_links` | `apps/web/src/lib/wompi/reconcile.ts` (link BYOA pagado) |
| `invoices_dian`, `appointments` | sin uso todavía (Módulos M2/M5, Fase 2) |

### Monthly conversation quota and over-limit send block (migration 109)

`conversations` counts distinct threads with at least one persisted
non-reaction customer inbound in the **UTC calendar month**
(`YYYY-MM-01`, resets on the 1st). Limits come from
`plans.max_conversations_mo` (Free 50, Starter 200, Pro 500,
Business/legacy `NULL` = unlimited). Rows in `conversation_quota_usage`
record whether each conversation was `within_quota` for the period.

When the account is over the monthly limit:

- Inbound messages are still received and stored; history/reading is
  never blocked.
- Conversations whose row is `within_quota=true` keep operating
  normally (manual inbox, AI, flows, automations, API v1) subject to
  other quotas.
- New over-limit conversations (`within_quota=false`, or no row for the
  period while `usage_counters.conversations >= limit`) **cannot send
  outbound from Chatteo**. The gate runs before any Meta call or
  `messages` insert. Blocked paths: manual inbox text/media/template/
  interactive/reply, contact-detail template sends, flows, automations,
  `/api/v1/messages`, collections/payment-link chat sends and AI
  auto-reply (which was already gated in 093, plus core defense).
- Blocked direct sends return HTTP **403** with machine code
  `conversation_quota_exceeded` (`{ error, code }` on
  `/api/whatsapp/send`; `{ error: { code, message } }` on v1).
- **Exempt allowlist** (server-side `bypassConversationQuota: true`
  only, never accepted from an HTTP body): scheduling
  confirmations/reminders (system/portal paths),
  `apps/web/src/lib/wompi/reconcile.ts` post-payment confirmation and
  `apps/web/src/lib/dian/delivery.ts` invoice delivery. Collections/payment-link
  sends and AI tools (including AI scheduling confirmations) are **not**
  exempt.
- **Broadcasts are unchanged**: proactive template campaigns are not
  counted by 093 and are not blocked here (documented decision; v1).
  Separately, migration 116 gates `/broadcasts` behind the paid
  `broadcasts` module (Pro/Business) and a monthly campaign quota
  (`plans.max_broadcasts_mo`): every non-draft `broadcasts` INSERT is
  checked atomically by the `broadcasts_enforce_module_quota` trigger
  (`claim_broadcast_quota` increments `usage_counters` metric
  `broadcasts` per UTC month). Drafts don't count; resume/retry do not
  re-count; failed launches consume the slot; deleting does not refund.
  `broadcast_quota_status(account_id)` feeds `GET /api/whatsapp/broadcast/quota`;
  `/api/whatsapp/broadcast` requires a `broadcast_id` tied to the account
  and `/api/v1/broadcasts` maps quota/module trigger failures to 403.
- Missing `conversation_quota_usage` row: allowed when the live plan is
  unlimited/legacy or `used < limit`; denied when `used >= limit` (also
  blocks outbound-first starts at the cap). Mid-period upgrades promote
  blocked rows on read when the new plan is unlimited or leaves free
  capacity (`within_count < limit`); the next inbound RPC persists the
  promotion. DB/plan lookup errors fail closed (deny).
- Internal flows: helper `getConversationSendEntitlement` /
  `assertConversationSendAllowed` in
  `apps/web/src/lib/billing/conversation-quota.ts`; enforcement in
  `sendMessageToConversation` and `engine-send.ts` (both engines).
  Flow runs end failed with `conversation_quota_exceeded`; automation
  steps fail with detail `conversation_quota_exceeded` without retry.
- `GET /api/billing/conversation-quota?conversation_id=<uuid>` (any
  member, conversation scoped to caller's account) returns the
  entitlement (`allowed`, `reason`, `period`, `limit`, `used`,
  `withinQuota`) for the inbox banner. The inbox shows a persistent
  banner + disabled composer with a CTA to `/settings/billing`; 403s
  trigger a localized toast and refresh the entitlement.
- **Kill switch**: DB flag `conversation_send_enforcement` (registry
  default **ON**, seeded ON in production; set `default_enabled = false`
  in `feature_flags` or add a targeting rule to disable the block without
  redeploy). The existing 093 AI conversation gate is not disabled by
  this switch. See [docs/feature-flags.md](./feature-flags.md).
- **Migration 109** (`109_conversation_send_block_notification.sql`)
  only `CREATE OR REPLACE`s `record_inbound_conversation_usage` with
  updated stored notification copy (type/dedupe/recipients/limits
  unchanged); expand-only and idempotent, no table/RLS/backfill changes.
  `supabase/ci/conversation-quota-checks.sql` covers the over-limit,
  cross-tenant and upgrade-promotion flows locally.
- **Rollback**: revert the app deploy and/or disable the
  `conversation_send_enforcement` DB flag; migration 109 can remain
  applied (copy-only). Broadcasts are unchanged.

### `billing_invoices` (061 + 063)

Nuestras facturas al suscriptor — **no** la factura electrónica DIAN del
cliente final (eso es el módulo M2).

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | UUID PK | |
| `account_id` | UUID FK | |
| `subscription_id` | UUID FK → `subscriptions` | nullable (cuentas legacy) |
| `plan_id` | TEXT FK → `plans` | nullable; plan destino de la invoice (fix upgrades, incluido PSE pendiente; 106) |
| `number` | TEXT UNIQUE | clave de reconciliación con el webhook (ver [numeración](#numeración-de-facturas)) |
| `amount_cop` | INTEGER | pesos |
| `seats` | INTEGER NOT NULL DEFAULT 1 | snapshot de asientos facturados (107) |
| `billing_interval` | TEXT NOT NULL DEFAULT 'monthly' | snapshot del ciclo facturado (`monthly` \| `yearly`; 111) |
| `status` | TEXT | `open` \| `paid` \| `void` \| `failed` (app-managed, sin CHECK) |
| `period_start` / `period_end` / `due_date` | DATE | |
| `gateway_payment_link_id` | TEXT | reservada |
| `gateway_transaction_id` | TEXT | último intento de cobro |
| `paid_at` | TIMESTAMPTZ | |
| `attempts` | INTEGER | 1 = intento inicial; 2..4 = reintentos de dunning |
| `last_attempt_at` | TIMESTAMPTZ | puerta de idempotencia diaria del cron |
| `failure_code` | TEXT | último `DECLINED`/`VOIDED`/`ERROR` con su mensaje |

### `wompi_events` (061)

Ledger de idempotencia y auditoría del webhook: `event_id` (PK), `event`,
`environment`, `payload` JSONB, `received_at`, `processed_at`.
`processed_at IS NULL` = el evento entró pero el procesamiento falló a mitad
(entrada del [runbook](./runbook-billing.md)).

### `checkout_sessions` (064)

Estado transitorio del desafío 3DS: `account_id`, `plan_id`,
`payment_source_id` (la fuente PENDING del gateway), `seats` (asientos
elegidos en Business; 107), `billing_interval` (`monthly` \| `yearly`; 111),
`status` (`pending` \| `completed`), `expires_at` (1 hora). Existe para que el
resume de 3DS no acepte nunca un id de fuente que venga del body del cliente y
conserve la cantidad de asientos e intervalo cobrados.

### Las tablas BYOA

`wompi_configs` (credenciales cifradas del cliente) y `payment_links` (ledger
de links de cobro) están documentadas en [docs/wompi.md](./wompi.md#flujo-byoa-claves-del-cliente).

### Quién escribe qué

El modelo es **SELECT-only para clientes**:

| Tabla | RLS |
| --- | --- |
| `plans` | SELECT de planes activos (`plans_read_active`) |
| `subscriptions`, `usage_counters`, `billing_invoices` | SELECT para miembros (viewer+) |
| `wompi_events`, `checkout_sessions` | RLS habilitada con **cero políticas** → negado a todo cliente |
| `wompi_configs`, `payment_links` | ver docs/wompi.md |

Todas las mutaciones (webhook, cron, ajustes de soporte) corren con el
**service role**, que bypasea RLS. Desde 062 las tres RPCs de billing además
tienen `EXECUTE` solo para `service_role`: con la clave `anon` (que es pública)
no se pueden invocar por PostgREST.

## Estados y transiciones

### `subscriptions.status`

```
signup con tier ──► trialing ──┬─(cobro aprobado: checkout o webhook)──► active
                               │
                               ├─(trial vencido, cron)──────────────────► past_due
                               │
     active ───────────────────┼─(dunning agotado / sin fuente, cron)──► past_due
                               │
     past_due ─────────────────┴─(cobro aprobado)──────────────────────► active

     active|past_due ──(cancel_at_period_end + período vencido, cron)──► canceled
```

Transiciones verificadas corriendo el cron local:

| Situación | Quién actúa | Resultado |
| --- | --- | --- |
| `trialing` con `trial_ends_at < now()` | cron | `past_due` + notificación `billing_trial_ended` |
| vencida con `cancel_at_period_end = true` | cron | `canceled` (no se cobra) |
| vencida sin `gateway_source_token` | cron | `past_due` + notificación `billing_payment_failed` |
| vencida con fuente, cobro aprobado | cron | `active` + períodos de la invoice + `billing_renewal_paid` |
| dunning agotado (4 intentos) | cron | invoice `failed` + sub `past_due` + `billing_payment_failed` |
| cobro aprobado (checkout o webhook) | `runCheckout` / webhook | `active` + `gateway_source_token` + `gateway_customer_id` |
| período ya `paid` con la sub atrás | cron (cura idempotente) | `active` con los períodos de la invoice |

### `billing_invoices.status`

| Estado | Terminal | Cómo se llega |
| --- | --- | --- |
| `open` | no | se crea antes de cobrar (checkout) o al vencer el período (cron) |
| `paid` | **sí** | cobro `APPROVED` (sincrónico o webhook) |
| `void` | **sí** | un checkout más reciente la reemplaza; o falla la activación tras un cobro aprobado; o ajuste manual |
| `failed` | **sí** (reabrible a mano) | dunning agotado |

Reglas que sostienen la integridad:

- Sobre una invoice `paid` no vuelve a pasar nada (capa 2 de idempotencia del webhook).
- `APPROVED` sobre una invoice `void` **no** la resucita: loguea CRÍTICO y
  exige decisión humana (reembolso). Ver el runbook.
- El ciclo de un período cerrado (`failed`/`void`) no renace: el cron no crea
  una invoice nueva para ese `period_start` (fix A1 de `renewals.ts`).

## RPCs

Firmas instaladas (verificadas con `pg_get_function_identity_arguments`):

```
public.account_has_module(target_account_id uuid, target_module text) → boolean
public.account_allows_byok(target_account_id uuid) → boolean
public.increment_usage(target_account_id uuid, target_metric billing_metric, amount integer) → void
public.start_trial(target_account_id uuid, target_plan text) → uuid
```

Ejemplos con `psql` sobre el stack local (cómo conectarse, más abajo).
Reemplazá `<ACCOUNT_ID>` por el uuid de la cuenta.

### `account_has_module` — autoridad del gating

Devuelve true si la cuenta tiene **hoy** el módulo contratado: suscripción
`trialing` (con trial no vencido) o `active`, y `plans.modules @> ARRAY[modulo]`.
Es `STABLE SECURITY DEFINER`; la app la consume vía `hasModule()`
(fail-closed: error ⇒ `false`) y `requireModule()` la traduce a 403.

```sql
select public.account_has_module('<ACCOUNT_ID>', 'crm_ai')      as tiene_crm_ai,
       public.account_has_module('<ACCOUNT_ID>', 'collections') as tiene_collections,
       public.account_has_module('<ACCOUNT_ID>', 'dian')        as tiene_dian;
```

Salida real sobre un tenant de prueba con plan `pro`:

```
 tiene_crm_ai | tiene_collections | tiene_dian
--------------+-------------------+------------
 t            | t                 | f
```

### `increment_usage` — upsert atómico del contador mensual

Suma `amount` (default 1) al contador `(account_id, mes en curso, metric)`; si
la fila no existe la crea. Desde la app se llama con `incrementUsage()`, que es
best-effort: **nunca lanza** (el conteo es contabilidad, no producto).

```sql
select public.increment_usage('<ACCOUNT_ID>', 'ai_messages', 5);
select public.increment_usage('<ACCOUNT_ID>', 'payment_links'::billing_metric, 1::integer);

select period, metric, used
from usage_counters
where account_id = '<ACCOUNT_ID>'
order by metric;
```

```
   period   |    metric     | used
------------+---------------+------
 2026-12-01 | ai_messages   |    5
 2026-12-01 | payment_links |    1
```

### `start_trial` — trial por tier y plan Free activo

Desde 106 lee `plans.trial_days` y `plans.is_free`. Para planes pagos inserta
la suscripción `trialing` (15 días starter, 20 días pro/business). Para
`free` inserta una suscripción `active` rodante de 1 mes con
`trial_ends_at = NULL` (sin trial, sin tarjeta, sin factura). La llama el
trigger `on_auth_user_created_trial` (074) cuando el signup manda `data.plan`
(incluido `free`); un signup por invitación no manda plan y por eso no abre
suscripción.

```sql
select public.start_trial('<ACCOUNT_ID>', 'pro');
select public.start_trial('<ACCOUNT_ID>', 'free');
```

Es **idempotente** desde 106: si la cuenta ya tiene una suscripción viva
(`trialing`/`active`/`past_due`), devuelve su id sin crear otra. Un plan
inexistente/inactivo lanza `plan desconocido: …`.

### `account_allows_byok` — política BYOK solo Business (106)

`STABLE SECURITY DEFINER SET search_path = public`, solo `service_role`.
Devuelve true únicamente si la cuenta tiene una suscripción viva (`active` o
`trialing` no vencida) de un plan activo con `allow_byok = true` (Business).
La app la consume vía `allowsByok()` (`apps/web/src/lib/billing/subscription.ts`) con
fail-closed: error de RPC/DB ⇒ BYOK denegado.

## Gating por módulo en la app

Dos líneas en cualquier route handler:

```ts
const ctx = await requireModule("collections"); // 401 sin sesión, 403 sin módulo
```

Fuera de las rutas HTTP (motor de IA, tools), el gating usa `hasModule()`
directamente — por ejemplo `apps/web/src/lib/ai/tools/payment-link.ts` y
`apps/web/src/lib/ai/auto-reply.ts` consultan `collections` antes de cobrar por chat.

## Cron de renovaciones

**Por qué es obligatorio:** Wompi no cobra solo las fuentes tokenizadas. Cada
cargo recurrente lo inicia el comercio con `POST /transactions` +
`payment_source_id` (protocolo 3RI). Sin cron no hay renovaciones.

`runDailyBilling()` (`apps/web/src/lib/billing/renewals.ts`) hace, en orden:

0. **planes `is_free` se ignoran por completo** (no pasan a `past_due`, no
   generan invoice, cobro ni notificación).
0b. **downgrade programado a Free** (`pending_plan_id = 'free'` con
   `pending_plan_at <= now`): se aplica vía `apply_scheduled_downgrade` antes
   de cobrar (también en trials vencidos); no genera cargo, invoice ni
   `past_due`.
1. trials vencidos → `past_due` + notificación (salvo downgrade programado).
2. `cancel_at_period_end` vencidas → `canceled`.
3. vencidas sin fuente tokenizada → `past_due` + notificación.
4. vencidas con fuente → busca o crea la invoice del período nuevo (con
   `plan_id = sub.plan_id`, `billing_interval = sub.billing_interval`) y cobra
   (3RI). El monto usa el precio del intervalo (base + asientos extra anuales si
   `billing_interval = 'yearly'`) y el período avanza +1 mes o +1 año.
5. dunning sobre esa invoice: intento inicial + reintentos en días 1/3/5.

### Endpoint

```
GET /api/billing/cron
Header: x-cron-secret: <BILLING_CRON_SECRET>
maxDuration: 60s
```

El secreto se compara con `BILLING_CRON_SECRET` vía `timingSafeEqual`; si
la variable dedicada no está definida, cae a `AUTOMATION_CRON_SECRET`
(mismo patrón que `/api/scheduling/cron`, `/api/parser/cron` y
`/api/dian/cron`).

| Respuesta | Cuándo |
| --- | --- |
| `503 {"error":"cron not configured"}` | `BILLING_CRON_SECRET` y `AUTOMATION_CRON_SECRET` no están definidos |
| `401 {"error":"Unauthorized"}` | header ausente o distinto |
| `200` + reporte | corrida OK (aunque no haya nada que hacer) |
| `500` | fallo de la corrida o de la pasarela |

Correrlo a mano es **seguro**: la corrida es idempotente (ver abajo).

### Reporte

```bash
curl -sS -H "x-cron-secret: ${BILLING_CRON_SECRET:-$AUTOMATION_CRON_SECRET}" http://localhost:3000/api/billing/cron
```

Salida real (stack local sin claves Wompi y sin nada vencido):

```json
{"gatewayConfigured":false,"trialsExpired":0,"canceled":0,"renewalsApproved":0,"pendingCharges":0,"retries":0,"exhausted":0,"skippedNoSource":0}
```

| Campo | Significado |
| --- | --- |
| `gatewayConfigured` | hay claves `WOMPI_*` válidas; si es `false` **no se cobra nada** |
| `trialsExpired` | trials pasados a `past_due` |
| `canceled` | cancelaciones programadas efectivizadas |
| `renewalsApproved` | renovaciones cobradas y aprobadas |
| `pendingCharges` | cobros `PENDING` (PSE/transferencia): los cierra el webhook |
| `retries` | intentos de dunning rechazados, todavía quedan reintentos |
| `exhausted` | dunning agotado → invoice `failed` + sub `past_due` |
| `skippedNoSource` | vencidas sin fuente tokenizada → `past_due` |

### Idempotencia (correr dos veces el mismo día no double-cobra)

1. La invoice del ciclo se **busca antes de crearse** (por `account_id` +
   `subscription_id` + `period_start`, en cualquier estado).
2. `last_attempt_at` del mismo día bloquea un segundo cobro.
3. La `reference` es única por intento (`SUB-…-R<n>`) y Wompi rechaza
   referencias duplicadas con 422.

Dos avisos verificados en local:

- Sin `WOMPI_*`, la corrida **no** penaliza a nadie: expira trials y procesa
  cancelaciones, y los cobros se omiten (`gatewayConfigured:false`).
- El paso 3 (vencida sin fuente) **re-notifica en cada corrida**: correr el
  cron tres veces el mismo día deja tres notificaciones in-app
  `billing_payment_failed` para el mismo tenant. No pasa con los cobros (ahí
  manda `last_attempt_at`), solo con ese aviso.

### Programación

No hay scheduler dentro del repo: el pinger externo se define con el deploy
(decisión D6, pendiente). Cualquier cron diario sirve — un cron job del host,
GitHub Actions con `schedule`, un Render Cron Job — apuntando al `GET` de
arriba con el header. Frecuencia: **una vez por día** (el dunning está pensado
en días, no en horas).

## Dunning (D9)

Constantes en `apps/web/src/lib/billing/types.ts`:

```ts
export const DUNNING_OFFSET_DAYS = [0, 1, 3, 5] as const;
export const MAX_CHARGE_ATTEMPTS = DUNNING_OFFSET_DAYS.length; // 4
```

| `attempts` antes del cobro | Día del intento (sobre `period_start`) | `reference` |
| --- | --- | --- |
| 0 | 0 (vencimiento) | `SUB-2026-000123` |
| 1 | +1 | `SUB-2026-000123-R2` |
| 2 | +3 | `SUB-2026-000123-R3` |
| 3 | +5 | `SUB-2026-000123-R4` |
| ≥4 | — | no se cobra más |

Al agotarse: invoice → `failed`, suscripción → `past_due`, notificación
`billing_payment_failed`. Un rechazo intermedio solo escribe `failure_code`
(`DECLINED: <mensaje del gateway>`) y deja la invoice `open`.

El checkout manual comparte el tope: reintentar con otra tarjeta sobre la misma
invoice del día está limitado a `MAX_CHARGE_ATTEMPTS` (4) cobros por ciclo; al
llegar al tope responde 409 en vez de cobrar de nuevo.

## Numeración de facturas

Dos esquemas, y la diferencia importa:

| Origen | Formato | Ejemplo |
| --- | --- | --- |
| Checkout (primer cobro / reintento de otro día) | `SUB-ACC-<account_id>-<YYYYMMDD>` | `SUB-ACC-14cae1ab-…-20261210` |
| Renovaciones (cron) | `SUB-<año>-<secuencia de 6>` | `SUB-2026-000123` |
| Reintento de dunning | `…-R<n>` sobre el número base | `SUB-2026-000123-R3` |

El número de checkout es determinístico a propósito: su `UNIQUE(number)` es el
*claim* atómico del período (dos checkouts concurrentes no pueden cobrar ambos).

> ⚠ **Las facturas manuales NO deben usar el prefijo `SUB-<año>-`.**
> `nextInvoiceNumber()` toma el máximo lexicográfico de `number LIKE 'SUB-<año>-%'`
> y lo parsea con `^SUB-(\d{4})-(\d{6})$`. Un número manual como
> `SUB-2026-AJUSTE-0001` ordena **antes** que `SUB-2026-000123` (la `A` pesa
> más que los dígitos), no matchea la regex, y la secuencia reinicia en
> `SUB-2026-000001` → colisión → la renovación se salta en silencio.
> Verificado en la DB local:
>
> ```sql
> select number, (regexp_match(number, '^SUB-(\d{4})-(\d{6})$'))[2] as seq
> from (values ('SUB-2026-000003'), ('SUB-2026-AJUSTE-0001')) v(number)
> order by number desc limit 1;
> ```
>
> ```
>      number       | seq
> ------------------+-----
>  SUB-2026-AJUSTE-0001 |
> ```
>
> Usá otro prefijo (`AJUSTE-2026-0001`, `MANUAL-…`): no matchea el `LIKE` del
> cron y sigue siendo `UNIQUE` para reconciliar contra el gateway.

## Notificaciones in-app

El cron y el webhook avisan al `owner_user_id` por la tabla `notifications`
(027). El CHECK de `type` (063 + 068) admite:

| type | Cuándo |
| --- | --- |
| `billing_trial_ended` | el trial venció sin conversión |
| `billing_payment_failed` | dunning agotado, o vencida sin fuente |
| `billing_renewal_paid` | renovación cobrada con éxito |
| `payment_link_paid` | un link de pago BYOA fue pagado |

Son best-effort: un fallo al notificar nunca aborta la corrida ni el webhook.

## Probar todo en local

### 1. Levantar el stack

```bash
supabase start          # en CI (CLI 2.113) se usa el alias: supabase db start
supabase status -o env  # imprime DB_URL, API_URL, ANON_KEY, SERVICE_ROLE_KEY…
```

`supabase/config.toml` fija `project_id = "wacrm"` y el puerto de Postgres
`54322`. Los contenedores se llaman `supabase_<servicio>_wacrm`.

> Nota de versión: el repo pinea el CLI **2.113.0** en
> `.github/workflows/migrations.yml`; con CLI 3.x los flags `--local` son
> redundantes (`supabase db reset --local` avisa que se remueven en v4).

### 2. Aplicar las migraciones desde cero

```bash
supabase db reset --no-seed
```

Es el comando del job de CI: dropea la base y replaya todas las migraciones de
`supabase/migrations/` en orden de archivo. Verificar el schema resultante:

```bash
supabase db query --file supabase/ci/verify-schema.sql
```

⚠ `supabase db reset` **borra todos los datos locales**, no solo el schema.

Checks funcionales de asientos/downgrade (transacción con ROLLBACK) y límites
de escritura cross-tenant:

```bash
db=$(docker ps --filter name=supabase_db_ --format '{{.Names}}' | head -n 1)
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/tenant-write-checks.sql
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/seats-checks.sql
```

### 3. Seeds

**No hay script de seed** (`supabase/seed.sql` no existe; el CI corre con
`--no-seed`). El único seed es el catálogo de `plans`, que vive dentro de la
migración 061 y por eso `db reset` lo deja cargado:

```bash
docker exec -it supabase_db_wacrm psql -U postgres -d postgres \
  -c 'select id, price_cop_monthly, modules from plans order by sort_order;'
```

### 4. Conectarse a la DB

```bash
# a) psql del host
psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres"

# b) sin psql instalado: el cliente del contenedor
docker exec -it supabase_db_wacrm psql -U postgres -d postgres

# c) vía CLI (devuelve JSON; UN solo statement por invocación)
supabase db query "select id, plan_id, status from subscriptions;"
supabase db query --read-only --file diagnostico.sql
```

Con `--file` el archivo se manda como *prepared statement*: dos statements
separados por `;` fallan con
`cannot insert multiple commands into a prepared statement`.

El rol `postgres` tiene `BYPASSRLS`, así que desde psql se leen `wompi_events`
y `checkout_sessions` (que para los clientes están cerradas por diseño).

### 5. Fixture: un tenant con trial

No hace falta tocar la UI: el trigger de 062 crea cuenta, perfil y trial a
partir de un usuario de `auth.users` con `plan` en la metadata. Verificado:

```bash
docker exec -i supabase_db_wacrm psql -U postgres -d postgres <<'SQL'
INSERT INTO auth.users
  (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
   raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('00000000-0000-0000-0000-000000000000',
   'aaaaaaaa-0000-4000-8000-000000000001',
   'authenticated', 'authenticated', 'duenio@ejemplo.test',
   crypt('x', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}',
   '{"plan":"pro"}',
   now(), now());

SELECT a.id AS account_id, p.email, p.account_role
FROM accounts a JOIN profiles p ON p.account_id = a.id;

SELECT id, plan_id, status, trial_ends_at::date, current_period_end::date
FROM subscriptions;
SQL
```

Resultado real (plan `pro` ⇒ 20 días de trial):

```
                  id                  | plan_id |  status  | trial_ends_at | current_period_end
--------------------------------------+---------+----------+---------------+--------------------
 ba31c61e-ed62-4648-bbed-a68e55059f1a | pro     | trialing | 2026-12-31    | 2026-12-31
```

Con ese `account_id` ya podés probar las RPCs de arriba, las consultas del
[runbook](./runbook-billing.md) y el cron.

### 6. Correr la app y el cron

```bash
cp .env.local.example .env.local
# NEXT_PUBLIC_SUPABASE_URL / ANON_KEY / SERVICE_ROLE_KEY: los imprime `supabase status -o env`
# AUTOMATION_CRON_SECRET: cualquier string largo (necesario para el cron)
# WOMPI_*: ver docs/wompi.md (sin ellas, gatewayConfigured=false)
pnpm dev
```

```bash
curl -sS -H "x-cron-secret: ${BILLING_CRON_SECRET:-$AUTOMATION_CRON_SECRET}" http://localhost:3000/api/billing/cron
```

Para forzar las transiciones del cron sin esperar fechas, mové los períodos a
mano y volvé a llamarlo (verificado):

```sql
-- trial vencido → past_due + billing_trial_ended
update subscriptions
   set status = 'trialing',
       trial_ends_at = now() - interval '1 day',
       current_period_end = now() + interval '10 days',
       cancel_at_period_end = false
 where id = '<SUB_ID>';

-- cancelación programada → canceled
update subscriptions
   set cancel_at_period_end = true,
       current_period_end = now() - interval '1 hour'
 where id = '<SUB_ID>';

-- vencida sin fuente → past_due + billing_payment_failed (skippedNoSource)
update subscriptions
   set status = 'active',
       cancel_at_period_end = false,
       current_period_end = now() - interval '2 hours',
       gateway_source_token = null
 where id = '<SUB_ID>';
```

Las tres respuestas observadas:

```json
{"gatewayConfigured":false,"trialsExpired":1,"canceled":0,"renewalsApproved":0,"pendingCharges":0,"retries":0,"exhausted":0,"skippedNoSource":0}
{"gatewayConfigured":false,"trialsExpired":0,"canceled":1,"renewalsApproved":0,"pendingCharges":0,"retries":0,"exhausted":0,"skippedNoSource":0}
{"gatewayConfigured":false,"trialsExpired":0,"canceled":0,"renewalsApproved":0,"pendingCharges":0,"retries":0,"exhausted":0,"skippedNoSource":1}
```

Los caminos que **sí tocan la pasarela** (renovación aprobada, dunning,
`pendingCharges`) necesitan `WOMPI_PRIVATE_KEY`, `WOMPI_PUBLIC_KEY` y
`WOMPI_INTEGRITY_KEY` reales de sandbox.

### 7. Simular el webhook de pagos

El recipe completo (firma SHA256 + `curl`) está en
[docs/wompi.md](./wompi.md#simular-eventos-en-local).

### 8. Tests

```bash
pnpm test apps/web/src/lib/billing apps/web/src/lib/wompi
```

```
 Test Files  16 passed (16)
      Tests  257 passed (257)
```

Incluye los tests estáticos de migraciones (`billing-migration.test.ts`,
`trial-migration.test.ts`, `dunning-migration.test.ts`,
`checkout-migration.test.ts`, `byoa-migration.test.ts`), que parsean el SQL
como texto: si tocás una migración de billing, corré esto antes de commitear.
`pnpm typecheck` completa la verificación.


## Pricing catalog and Free lifecycle (migration 106)

- `free` is an active rolling subscription (`status = 'active'`,
  `trial_ends_at = NULL`, 1-month period, no card/invoice). The signup page
  defaults to Free but still lists all four plans. `start_trial` is idempotent
  and `account_has_module` already grants `crm_ai` (only) to active Free.
- **Checkout**: `runCheckout` rejects `free`/zero-price plans with
  `CheckoutError 400 freePlanNoCheckout` before touching the gateway. An active
  Free subscription **can** upgrade to a paid plan (active paid still returns
  409). Invoices store `plan_id`; the Wompi webhook applies
  `invoice.plan_id ?? sub.plan_id` on activation, fixing pending PSE upgrades.
- **Cron**: `runDailyBilling` skips `is_free` plans (no charges, invoices,
  past_due or notifications).
- **BYOK**: only `business` (`plans.allow_byok = true`). Server-side:
  `POST /api/ai/config` rejects BYOK mode or any BYOK field (`provider`,
  `model`, `base_url`, `api_key`, `embeddings_api_key`, `embedding_model`,
  `embedding_dims`) with 403 `byok_not_allowed` for Free/Starter/Pro/no plan;
  platform mode still works and clears stored BYOK columns. `GET /api/ai/config`
  exposes `allow_byok` and masks a stored BYOK row as `ai_mode: 'platform'`.
  `POST /api/ai/test` returns 403 for plans without BYOK before decrypting any
  key. Runtime `loadAiConfig`/`resolveEmbeddingsConfig` consult
  `account_allows_byok` (fail-closed) and ignore stored BYOK chat/embeddings
  when disallowed, using platform config instead (or `null` if platform is
  off). UI hides BYOK controls and shows the included-AI note for non-Business.
- **AI packs**: `plans.allow_ai_packs` gates `GET /api/billing/addons` and
  add-on checkout. Starter/Pro are eligible; Free and Business are blocked
  (`packs_not_allowed` / `business_unlimited`). The 1-month pack term lives in
  migration 110 (below).
- **Out of scope here** (follow-up changes): `subscriptions.seats` and seat
  purchase UI (`seat-management` 107), paid→Free downgrade member removal,
  single-session (108), conversation over-limit send blocking (109), pack
  expiry semantics (110, now implemented below).
- **Rollback**: migration is expand-only. App rollback is safe (older code
  ignores the new columns). To disable Free operationally:
  `UPDATE plans SET is_active = false WHERE id = 'free';` and review any active
  Free subscriptions or pending invoices carrying `plan_id`. Restoring previous
  tier limits is an explicit `UPDATE plans` (never silently drop columns).

## AI pack 1-month term (migration 110)

Purchased AI conversation packs (+10 conv / $30.000 COP; eligible only on
Starter/Pro via `plans.allow_ai_packs`) now expire **one month after
payment**, not at the end of the calendar month:

- `grant_ai_addon_purchase` (`pending -> paid`) sets `paid_at = now()` and
  `expires_at = now() + interval '1 month'` (Postgres month semantics: Jan 31
  -> Feb 28/29, same time). The old `expires_at > now()` guard on pending rows
  is dropped so delayed 3DS/PSE payments crossing a month boundary still grant;
  replay stays idempotent (`paid` rows untouched).
- Backfill: existing `paid` rows set `expires_at = COALESCE(paid_at,
  created_at) + interval '1 month'`. Pending default expiry is also 1 month
  from creation (placeholder; grant overwrites at payment time).
- `claim_ai_reply_quota` pack eligibility is `status = 'paid' AND expires_at >
  now() AND remaining > 0` — no longer tied to `period = v_period`. Plan quota
  is still consumed first; eligible packs are chosen FIFO by `expires_at`,
  `paid_at`, `id`. Usage rows remain keyed per UTC calendar period.
- `release_ai_reply_quota` refunds +1 only if the pack is still `paid` and
  `expires_at > now()` (regardless of purchase period); expired packs are
  never refunded and double release remains a no-op.
- App: `addOneMonthUtc` mirrors Postgres clamping for pending placeholders;
  approved checkout responses return the DB-authoritative `expires_at`;
  `listRemainingAddonPacks` lists paid unexpired packs from any purchase
  period; UI copy (`messages/{es,en,pt,ko}.json` + `ai_addon_packs.description`)
  says packs expire 1 month after purchase.

## Facturación anual (migración 111)

Anual = **11× mensual** (pagás 11 meses, el 12.º es gratis): Starter
$990.000/año, Pro $1.650.000/año y Business $2.739.000/año (incluye 2 asientos;
asiento extra $759.000/año). Los precios mensuales, trials, límites, BYOK y
packs no cambian.

- **Persistencia**: `billing_interval` (`monthly` | `yearly`, CHECK) en
  `subscriptions`, `checkout_sessions` y `billing_invoices`, default `monthly`
  con backfill de filas existentes. `apply_scheduled_downgrade` resetea a
  `monthly` al pasar a Free (Free es rodante mensual; no hay Free anual).
- **Checkout**: `POST /api/billing/checkout` acepta `interval` (`monthly` |
  `yearly`; ausente = `monthly` por compatibilidad; otro valor → 400
  `invalidInterval`). `runCheckout` calcula `checkoutAmountCop(plan, seats,
  interval)`, guarda `billing_interval` en invoice/suscripción/sesión 3DS y
  abre el período con `+1 mes` o `+1 año` (`plusInterval`). El resume 3DS usa
  SIEMPRE el `billing_interval` persistido en `checkout_sessions` (el body no
  lo pisa), igual que plan y asientos. El reintento same-day actualiza monto,
  `billing_interval` y `period_end` de la invoice existente. Upgrades desde
  Free/trial pueden elegir anual.
- **Webhook**: activa con `billing_interval` y período de la invoice
  (incluido PSE/3DS pendiente); la guarda de no-op compara también el
  intervalo.
- **Cron**: las renovaciones usan `subscriptions.billing_interval` para monto
  (precio anual + asientos extra anuales) y `+1 año`; dunning y reintentos no
  cambian (siguen reintentando la misma invoice por su monto/intervalo).
  Cambios de asientos siguen aplicando a la próxima renovación en el intervalo
  de la suscripción (sin prorrateo).
- **UI**: el grid de planes muestra precio mensual y anual con “o {price} al
  año (1 mes gratis)”, equivalencia mensual + ahorro anual derivados de los
  precios (`price/12` y `monthly×12 − yearly`), bloque único de asiento Business
  (mensual + anual + ahorro) y CTA mensual + CTA anual
  (`/settings/billing/checkout?plan=<id>&interval=yearly`), más la nota
  “Precios en COP · IVA no aplica (servicio excluido de IVA)”. Checkout lee
  `?interval=`, ofrece toggle Mensual / Anual · 1 mes gratis, recalcula total en
  vivo (incluidos asientos Business), muestra disclosure de cobro/renovación
  junto al total y la nota de IVA, y el intervalo en el resumen de éxito.
  Signup lee `?plan=<id>&interval=yearly|monthly` desde /pricing, preselecciona
  el plan/ciclo, muestra resumen y pasa `billing_interval` como metadata
  informativa en planes pagos sin invitación. La card de suscripción y la card
  de uso muestran el ciclo actual (y próxima renovación); el diálogo de asientos
  usa el precio del ciclo. Landing: línea anual mejorada (sin toggle), link
  “Elegir plan anual”, CTA por plan con deep-link, tabla comparativa con filas
  de precio/ahorro/asiento, flow strip WhatsApp→IA→pago→Wompi, reassurance,
  nota de IVA, FAQ q2/q6 abiertas + q7 IVA y términos con art. 476 num. 21 ET
  (4 idiomas en app y landing).
- **IVA (copy)**: Chatteo se comunica como servicio de computación en la nube
  (SaaS) excluido de IVA (ET art. 476 num. 21; Concepto DIAN 13566/2026). Misma
  redacción en landing, billing, checkout y signup: “Precios en COP · IVA no
  aplica (servicio excluido de IVA)”. Si cambia la normativa hay que actualizar
  copy, precios/facturación y términos.
- **Chequeo local**: `supabase/ci/annual-billing-checks.sql` (precios,
  default/CHECK/persistencia, downgrade resetea a monthly) +
  `verify-schema.sql` + `tenant-write-checks.sql` + test estático
  `apps/web/src/lib/billing/annual-billing-migration.test.ts`.

## Relacionado

- [docs/wompi.md](./wompi.md) — pasarela, firmas, BYOA, webhook y simulación local.
- [docs/runbook-billing.md](./runbook-billing.md) — diagnósticos y arreglos manuales.
- `apps/web/src/lib/billing/renewals.ts` — la corrida diaria, comentada paso a paso.
- `apps/web/src/lib/billing/checkout.ts` — primer cobro, 3DS, numeración y activación.
