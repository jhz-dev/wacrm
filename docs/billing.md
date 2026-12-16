# Billing: planes, suscripciones, uso y cobros

La capa comercial (Fase 1) vive en la base de datos y en `src/lib/billing/`.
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
| Trial desde el signup + grants | `supabase/migrations/074_billing_trial_grants.sql` | trigger `on_auth_user_created_trial`; RPCs restringidas a `service_role` |
| Estado de dunning | `supabase/migrations/075_billing_dunning.sql` | `attempts`, `last_attempt_at`, `failure_code`; tipos `billing_*` de `notifications` |
| Estado 3DS | `supabase/migrations/076_checkout_sessions.sql` | `checkout_sessions` |
| Tipos y constantes | `src/lib/billing/types.ts` | enums espejo, `DUNNING_OFFSET_DAYS`, `MAX_CHARGE_ATTEMPTS` |
| Catálogo TS | `src/lib/billing/plans.ts` | espejo del seed (validado por `plans.test.ts`) |
| Lectura de suscripción / gating | `src/lib/billing/subscription.ts`, `require-module.ts` | `getCurrentSubscription`, `hasModule`, `requireModule` |
| Metering | `src/lib/billing/usage.ts` | `incrementUsage`, `getMonthlyUsage` |
| Primer cobro | `src/lib/billing/checkout.ts` | `runCheckout`, numeración, activación |
| Renovaciones / dunning | `src/lib/billing/renewals.ts` | `runDailyBilling` |
| Abstracción de pasarela | `src/lib/billing/gateway.ts` | interfaz `PaymentGateway` + adapter Wompi |
| Rutas HTTP | `src/app/api/billing/{plans,subscription,usage,invoices,checkout,cron}/route.ts` | superficie del panel y del cron |

## Modelo de datos

### `plans` (catálogo, 061)

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | TEXT PK | `starter` \| `pro` \| `business` |
| `name` | TEXT | |
| `price_cop_monthly` | INTEGER | pesos; Wompi `amount_in_cents` = precio × 100 |
| `price_cop_yearly` | INTEGER | nullable |
| `modules` | TEXT[] | `crm_ai`, `collections`, `scheduling`, `dian`, `parser` |
| `max_agents` | INTEGER | NULL = sin límite |
| `max_conversations_mo` | INTEGER | NULL = sin límite |
| `is_active` | BOOLEAN | la política `plans_read_active` solo expone los activos |
| `sort_order` | INTEGER | orden del catálogo |

Seed (migración 061, verificado en la DB local):

| id | mensual | anual | módulos | agentes | conversaciones/mes | trial |
| --- | --- | --- | --- | --- | --- | --- |
| `starter` | 90.000 | 900.000 | `crm_ai`, `collections` | 2 | 1.000 | 15 días |
| `pro` | 150.000 | 1.500.000 | + `scheduling` | sin límite | sin límite | 20 días |
| `business` | 249.000 | 2.490.000 | + `dian`, `parser` | sin límite | sin límite | 20 días |

Precio de Business actualizado por la migración `096_business_price_249k.sql`
(expand-only/idempotente): `price_cop_monthly = 249000`,
`price_cop_yearly = 2490000` COP (10 meses, 2 meses gratis). El seed base de
073 conserva los valores históricos.

Los días de trial por tier salen de `start_trial()` (061) y están espejados en
`TRIAL_DAYS` (`src/lib/billing/plans.ts`).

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
| `conversations` | `src/app/api/whatsapp/webhook/route.ts` (mensaje entrante) |
| `ai_messages` | `src/lib/ai/auto-reply.ts` (respuesta del bot) |
| `payment_links` | `src/lib/wompi/reconcile.ts` (link BYOA pagado) |
| `invoices_dian`, `appointments` | sin uso todavía (Módulos M2/M5, Fase 2) |

### `billing_invoices` (061 + 063)

Nuestras facturas al suscriptor — **no** la factura electrónica DIAN del
cliente final (eso es el módulo M2).

| Columna | Tipo | Notas |
| --- | --- | --- |
| `id` | UUID PK | |
| `account_id` | UUID FK | |
| `subscription_id` | UUID FK → `subscriptions` | nullable (cuentas legacy) |
| `number` | TEXT UNIQUE | clave de reconciliación con el webhook (ver [numeración](#numeración-de-facturas)) |
| `amount_cop` | INTEGER | pesos |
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
`payment_source_id` (la fuente PENDING del gateway), `status`
(`pending` \| `completed`), `expires_at` (1 hora). Existe para que el resume de
3DS no acepte nunca un id de fuente que venga del body del cliente.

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

### `start_trial` — trial por tier

Inserta la suscripción `trialing` con 15 días (starter) o 20 (pro/business).
La llama el trigger `on_auth_user_created_trial` (062) cuando el signup manda
`data.plan`; un signup por invitación no manda plan y por eso no abre trial
(si lo abriera, el data-guard de `redeem_invitation` bloquearía el canje).

```sql
select public.start_trial('<ACCOUNT_ID>', 'pro');
```

Si la cuenta ya tiene una suscripción viva, el índice único parcial rechaza el
segundo trial. Error real:

```
ERROR:  duplicate key value violates unique constraint "subscriptions_one_active_per_account"
DETAIL:  Key (account_id)=(…) already exists.
```

Ese error es **esperable** y el trigger lo degrada a WARNING para no romper el
signup. Si lo ves al operar a mano, significa que la cuenta ya está suscripta:
no insistas, mirá el caso (d) del runbook.

## Gating por módulo en la app

Dos líneas en cualquier route handler:

```ts
const ctx = await requireModule("collections"); // 401 sin sesión, 403 sin módulo
```

Fuera de las rutas HTTP (motor de IA, tools), el gating usa `hasModule()`
directamente — por ejemplo `src/lib/ai/tools/payment-link.ts` y
`src/lib/ai/auto-reply.ts` consultan `collections` antes de cobrar por chat.

## Cron de renovaciones

**Por qué es obligatorio:** Wompi no cobra solo las fuentes tokenizadas. Cada
cargo recurrente lo inicia el comercio con `POST /transactions` +
`payment_source_id` (protocolo 3RI). Sin cron no hay renovaciones.

`runDailyBilling()` (`src/lib/billing/renewals.ts`) hace, en orden:

1. trials vencidos → `past_due` + notificación.
2. `cancel_at_period_end` vencidas → `canceled`.
3. vencidas sin fuente tokenizada → `past_due` + notificación.
4. vencidas con fuente → busca o crea la invoice del período nuevo y cobra (3RI).
5. dunning sobre esa invoice: intento inicial + reintentos en días 1/3/5.

### Endpoint

```
GET /api/billing/cron
Header: x-cron-secret: <AUTOMATION_CRON_SECRET>
maxDuration: 60s
```

El secreto se compara con `AUTOMATION_CRON_SECRET` vía `timingSafeEqual`
(mismo patrón que `/api/automations/cron` y `/api/flows/cron`).

| Respuesta | Cuándo |
| --- | --- |
| `503 {"error":"cron not configured"}` | `AUTOMATION_CRON_SECRET` no está definido |
| `401 {"error":"Unauthorized"}` | header ausente o distinto |
| `200` + reporte | corrida OK (aunque no haya nada que hacer) |
| `500` | fallo de la corrida o de la pasarela |

Correrlo a mano es **seguro**: la corrida es idempotente (ver abajo).

### Reporte

```bash
curl -sS -H "x-cron-secret: $AUTOMATION_CRON_SECRET" http://localhost:3000/api/billing/cron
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

Constantes en `src/lib/billing/types.ts`:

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
curl -sS -H "x-cron-secret: $AUTOMATION_CRON_SECRET" http://localhost:3000/api/billing/cron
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
pnpm test src/lib/billing src/lib/wompi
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

## Relacionado

- [docs/wompi.md](./wompi.md) — pasarela, firmas, BYOA, webhook y simulación local.
- [docs/runbook-billing.md](./runbook-billing.md) — diagnósticos y arreglos manuales.
- `src/lib/billing/renewals.ts` — la corrida diaria, comentada paso a paso.
- `src/lib/billing/checkout.ts` — primer cobro, 3DS, numeración y activación.
