# Runbook de billing y cobros

Procedimientos de soporte para la capa comercial (Fase 1). Cada caso trae el
diagnóstico y el arreglo con SQL/comandos listos para copiar, verificados contra
las migraciones `061`–`068` y corridos de verdad sobre un stack local.

Contexto necesario: [docs/billing.md](./billing.md) (modelo de datos, estados,
cron) y [docs/wompi.md](./wompi.md) (firmas, webhook, simulación de eventos).

## Reglas antes de tocar nada

1. **Toda escritura manual se registra.** Sin excepción. Plantilla al final de
   esta sección.
2. **Jamás edites `usage_counters` a mano sin anotar el motivo** (ticket, fecha,
   operador, valor anterior, valor nuevo y por qué). Los contadores son
   contabilidad: un número corregido sin rastro deja la cuenta inauditable.
3. **`SELECT` antes de `UPDATE`.** Y cuando haya duda, previsualizá dentro de
   una transacción:

   ```sql
   begin;
   update … ;
   select … ;   -- ¿es lo que esperabas?
   rollback;    -- o commit;
   ```

4. **Los estados terminales no se pisan.** `billing_invoices.paid`/`void`/`failed`
   y `payment_links.paid` son terminales a propósito: si entró plata sobre algo
   ya cerrado, la decisión es humana (reembolso o re-aplicación), no un UPDATE.
5. **No inventes números de factura con prefijo `SUB-<año>-`.** Rompen la
   secuencia del cron de renovaciones (detalle y prueba en
   [docs/billing.md](./billing.md#numeración-de-facturas)). Para ajustes usá
   `AJUSTE-<año>-<seq>`.
6. **No toques** `subscriptions.gateway_source_token` ni `gateway_customer_id`
   (los escribe el checkout), ni `plans` (es catálogo global: un precio distinto
   para un tenant se resuelve con una factura de ajuste, no con el catálogo).
7. **Las tablas de billing son SELECT-only para clientes.** Cualquier escritura
   va por service role: psql como `postgres` (que tiene `BYPASSRLS`) o el SQL
   editor del proyecto. Nunca intentes "arreglar" algo desde el browser con la
   clave `anon`.
8. **En producción, diagnosticá en read-only** y escribí solo con ticket abierto.

### Plantilla de registro de escritura manual

Pegala en el ticket por cada escritura:

```
Fecha/hora (UTC) : 2026-12-11 00:30
Operador         : @juan
Tenant           : account_id=<uuid> (cliente@ejemplo.com)
Ticket / motivo  : #1234 — cliente pagó por transferencia y el webhook no llegó
Tabla y fila     : billing_invoices id=<uuid> (number=SUB-2026-000123)
Valor anterior   : status='open', attempts=2, failure_code='DECLINED: …'
Valor nuevo      : status='paid', paid_at='2026-12-10 18:00:00+00'
SQL ejecutado    : <pegar el statement exacto>
Efectos colaterales: suscripción pasada a active + períodos 2026-12-11 → 2027-01-11
Verificación     : <salida del SELECT posterior>
```

## Acceso a la base

```bash
# local — psql del host
psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres"

# local — sin psql instalado: el cliente del contenedor
docker exec -it supabase_db_wacrm psql -U postgres -d postgres

# local — vía CLI (JSON; UN statement por invocación)
supabase db query "select id, plan_id, status from subscriptions;"
supabase db query --read-only --file diagnostico.sql

# remoto (proyecto linkeado) — diagnóstico de solo lectura
supabase db query --remote --read-only --file diagnostico.sql
```

Los logs de la app están en la terminal de `pnpm dev`, o en
`docker compose --env-file .env.local logs -f app` si corre con Compose, o en
el panel del host (Vercel/Render/…). Todos los greps de este runbook son sobre
esos logs.

### Resolver el tenant

Casi todo arranca con el email del dueño:

```sql
select a.id as account_id, a.name as cuenta, p.email, p.account_role
from accounts a
join profiles p on p.account_id = a.id
where p.email = 'cliente@ejemplo.com';
```

```
              account_id              |       cuenta        |        email        | account_role
--------------------------------------+---------------------+---------------------+--------------
 14cae1ab-b5cf-4d72-a5e1-2ceab92666b3 | duenio@ejemplo.test | duenio@ejemplo.test | owner
```

En lo que sigue, `<ACCOUNT_ID>` es ese uuid.

---

## (a) Verificar el estado de un tenant

### Manual payments (transferencia / Bre-B, migración 113)

Both manual-payment flags are seeded OFF. Enabling is explicit and
per-flag: a global `UPDATE feature_flags SET default_enabled = true` or a
targeted `feature_flag_rules` row (account/user/plan/rollout) — keep the
`payments.bank_transfer` entitlement (Starter/Pro/Business) as the second
gate. Receipt review (Slice 2) uses its own flag/entitlement
`payments_receipt_review_enabled` + `payments.receipt_review`; keep it
OFF until approved. See [docs/manual-payments.md](./manual-payments.md)
for SQL and checks.

```sql
-- Inspect effective state (both must be true for the UI/API/AI tool).
select f.key,
       f.default_enabled,
       public.account_has_feature('<ACCOUNT_ID>', f.key) as entitled
from feature_flags f
where f.key in ('payments_bank_transfer_enabled', 'payments_receipt_review_enabled');

-- Canary: enable bank transfer for one account only.
insert into feature_flag_rules (flag_key, subject_type, subject_id, enabled)
values ('payments_bank_transfer_enabled', 'account', '<ACCOUNT_ID>', true);
```

Do not log account numbers, ID numbers, holder names or receipt contents
when investigating a tenant; use request/bank-account/receipt IDs only.

### Suscripción viva + plan contratado

```sql
select s.id as subscription_id, s.plan_id, pl.name as plan, s.status,
       s.billing_interval, s.trial_ends_at,
       s.current_period_start, s.current_period_end,
       s.cancel_at_period_end, s.payment_provider,
       (s.gateway_source_token is not null) as tiene_fuente,
       pl.price_cop_monthly, pl.modules, pl.max_agents, pl.max_conversations_mo
from subscriptions s
join plans pl on pl.id = s.plan_id
where s.account_id = '<ACCOUNT_ID>'
  and s.status in ('trialing','active','past_due');
```

Sin fila ⇒ la cuenta nunca se suscribió (legacy) o la suscripción está
`canceled`. Historial completo: sacá el filtro de `status`.

> **Clave y verificado:** el gate de módulos (`account_has_module`) solo acepta
> `trialing` no vencido y `active`. Una suscripción `past_due` o `canceled`
> **no tiene ningún módulo**: el tenant no solo "debe", directamente no puede
> usar IA ni cobranza. Si el reporte es "no me funciona nada", mirá el status
> primero.

```sql
select public.account_has_module('<ACCOUNT_ID>', 'crm_ai')      as crm_ai,
       public.account_has_module('<ACCOUNT_ID>', 'collections') as collections,
       public.account_has_module('<ACCOUNT_ID>', 'scheduling')  as scheduling;
```

### Uso del mes vs. límites

```sql
select uc.metric, uc.used
from usage_counters uc
where uc.account_id = '<ACCOUNT_ID>'
  and uc.period = date_trunc('month', now())::date
order by uc.metric;
```

El período es el primer día del mes en **UTC**. Para otro mes:
`uc.period = '2026-11-01'`.

### Facturas

```sql
select i.number, i.status, i.amount_cop, i.attempts, i.last_attempt_at,
       i.due_date, i.failure_code, i.gateway_transaction_id,
       i.period_start, i.period_end, i.paid_at
from billing_invoices i
where i.account_id = '<ACCOUNT_ID>'
order by i.created_at desc;
```

Salida real de un tenant con historial completo (los cuatro estados):

```
                        number                         | status | amount_cop | attempts |    last_attempt_at     |                   failure_code
-------------------------------------------------------+--------+------------+----------+------------------------+-------------------------------------------------------
 SUB-2026-000003                                       | failed |     150000 |        4 | 2026-09-16 12:00:00+00 | DECLINED: Tarjeta vencida
 SUB-2026-000001                                       | paid   |     150000 |        1 | 2026-11-11 12:00:00+00 |
 SUB-2026-000002                                       | paid   |     150000 |        2 | 2026-12-12 12:00:00+00 |
 SUB-ACC-14cae1ab-…-20261010                           | void   |     150000 |        1 |                        | VOIDED: reemplazada por un checkout más reciente
```

### Eventos del gateway

```sql
select e.event_id, e.event, e.environment, e.received_at, e.processed_at,
       e.payload->'data'->'transaction'->>'reference'       as referencia,
       e.payload->'data'->'transaction'->>'status'          as txn_status,
       e.payload->'data'->'transaction'->>'payment_link_id' as payment_link_id
from wompi_events e
where e.payload->'data'->'transaction'->>'reference' like 'SUB-%'
   or e.payload->'data'->'transaction'->>'payment_link_id' is not null
order by e.received_at desc
limit 20;
```

Historia de cobros de una factura (recorta el sufijo `-R<n>` igual que el
webhook):

```sql
select e.event_id, e.received_at, e.processed_at,
       e.payload->'data'->'transaction'->>'reference' as referencia,
       e.payload->'data'->'transaction'->>'status'    as txn_status
from wompi_events e
where regexp_replace(
        coalesce(e.payload->'data'->'transaction'->>'reference',''),
        '-R\d+$', ''
      ) = 'SUB-2026-000002'
order by e.received_at desc;
```

### Links de cobro BYOA

```sql
select pl.id, pl.gateway_link_id, pl.name, pl.amount_cents, pl.status,
       pl.sent_at, pl.paid_at, c.name as contacto, pl.request_id
from payment_links pl
left join contacts c on c.id = pl.contact_id
where pl.account_id = '<ACCOUNT_ID>'
order by pl.created_at desc;
```

Y si el problema es BYOA, también el estado de la conexión:

```sql
select account_id, public_key, status,
       (private_key_enc is not null)    as tiene_llave_privada,
       (webhook_secret_enc is not null) as tiene_webhook_secret,
       updated_at
from wompi_configs
where account_id = '<ACCOUNT_ID>';
```

Sin `tiene_webhook_secret = t`, **todo** evento BYOA de esa cuenta se rechaza
con 401 (fail-closed). Se carga en Ajustes → Pagos.

### Lectura rápida

| `subscriptions.status` | `tiene_fuente` | `billing_invoices` | Diagnóstico |
| --- | --- | --- | --- |
| `trialing` | — | sin facturas | normal: trial en curso |
| `active` | sí | última `paid` | sano |
| `active` | sí | última `open` con `attempts` 1..3 | dunning en curso, esperar días 1/3/5 |
| `past_due` | **no** | `open`/`failed` | el cliente nunca tokenizó tarjeta → debe pasar por checkout (caso b) |
| `past_due` | sí | `failed` con `attempts = 4` | dunning agotado → caso b/c |
| `past_due` | sí | `paid` del período vigente | desincronización → el cron la cura; si no, caso "invoice paid" |
| `canceled` | — | — | baja definitiva; para reactivar, checkout de nuevo |

---

## (b) El tenant no puede pagar

### Paso 1 — diagnóstico

```sql
-- facturas vivas y su estado de cobro
select number, status, amount_cop, attempts, last_attempt_at, due_date,
       failure_code, gateway_transaction_id, period_start, period_end
from billing_invoices
where account_id = '<ACCOUNT_ID>'
  and status in ('open','failed')
order by created_at desc;

-- ¿el cron puede tomar esa factura? (período + fuente + status)
select s.id as subscription_id, s.status, s.current_period_end::date as vence,
       i.number, i.status as invoice_status, i.attempts, i.period_start,
       (s.gateway_source_token is not null)          as tiene_fuente,
       (i.period_start = s.current_period_end::date) as el_cron_la_toma
from subscriptions s
join billing_invoices i on i.subscription_id = s.id
where s.account_id = '<ACCOUNT_ID>'
  and s.status in ('active','past_due')
order by i.created_at desc;

-- eventos entrados pero NO procesados
select event_id, event, received_at,
       payload->'data'->'transaction'->>'reference'       as referencia,
       payload->'data'->'transaction'->>'payment_link_id' as payment_link_id,
       payload->'data'->'transaction'->>'status'          as txn_status
from wompi_events
where processed_at is null
order by received_at desc;
```

### Paso 2 — clasificar la causa

| Evidencia | Causa | Acción |
| --- | --- | --- |
| `failure_code` = `DECLINED: <mensaje>` y `attempts < 4` | rechazo del banco, dunning sigue | esperar el día 1/3/5, o caso (c) para adelantar |
| `status = 'failed'`, `attempts = 4` | dunning agotado | reabrir la factura (abajo) o cobrar por otro medio |
| `tiene_fuente = f` | nunca tokenizó tarjeta | **no hay arreglo por DB**: el cliente debe hacer checkout (Ajustes → Facturación). El cron solo lo pasa a `past_due` |
| `el_cron_la_toma = f` | la factura no corresponde al período que el cron factura | no la va a tocar nunca; decidir a mano (void + nueva, o cobro manual) |
| `gatewayConfigured: false` en el reporte del cron | faltan `WOMPI_*` en el env del deploy | configuración del entorno, no del tenant |
| `processed_at is null` en `wompi_events` | el evento entró y el procesamiento falló a mitad | re-procesar (abajo) |
| 401 en el log del webhook + cuenta BYOA | sin `webhook_secret_enc`, o link huérfano | caso "link huérfano" |

### Paso 3 — re-procesar un evento con `processed_at NULL`

⚠ **Ojo con la intuición acá.** `processed_at NULL` marca "quedó a medio
procesar", pero **re-enviar el evento tal cual NO lo reprocesa**: la capa 1 de
idempotencia es el ledger, y el `event_id`
(`"<event>:<transaction.id>:<timestamp>"`) ya existe ⇒ `recordEvent` lo ignora
con `evento duplicado ignorado`. Lo mismo pasa con los reintentos automáticos de
Wompi: son el mismo evento. Verificado en local:

```
[wompi webhook] evento duplicado ignorado: transaction.updated:6666-6666-6666:1765400000010
```

Dos vías, en este orden de preferencia:

**Vía 1 — borrar la fila del ledger y re-enviar.** Primero copiá el payload al
ticket (al borrar perdés la auditoría; por eso la regla de registro):

```sql
-- 1) guardar el payload en el ticket
select event_id, received_at, payload
from wompi_events
where event_id = '<EVENT_ID>';

-- 2) borrar la fila
delete from wompi_events where event_id = '<EVENT_ID>';
```

Y re-enviar el evento firmado con el `curl` de
[docs/wompi.md](./wompi.md#simular-eventos-en-local) (rama suscripción o BYOA
según corresponda). Verificado: tras borrar la fila, el mismo evento se procesa
de nuevo.

```
failure_code=DECLINED: Fondos insuficientes   ← tras el re-envío
```

**Vía 2 — aplicar el efecto a mano** cuando el re-envío no es posible (secreto
BYOA indisponible, transacción vieja). Para una factura:

```sql
begin;
update billing_invoices
   set status = 'paid',
       paid_at = '<finalized_at de la transacción>',
       gateway_transaction_id = '<TXN_ID>',
       failure_code = 'PAGADO MANUAL: <motivo> (ticket #…)'
 where number = '<NUMERO_INVOICE>'
   and status in ('open','failed');

update subscriptions
   set status = 'active',
       current_period_start = '<period_start de la invoice>'::timestamptz,
       current_period_end   = '<period_end de la invoice>'::timestamptz
 where account_id = '<ACCOUNT_ID>'
   and status in ('trialing','past_due');
commit;
```

Es exactamente lo que haría el webhook en un `APPROVED` — por eso conviene
marcar también `wompi_events.processed_at` si dejás la fila:

```sql
update wompi_events
   set processed_at = now()
 where event_id = '<EVENT_ID>';
```

### Paso 4 — reabrir un dunning agotado

Solo si el cliente va a pagar con **la misma fuente tokenizada** (si cambia de
tarjeta, el camino correcto es un checkout nuevo desde la UI):

```sql
begin;
update billing_invoices
   set status = 'open',
       attempts = 0,
       last_attempt_at = null,
       failure_code = 'RESET manual: <motivo> (ticket #…)'
 where id = '<INVOICE_ID>'
   and status = 'failed';
select number, status, attempts, last_attempt_at, failure_code
from billing_invoices where id = '<INVOICE_ID>';
rollback;  -- o commit;
```

Condiciones para que el cron la cobre en la corrida siguiente (todas
necesarias): `subscriptions.status in ('active','past_due')`,
`current_period_end < now()`, `gateway_source_token` presente,
`el_cron_la_toma = t` en la consulta del paso 1, y pasarela configurada.
`attempts = 0` + `last_attempt_at = null` habilitan el intento inmediato
(offset `[0] = 0` días sobre `period_start`).

### Paso 5 — verificar

```bash
curl -sS -H "x-cron-secret: ${BILLING_CRON_SECRET:-$AUTOMATION_CRON_SECRET}" http://localhost:3000/api/billing/cron
```

Y releé el estado con las consultas del caso (a).

---

## (c) Reintentar cobro manual

El cron **es** el reintento manual: es idempotente, así que correrlo a mano es
seguro.

```bash
curl -sS -H "x-cron-secret: $AUTOMATION_CRON_SECRET" \
  http://localhost:3000/api/billing/cron
```

(`BILLING_CRON_SECRET` o el fallback `AUTOMATION_CRON_SECRET` está en `.env.local` / en las variables del deploy.
En producción cambiá la URL por el dominio público.)

Respuesta real:

```json
{"gatewayConfigured":false,"trialsExpired":1,"canceled":0,"renewalsApproved":0,"pendingCharges":0,"retries":0,"exhausted":0,"skippedNoSource":0}
```

Qué esperar y qué no:

| Situación | Resultado |
| --- | --- |
| secret ausente en el env | `503 {"error":"cron not configured"}` |
| secret incorrecto | `401 {"error":"Unauthorized"}` |
| sin claves `WOMPI_*` | corre, pero **no cobra**: `gatewayConfigured:false` |
| factura ya intentada hoy | la salta (`last_attempt_at` del mismo día) |
| día de dunning que todavía no llegó | la salta (offsets 0/1/3/5 sobre `period_start`) |
| `attempts >= 4` | la salta (ciclo agotado) |
| vencida sin fuente | `skippedNoSource++` **y notifica otra vez** al owner |

Dos consecuencias prácticas:

- Correrlo varias veces el mismo día **no** double-cobra, pero **sí** acumula
  notificaciones `billing_payment_failed` en tenants sin fuente tokenizada.
  Una corrida por día.
- Para forzar un cobro hoy hay que resetear `attempts`/`last_attempt_at` (caso
  b, paso 4) y registrarlo.

Alternativa desde el producto: el checkout manual con otra tarjeta reusa la
factura del día con referencia `-R<n>`, y comparte el tope de 4 intentos por
ciclo (al llegar al tope responde 409).

---

## (d) Cambio de tier manual

### Antes

```sql
select id, plan_id, status, trial_ends_at, current_period_start,
       current_period_end, cancel_at_period_end, gateway_source_token
from subscriptions
where account_id = '<ACCOUNT_ID>'
  and status in ('trialing','active','past_due');

select id, name, price_cop_monthly, modules
from plans order by sort_order;
```

### Cambio

```sql
begin;

update subscriptions
   set plan_id = 'business'
 where id = '<SUB_ID>'
   and status in ('trialing','active','past_due');

select id, plan_id, status, current_period_end, gateway_source_token
from subscriptions where id = '<SUB_ID>';

rollback;  -- o commit;
```

El gating cambia **en el acto**: `account_has_module` lee
`plans.modules` vivo. Verificado sobre un tenant `pro` pasado a `business`:

```
       caso        | dian | parser | crm_ai
-------------------+------+--------+--------
 con status=active | t    | t      | t
 con status=past_due | f  | f      | f      ← past_due no tiene NINGÚN módulo
```

### Factura de ajuste

Subida de tier a mitad de período: cobrá la diferencia con una factura propia.
El prefijo importa (ver regla 5):

```sql
begin;

insert into billing_invoices
  (account_id, subscription_id, number, amount_cop, status, period_start, period_end, due_date)
values
  ('<ACCOUNT_ID>', '<SUB_ID>', 'AJUSTE-2026-0001', 50000, 'open',
   date_trunc('month', now())::date,
   (date_trunc('month', now()) + interval '1 month')::date,
   (now() + interval '5 days')::date);

select number, status, amount_cop, period_start, period_end, due_date
from billing_invoices where number like 'AJUSTE-%';

rollback;  -- o commit;
```

```
      number      | status | amount_cop | period_start | period_end |  due_date
------------------+--------+------------+--------------+------------+------------
 AJUSTE-2026-0001 | open   |      50000 | 2026-12-01   | 2027-01-01 | 2026-12-16
```

Si además hay que anular una factura `open` (por ejemplo un intento de checkout
que quedó colgado), el UPDATE es **condicional** para no pisar un cobro que
acredite el webhook entre el SELECT y el UPDATE:

```sql
update billing_invoices
   set status = 'void',
       failure_code = 'VOIDED: ajuste manual — <motivo> (ticket #…)'
 where number = '<NUMERO_INVOICE>'
   and status = 'open';
```

Si devuelve `UPDATE 0`, la factura ya no estaba `open`: no insistas, mirá qué
pasó (probablemente se pagó).

### Qué NO tocar en un cambio de tier

| No tocar | Por qué |
| --- | --- |
| `gateway_source_token`, `gateway_customer_id` | los escribe el checkout; tocarlos rompe los cobros 3RI del mes siguiente |
| `trial_ends_at` | alterar la duración del trial a mano falsea la métrica de conversión |
| `current_period_start` / `current_period_end` | definen qué factura toma el cron; moverlos sin mover las facturas desincroniza el ciclo |
| `amount_cop` de facturas `paid`/`void` | es historial contable; la diferencia va en una factura de ajuste |
| `plans` (precios, módulos) | es catálogo **global**: cambia para todos los tenants y además deriva en código (abajo) |
| `usage_counters` | regla 2: solo con motivo registrado |
| `status` (salvo que sea la intención explícita) | `past_due`/`canceled` cortan todos los módulos; pasar a `active` a mano sin cobro es regalar servicio |

### Cambios de precio globales

El precio de runtime vive en la tabla `plans`, pero hay un espejo TypeScript
(`apps/web/src/lib/billing/plans.ts`) que `apps/web/src/lib/billing/plans.test.ts` valida
**contra el texto de las migraciones 106 + 111** (la landing tiene su propio
espejo en `apps/landing/lib/billing/plans.ts`). Un cambio de precios requiere las
tres cosas: migración nueva, `plans.ts` actualizado (app y landing) y el origen
que parsea el test. No es un arreglo de soporte: es un cambio de código con PR.

---


## Caso nuevo: cuenta Free (gratis para siempre, migración 106)

- Free es una suscripción `active` rodante (`plan_id = 'free'`,
  `trial_ends_at IS NULL`) creada por el signup (`start_trial(account,'free')`).
  No tiene tarjeta, factura ni vencimiento de trial; el cron la ignora por
  `plans.is_free = true`. No la pases a `past_due` a mano.
- El upgrade Free → pago es un checkout normal: la invoice guarda
  `plan_id` destino y el webhook lo aplica (también con PSE pendiente). Si una
  invoice PSE aprobada quedó con el plan viejo por un deploy anterior,
  verificá `billing_invoices.plan_id` y re-aplicá la activación con el caso (b).
- BYOK solo Business: si un tenant Free/Starter/Pro pide "usar mi propia clave",
  la política es 403 (`account_allows_byok` false). No cambies `plans.allow_byok`
  para un tenant: es catálogo global.
- Packs IA: solo Starter/Pro (`allow_ai_packs = true`). Free/Business reciben
  409; no se venden packs en Free para evitar arbitraje.
- Vigencia de packs IA (110): 1 mes desde el **pago** (`expires_at = paid_at +
  interval '1 month'`, p. ej. 31 ene → 28/29 feb). El webhook/checkout que
  concede un pending demorado (3DS/PSE) fija `paid_at`/`expires_at` en ese
  momento; un replay de grant devuelve false sin tocar la fila. `claim` y
  `release` no filtran por `period`: consumen cualquier pack `paid` con
  `expires_at > now()` y `remaining > 0` (FIFO por vencimiento), y un pack
  vencido no se consume ni se reembolsa al liberar.
- Para desactivar Free operativamente: `UPDATE plans SET is_active = false
  WHERE id = 'free';` (documentar en el ticket y revisar suscripciones Free
  activas). La reversión completa del catálogo es un `UPDATE plans` explícito;
  no borres columnas (migración expand-only).

## Casos nuevos

### 1. Invoice `paid` sin suscripción viva

Limitación conocida: `activateSubscription()` en el webhook no crea la
suscripción si no existe (`TODO(T3B.4)`). Pasa cuando una cuenta legacy falló en
la activación sincrónica del checkout (que deja la invoice `void` + 500) o
cuando un PSE se acredita por webhook sin suscripción previa.

En el log:

```
[wompi webhook] invoice <uuid> pagada sin suscripción viva
```

Diagnóstico:

```sql
select i.id, i.number, i.status, i.subscription_id, i.period_start, i.period_end,
       s.id as sub_viva, s.status as sub_status
from billing_invoices i
left join subscriptions s
       on s.account_id = i.account_id
      and s.status in ('trialing','active','past_due')
where i.account_id = '<ACCOUNT_ID>'
  and i.status = 'paid'
order by i.created_at desc;
```

Si `sub_viva` es NULL, el cliente pagó y no tiene servicio. Arreglo (crea la
suscripción **solo si no hay una viva**, y la linkea a la factura):

```sql
begin;

with inv as (
  select * from billing_invoices where id = '<INVOICE_ID>' and status = 'paid'
), nueva as (
  insert into subscriptions
    (account_id, plan_id, status, trial_ends_at,
     current_period_start, current_period_end, payment_provider)
  select i.account_id, '<PLAN_ID>', 'active', null,
         i.period_start::timestamptz, i.period_end::timestamptz, 'wompi'
  from inv i
  where not exists (
    select 1 from subscriptions s
    where s.account_id = i.account_id
      and s.status in ('trialing','active','past_due')
  )
  returning id
)
update billing_invoices b
   set subscription_id = n.id
  from nueva n
 where b.id = '<INVOICE_ID>';

select id, plan_id, status, current_period_start::date, current_period_end::date
from subscriptions
where account_id = '<ACCOUNT_ID>' and status in ('trialing','active','past_due');

rollback;  -- o commit;
```

Verificado: crea la suscripción `active` con los períodos de la factura y deja
`billing_invoices.subscription_id` apuntando a ella. El `where not exists`
protege contra el índice único parcial
(`subscriptions_one_active_per_account`): si ya hay una viva, no hace nada.

`<PLAN_ID>` sale del plan que el cliente contrató (mirá el monto de la factura
contra `plans.price_cop_monthly`).

### 2. `LEDGER_INSERT_FAILED` en el webhook BYOA

El INSERT a `wompi_events` falló, así que el evento **no quedó registrado en
ningún lado**: no hay fila, no hay efecto, y los reintentos de Wompi volverán a
fallar igual si la causa (DB caída, timeout) persiste.

Marca greppable en el log:

```bash
# Docker Compose
docker compose --env-file .env.local logs app | grep -n "LEDGER_INSERT_FAILED"

# dev server local (escribe a stdout; si lo corrés redirigido, grepeá el archivo)
pnpm dev > /tmp/wacrm-dev.log 2>&1
grep -n "LEDGER_INSERT_FAILED" /tmp/wacrm-dev.log
```

El log CRÍTICO trae el contexto mínimo en JSON: `eventId`, `eventName`, `error`
y, cuando la rama BYOA lo conoce, `accountId`, `linkId`, `paymentLinkId`,
`txnStatus`.

Re-proceso:

1. Copiá ese JSON al ticket (es la única copia del evento).
2. Arreglá la causa (conexión a la DB, `ENCRYPTION_KEY` rotada que hace fallar
   `getWompiSecrets`, etc.).
3. Si Wompi todavía está en su ventana de reintentos (3 en 24 h), no hagas
   nada: al no existir la fila, el próximo delivery se procesa como nuevo.
4. Si la ventana pasó, re-enviá el evento a mano con el `curl` firmado de
   [docs/wompi.md](./wompi.md#rama-byoa) — necesitás el secreto de eventos de la
   cuenta (receta de descifrado en el apéndice).
5. Verificá el efecto en `payment_links` y en `wompi_events`.

### 3. `APPROVED` sobre un link `void`/`canceled` (o una invoice `void`)

Entró plata real sobre algo que el negocio ya cerró. El código **no** lo pisa:
loguea CRÍTICO y no cambia el estado. Son decisiones humanas.

Logs posibles:

```
[wompi webhook][BYOA][CRÍTICO] APPROVED (txn …) sobre link … en estado TERMINAL 'canceled' (cuenta …) — no se marca paid; requiere revisión manual (reembolso o reapertura)
[wompi webhook][BYOA][CRÍTICO] VOIDED (txn …) sobre link … YA PAGADO (cuenta …) — paid es terminal, no se modifica; requiere revisión manual
[wompi webhook][CRÍTICO] cobro APPROVED (txn …) sobre invoice … VOIDADA — no se marca paid ni se activa; requiere reembolso manual
```

Procedimiento:

1. **Confirmá la plata** en el dashboard de Wompi (nuestro para suscripciones,
   el del cliente para BYOA) con el `gateway_transaction_id` / `txn id` del log.
   El log no prueba que el cobro exista: prueba que Wompi lo informó.
2. **No hay API de reembolso en este código.** El reembolso se hace a mano en el
   panel de Wompi (o por transferencia, según el merchant). Registrá el
   comprobante en el ticket.
3. Si en vez de reembolsar corresponde **honrar el cobro** (el cliente quería
   pagar y el link se había cerrado por error), reabrí y dejá que el webhook
   corra los efectos:

   ```sql
   begin;
   update payment_links
      set status = 'open',
          paid_at = null
    where id = '<LINK_ID>'
      and status <> 'paid';
   -- el evento original ya está en el ledger: para que vuelva a procesarse
   delete from wompi_events where event_id = '<EVENT_ID>';
   commit;
   ```

   Después re-enviá el evento firmado (o esperá el reintento de Wompi si aún
   está en ventana). Ojo con los efectos duplicados: si una corrida parcial ya
   había marcado el deal `won`, mandado el WhatsApp al pagador o sumado al
   contador, el re-proceso los vuelve a ejecutar. Revisá antes y anotá en el
   ticket.

4. Para una **invoice `void`** con cobro aprobado no hay reapertura automática:
   o se reembolsa, o se aplica a mano contra la suscripción (caso 1) creando una
   factura nueva con número `AJUSTE-…` que refleje el pago recibido.

### 4. Link huérfano pagado (401 forever)

Un link creado en Wompi cuya fila local **no existe** en `payment_links` (falló
el INSERT, o se perdió en una carrera por `request_id`). Consecuencia: el
webhook no encuentra la fila por `gateway_link_id`, cae a la rama de
suscripción, y ahí la firma no valida porque el evento está firmado con el
secreto **del cliente**, no con `WOMPI_WEBHOOK_SECRET`. Devuelve 401 una y otra
vez, para siempre.

Síntomas:

```
[collections createCollectionLink] insert failed; orphan gateway link: <GATEWAY_LINK_ID> …
[collections createCollectionLink] unique race on request_id; orphan gateway link: <GATEWAY_LINK_ID>
[wompi webhook] firma inválida — evento rechazado          ← 401 de la rama suscripción
```

Y del lado del cliente: el link aparece pagado en su dashboard de Wompi, pero en
el panel de Chatteo no existe.

Diagnóstico (confirmá que la fila realmente no está):

```sql
select id, account_id, gateway_link_id, status
from payment_links
where gateway_link_id = '<GATEWAY_LINK_ID>';
```

**Reconciliación — opción A (preferida, si Wompi aún reintenta):** crear la fila
en `open` y dejar que el próximo delivery la procese completo (deal `won`,
contador, WhatsApp al pagador, alerta in-app).

```sql
begin;
insert into payment_links
  (account_id, contact_id, deal_id, gateway_link_id, name,
   amount_cents, currency, status, paid_at)
values
  ('<ACCOUNT_ID>', '<CONTACT_ID o NULL>', '<DEAL_ID o NULL>',
   '<GATEWAY_LINK_ID>', '<concepto del cobro>',
   <monto_en_centavos>, 'COP', 'open', null);
select id, gateway_link_id, status from payment_links
where gateway_link_id = '<GATEWAY_LINK_ID>';
rollback;  -- o commit;
```

El `account_id` sale del contexto del ticket (el log del INSERT huérfano no lo
trae); el monto, el concepto y el pagador, del dashboard de Wompi del cliente o
del payload guardado en el log del webhook. Verificado: la fila insertada hace
que el evento siguiente tome la rama BYOA y se acredite normal.

Requisito: la cuenta debe tener `webhook_secret_enc` cargado (si no, seguís en
401 — ver el caso del apartado anterior y Ajustes → Pagos).

**Opción B (reintentos agotados):** insertar la fila directamente en `paid` y
aplicar los efectos a mano.

```sql
begin;

insert into payment_links
  (account_id, contact_id, deal_id, gateway_link_id, name,
   amount_cents, currency, status, paid_at)
values
  ('<ACCOUNT_ID>', '<CONTACT_ID o NULL>', '<DEAL_ID o NULL>',
   '<GATEWAY_LINK_ID>', '<concepto>', <monto_en_centavos>, 'COP', 'paid',
   '<finalized_at de la transacción>');

-- deal ganado (si el link tenía deal anclado)
update deals set status = 'won'
 where id = '<DEAL_ID>' and account_id = '<ACCOUNT_ID>';

-- metering: SIEMPRE por la RPC, nunca UPDATE directo a usage_counters
select public.increment_usage('<ACCOUNT_ID>', 'payment_links'::billing_metric, 1);

-- alerta in-app al owner
insert into notifications (account_id, user_id, type, title, body, contact_id)
select '<ACCOUNT_ID>', a.owner_user_id, 'payment_link_paid',
       'Pago recibido',
       'Reconciliación manual de link <GATEWAY_LINK_ID> (ticket #…)',
       '<CONTACT_ID o NULL>'
from accounts a where a.id = '<ACCOUNT_ID>';

commit;
```

Si además el pagador se quedó sin su confirmación por WhatsApp, mandala desde el
inbox a mano: el texto del sistema es
`¡Confirmamos tu pago! Recibimos <monto> por "<concepto>". ¡Gracias por tu compra.`

#### Recordatorios de cobranza del deal

Si el link huérfano iba anclado a un deal con vencimiento, la creación automática
programó los recordatorios Ley 2300 (día −2/+1/+3) y el cobro acreditado **no** los
canceló (ese efecto vive en la rama BYOA del webhook, que nunca corrió). Mirá qué
hay en cola:

```sql
select a.id, a.name, a.is_active, a.trigger_config->>'deal_id' as deal_id,
       p.id as pending_id, p.status as pending_status, p.run_at
from automations a
left join automation_pending_executions p on p.automation_id = a.id
where a.account_id = '<ACCOUNT_ID>'
  and a.trigger_config->>'deal_id' = '<DEAL_ID>'
order by p.run_at;
```

Cancelación equivalente a la que haría `cancelCollectionReminders()`: las filas
en cola pasan a `expired` (el drain de `/api/automations/cron` solo lee
`pending`) y las automations se desactivan.

```sql
begin;

update automation_pending_executions
   set status = 'expired'
 where account_id = '<ACCOUNT_ID>'
   and status = 'pending'
   and automation_id in (
     select id from automations
     where account_id = '<ACCOUNT_ID>'
       and trigger_config->>'deal_id' = '<DEAL_ID>'
   );

update automations
   set is_active = false
 where account_id = '<ACCOUNT_ID>'
   and trigger_config->>'deal_id' = '<DEAL_ID>';

rollback;  -- o commit;
```

No borres las filas: el histórico `done`/`failed`/`expired` es la auditoría de
qué se le mandó al contacto y cuándo.

---

## Apéndice

### Recuperar el plaintext de un secreto BYOA (solo operadores del deploy)

`wompi_configs.webhook_secret_enc` es AES-256-GCM con el `ENCRYPTION_KEY` del
deploy. Hace falta para re-firmar un evento BYOA a mano. Verificado:

```bash
KEY=$(grep '^ENCRYPTION_KEY=' .env.local | cut -d= -f2-)
ENC=$(docker exec -i supabase_db_wacrm psql -U postgres -d postgres -tAc \
  "select webhook_secret_enc from wompi_configs where account_id = '<ACCOUNT_ID>';")

node -e 'const c=require("crypto");
const [iv,ct,tag]=process.argv[2].split(":");
const d=c.createDecipheriv("aes-256-gcm",Buffer.from(process.argv[1],"hex"),Buffer.from(iv,"hex"));
d.setAuthTag(Buffer.from(tag,"hex"));
console.log(d.update(ct,"hex","utf8")+d.final("utf8"));' "$KEY" "$ENC"
```

Tratalo como lo que es: un secreto del cliente. No lo pegues en el ticket.

### Re-enviar un evento firmado

[docs/wompi.md → Simular eventos en local](./wompi.md#simular-eventos-en-local).
Sirve igual contra producción cambiando `APP_URL` y el secreto.

### Limpiar un tenant de prueba en local

```sql
delete from wompi_events;
delete from payment_links;
delete from wompi_configs;
delete from billing_invoices;
delete from usage_counters;
delete from checkout_sessions;
delete from subscriptions;
delete from notifications;
delete from profiles;
delete from accounts;
delete from auth.users;
```

O directamente `supabase db reset --no-seed`, que además replaya todas las
migraciones (borra **todo** el stack local).

## Facturación anual (111)

- **Catálogo**: anual = 11× mensual (pagás 11 meses, el 12.º gratis):
  Starter $990.000/año, Pro $1.650.000/año, Business $2.739.000/año + asiento
  extra $759.000/año. Mensuales sin cambios. Un cambio de precio requiere
  migración nueva + espejos `apps/web/src/lib/billing/plans.ts` y
  `apps/landing/lib/billing/plans.ts` (no se toca a mano en soporte).
- **Estado del tenant**: `subscriptions.billing_interval` (`monthly` |
  `yearly`) es la autoridad de la próxima renovación. `billing_invoices.
  billing_interval` es el snapshot del ciclo facturado; `checkout_sessions.
  billing_interval` conserva el ciclo en resume 3DS. Filas previas a 111
  quedaron en `monthly` (backfill).
- **Cobros**: el checkout acepta `interval=yearly` y cobra el monto anual
  (base + asientos extra anuales) con período `+1 año`; el webhook activa con
  el intervalo de la invoice; el cron renueva según
  `subscriptions.billing_interval`. Un PSE/3DS pendiente conserva el intervalo
  de su invoice/sesión.
- **Downgrade a Free**: `apply_scheduled_downgrade` resetea
  `billing_interval = 'monthly'` (Free es rodante mensual).
- **Cambios de asientos anuales**: sin prorrateo; el próximo ciclo anual
  factura base anual + asientos extra anuales según `subscriptions.seats`.
- **Chequeo local**: `supabase/ci/annual-billing-checks.sql` +
  `tenant-write-checks.sql` + `verify-schema.sql` + `annual-billing-migration.
  test.ts`.

## Asientos y downgrade a Free (107)

- **Cambio de asientos Business**: el admin lo hace desde Facturación o Miembros
  (`PATCH /api/billing/seats` → RPC `set_business_seats`). Aumentar aplica al
  instante y se cobra completo en la próxima renovación; reducir aplica al
  instante sin reembolso y solo si `seats >= ocupación` (miembros + invitaciones
  pendientes vigentes). No hay prorrateo en v1. En trial los cambios son gratis.
- **Invitaciones**: `POST /api/account/invitations` usa la RPC atómica
  `create_account_invitation`; `seat_limit_reached` (P0001) sale como 403. El
  canje (`redeem_invitation`) revalida el cupo antes de mover el perfil: si no
  hay asiento, la invitación queda pendiente y el canje falla limpio. Revocar
  una invitación, dejar que expire o quitar a un miembro libera el asiento.
- **Backfill**: al desplegar 107, una suscripción Business viva con `seats = 1`
  queda con `GREATEST(included_seats, ocupación)` asientos y los cobra desde la
  próxima renovación. Revisar cuentas Business con >2 miembros antes del deploy.
- **Downgrade programado**: solo el owner (`POST /api/billing/downgrade`);
  `DELETE` cancela. El cron aplica `apply_scheduled_downgrade` al vencer el
  período/trial: plan `free`, `active`, `seats = 1`, período rodante, sin cobro
  ni `past_due`; desvincula a los no-owner a cuentas personales (no borra
  `auth.users`), conserva datos y acceso del owner, borra invitaciones no
  aceptadas y anula invoices `open`. Si un PSE tardío llega sobre una invoice
  anulada, aplica el procedimiento de invoice `void` de este runbook (no
  reactiva el plan).
- **Chequeo local**: `supabase/ci/seats-checks.sql` + `tenant-write-checks.sql`.

## Relacionado

- [docs/billing.md](./billing.md) — modelo de datos, estados, cron, dunning.
- [docs/wompi.md](./wompi.md) — firmas, webhook, BYOA, simulación de eventos.
- `apps/web/src/lib/billing/renewals.ts` — la corrida diaria con sus fixes A1/M2/M3/MED-3 comentados.
- `apps/web/src/lib/wompi/reconcile.ts` — rama BYOA, efectos post-pago y marcas del runbook.
- `apps/web/src/app/api/wompi/webhook/route.ts` — orden real del handler y `TODO(T3B.4)`.
