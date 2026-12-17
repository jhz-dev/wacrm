# Wompi: pasarela de pagos (suscripción propia + BYOA)

Wompi es la pasarela de Fase 1 (decisión D4). Hay **dos flujos de dinero**
conviviendo en la misma integración, y confundirlos es la causa número uno de
incidentes de cobro:

| Flujo | De quién son las claves | Dónde viven | Qué mueve |
| --- | --- | --- | --- |
| **Suscripción Chatteo** | nuestras | env (`WOMPI_*`) | el cobro mensual del tenant (`billing_invoices`) |
| **BYOA** (Bring Your Own Account) | **del cliente** | DB, cifradas (`wompi_configs`) | links de cobro a los contactos del cliente (`payment_links`) |

En BYOA Chatteo orquesta y nunca retiene fondos: la plata va directo al
merchant del cliente.

Para el modelo de billing ver [docs/billing.md](./billing.md); para operar
incidentes, [docs/runbook-billing.md](./runbook-billing.md).

## Setup sandbox

Las claves se sacan de **comercios.wompi.co → Desarrolladores → Secretos para
integración técnica**. Son cuatro cosas distintas y la confusión clásica es
usar la llave privada donde va la de integridad:

| Variable | Prefijo típico | Para qué |
| --- | --- | --- |
| `WOMPI_PRIVATE_KEY` | `prv_test_…` / `prv_prod_…` | autenticar llamadas server-side (`/payment_sources`, `/transactions`, `/payment_links`) |
| `WOMPI_PUBLIC_KEY` | `pub_test_…` / `pub_prod_…` | tokenizar en el browser y leer los contratos de aceptación |
| `WOMPI_INTEGRITY_KEY` | `…_integrity_…` | firmar la integridad de cada transacción |
| `WOMPI_WEBHOOK_SECRET` | `…_events_…` | verificar el checksum de los webhooks **nuestros** |
| `WOMPI_ENV` | `production` o vacío | vacío = sandbox |
| `WOMPI_BASE_URL` | URL | override para túneles/proxies |

Bloque tal como está en `.env.local.example`:

```env
WOMPI_PRIVATE_KEY=
WOMPI_PUBLIC_KEY=
WOMPI_INTEGRITY_KEY=
WOMPI_WEBHOOK_SECRET=
# 'production' usa https://production.wompi.co/v1; por defecto sandbox.
WOMPI_ENV=
# Override opcional de la base URL (túneles/proxies).
WOMPI_BASE_URL=
```

Dos overrides opcionales que **no** están en la plantilla (solo existen en el
código, `apps/web/src/lib/wompi/client.ts`):

| Variable | Default | Efecto |
| --- | --- | --- |
| `WOMPI_TIMEOUT_MS` | `15000` | deadline por request al gateway; al vencer se traduce a `WompiApiError(408)` |
| `WOMPI_LINK_SHARE_BASE_URL` | `https://checkout.wompi.co/l` | base de la URL compartible de un link de pago |

Resolución de la base (`wompiConfigFromEnv`):

```
WOMPI_BASE_URL  >  WOMPI_ENV === 'production' ? https://production.wompi.co/v1
                                              : https://sandbox.wompi.co/v1
```

Sin `WOMPI_PRIVATE_KEY`, `WOMPI_PUBLIC_KEY` o `WOMPI_INTEGRITY_KEY` la app
arranca igual y la pasarela figura como **no configurada**: `GET
/api/billing/checkout` devuelve `{"configured":false}`, `POST` responde `503`
con mensaje en español y el cron corre con `gatewayConfigured:false` (no cobra
nada). BYOA resuelve la base por el prefijo de la llave pública **de cada
cuenta** (`pub_prod_` → producción), no por nuestro env — ver `byoaBaseUrl()`
en `apps/web/src/app/api/wompi/config/test/route.ts`.

### Reglas duras de la API

Las cuatro las valida el cliente **antes** de tocar la red, porque el 422 de
Wompi es críptico:

1. `amount_in_cents` siempre **entero positivo** en centavos COP (precio × 100).
   El error clásico es multiplicar dos veces.
2. `currency` siempre `'COP'` (única moneda soportada en Colombia).
3. `acceptance_token` **y** `accept_personal_auth` obligatorios en
   `/payment_sources` y `/transactions` (habeas data, Ley 1581).
4. `reference` única por transacción: Wompi rechaza duplicadas con 422. Esa es
   nuestra idempotencia de cobro (una referencia por invoice e intento).

## Las dos firmas

### 1. Integridad de transacción (SHA256 plano, **no** HMAC)

```
sha256("<reference><amount_in_cents><currency>[<expiration_time>]<integrity_secret>")
```

La calcula `integritySignature()` (`apps/web/src/lib/wompi/signature.ts`) y viaja en el
body de `POST /v1/transactions`. Vector oficial de docs.wompi.co, recomputado
en local:

```bash
node -e 'const{createHash}=require("crypto");
const s="sk8-438k4-xmxm392-sn2m"+"2490000"+"COP"+""+"prod_integrity_Z5mMke9x0k8gpErbDqwrJXMqsI6SFli6";
console.log(createHash("sha256").update(s,"utf8").digest("hex"))'
# 37c8407747e595535433ef8f6a811d853cd943046624a0ec04662b17bbf33bf5
```

### 2. Checksum de eventos (webhooks)

```
sha256(<valores apuntados por signature.properties, en orden, resueltos sobre data>
       + <timestamp> + <secreto de eventos>)
```

Los `properties` **se leen del evento**: la documentación oficial prohíbe
asumir un arreglo fijo, y `eventChecksum()` devuelve `null` si alguna ruta no
resuelve (evento malformado → rechazo). El checksum llega en el body
(`signature.checksum`) y en el header `X-Event-Checksum`; la comparación es en
tiempo constante y case-insensitive.

Vector oficial (docs "eventos-pagos-a-terceros"), fijado en
`apps/web/src/lib/wompi/signature.test.ts`:

```
properties: transaction.id=04a6e53d-a244-4140-ab9e-48fa541f9fe5,
            transaction.status=FAILED, transaction.amountInCents=7500000
timestamp : 1747673128600
secreto   : prod_events_7b193c8afd7b47949f90d443cb1e1742
checksum  : 82f0e769716170e202edfd348f604bd8461cdeeb416594cde563a890215a5282
```

## Flujo suscripción (nuestras claves)

```
browser                            server                          Wompi
   │  GET /api/billing/checkout ──────►│
   │  ◄── { configured, baseUrl,       │── GET /merchants/{pub_key} ──►│
   │        publicKey, acceptance }    │◄──── contratos prefirmados ───│
   │                                   │                               │
   │  POST {baseUrl}/tokens/cards ─────────────────────────────────────►│  (llave pública)
   │  ◄──────────────────────────────────────────────────── tok_…  ────│
   │                                   │                               │
   │  POST /api/billing/checkout ─────►│── POST /payment_sources ─────►│  (3DS si aplica)
   │      { planId, cardToken,         │── POST /transactions ────────►│  recurrent:true (COF)
   │        acceptanceToken,           │◄──── APPROVED|PENDING|… ──────│
   │        acceptPersonalAuth }       │                               │
   │  ◄── 200|202|402 + invoice        │                               │
```

1. **Config**: `GET /api/billing/checkout` (admin+) devuelve `baseUrl`, la
   llave pública y los dos contratos de aceptación (`TERMS_AND_CONDITIONS` o
   `END_USER_POLICY`, y `PERSONAL_DATA_AUTH`). Sin alguno, `splitAcceptanceTokens()`
   lanza: sin habeas data no se puede cobrar.
2. **Tokenización**: el browser hace `POST {baseUrl}/tokens/cards` con la llave
   pública (`apps/web/src/app/(dashboard)/settings/billing/checkout/page.tsx`). **La
   tarjeta nunca toca nuestro server**; acá llega solo `tok_…`.
3. **Fuente**: `runCheckout` crea el `payment_source` (`type: 'CARD'`). Estados
   normalizados: `AVAILABLE` → disponible; `CREATED`/`PENDING`/`PROCESSING` →
   3DS; `DECLINED`/`ERROR` → 402.
4. **3DS**: si la fuente nace PENDING se persiste una fila en
   `checkout_sessions` (064) y el cliente recibe **solo** `checkoutSessionId` +
   `threeDsUrl`. El reanudo busca la sesión `WHERE id = ? AND account_id = ?`
   (ajena o inexistente → 404 sin tocar el gateway), cobra siempre la fuente
   persistida por el server y marca la sesión `completed`. `expires_at` es 1 h.
5. **Cobro**: `POST /transactions` con `payment_source_id` y `recurrent: true`
   (COF), que es lo que habilita los 3RI del cron.
6. **Renovaciones**: el cron hace el mismo `POST /transactions` mes a mes con
   la fuente tokenizada (`subscriptions.gateway_source_token`) y contratos de
   aceptación frescos. Ver [docs/billing.md](./billing.md#cron-de-renovaciones).

Defensa en profundidad: la fuente debe pertenecer al email del perfil que paga
(`source.customerEmail` vs email del admin), y el monto **siempre** sale de la
tabla `plans`, nunca del body.

Estados del gateway normalizados por `apps/web/src/lib/billing/gateway.ts`
(fail-closed: un estado desconocido **nunca** mapea a aprobado):

| Wompi | transacción (`GatewayChargeStatus`) | fuente (`GatewaySourceStatus`) |
| --- | --- | --- |
| `APPROVED` | `approved` | — |
| `PENDING` | `pending` | — |
| `DECLINED` | `declined` | `declined` |
| `VOIDED` | `voided` | — |
| `ERROR` | `error` | `error` |
| `AVAILABLE` | — | `available` |
| `CREATED` / `PENDING` / `PROCESSING` | — | `pending` |
| cualquier otro | `error` | `error` |

## Flujo BYOA (claves del cliente)

### Credenciales: `wompi_configs` (065 + 066)

Una fila por cuenta (`UNIQUE(account_id)`):

| Columna | Notas |
| --- | --- |
| `private_key_enc` | `prv_test_`/`prv_prod_` cifrada AES-256-GCM con `ENCRYPTION_KEY` (el mismo `encrypt()`/`decrypt()` de `whatsapp_config.access_token` y `ai_configs.api_key`) |
| `public_key` | `pub_test_`/`pub_prod_`; no es secreta pero se enmascara en toda vista |
| `webhook_secret_enc` | secreto de eventos **del cliente** (`…_events_…`), cifrado; nullable hasta que lo carga |
| `status` | `disconnected` \| `connected` (app-managed) |

Reglas duras:

- **Ninguna respuesta de API devuelve plaintext ni ciphertext.**
  `getWompiConfig()` entrega exactamente 4 campos: `status`,
  `publicKeyMasked`, `hasPrivateKey`, `hasWebhookSecret`.
- RLS opera por filas, no por columnas: como el ciphertext no se puede ocultar
  con una política, 066 endureció el SELECT a **admin+** y el invariante vive
  en la capa de API. `getWompiSecrets()` (los secretos descifrados) es
  server-only — el test estático `apps/web/src/lib/wompi/byoa-boundary.test.ts` prohíbe
  importarlo desde `apps/web/src/app` (salvo route handlers) y `apps/web/src/components`.
- Rotar `ENCRYPTION_KEY` huérfana estas filas: el decrypt lanza y el fallo **se
  propaga** (500) antes que cobrar con una clave corrupta.

API:

| Ruta | Rol | Qué hace |
| --- | --- | --- |
| `GET /api/wompi/config` | viewer+ | vista segura |
| `POST /api/wompi/config` | admin+ | valida en claro (`^prv_(test\|prod)_`, `^pub_(test\|prod)_`, máx. 512 chars), cifra y upsertea. `webhookSecret` ausente = patch parcial; `null`/vacío = limpieza explícita |
| `POST /api/wompi/config/test` | admin+ | ping `GET /payment_links?limit=1` con las claves guardadas → `{ok:true}` o `{ok:false, reason}`. No crea nada en la cuenta del cliente |

### Links de pago: `payment_links` (065 + 066 + 067)

Ledger local de los links creados en el merchant del cliente.

| Columna | Notas |
| --- | --- |
| `account_id` | dueño |
| `contact_id`, `deal_id` | anclas CRM, `ON DELETE SET NULL` (la historia de pagos sobrevive al contacto) |
| `gateway_link_id` | id del link en Wompi; **clave de reconciliación del webhook**; `UNIQUE(account_id, gateway_link_id)` |
| `name`, `amount_cents`, `currency` | concepto, entero positivo en centavos, `COP` |
| `status` | `open` \| `paid` (app-managed; el webhook también trata `canceled`/`expired` como terminales) |
| `request_id` | clave de idempotencia UUID (067), `UNIQUE(account_id, request_id)` |
| `sent_at` | cuándo se entregó efectivamente al chat (creado ≠ entregado) |
| `paid_at` | `finalized_at` de la transacción aprobada |

Creación (`POST /api/wompi/payment-links`, admin+ y módulo `collections`; el
mismo core `createCollectionLink()` lo usa la tool de IA
`create_payment_link`):

```
validación → replay por (account_id, request_id) → getWompiSecrets (BYOA)
→ tenancy de contact/deal/conversation → POST /payment_links (claves del cliente)
→ INSERT al ledger → envío opcional al chat
```

Detalles que importan al operar:

- El `sku` que viaja a Wompi es `PRT-` + el uuid local sin guiones (36 chars
  exactos, el tope de Wompi): correlación visible en el dashboard del cliente.
- La URL compartible se construye acá (`https://checkout.wompi.co/l/<id>`); la
  respuesta de `POST /payment_links` no la trae.
- `single_use: true`, `currency: 'COP'`, y `redirect_url` a `/gracias` solo si
  hay `NEXT_PUBLIC_SITE_URL`.
- Un doble click o un retry con el mismo `request_id` devuelve el link
  existente (`200`, no `201`) **sin** tocar Wompi ni reenviar el mensaje.
- Si el INSERT al ledger falla, el link de Wompi queda **huérfano** y se loguea
  con su `gateway_link_id` — caso de runbook.
- Si el link va anclado a un **deal con `expected_close_date`**, al crearse se
  programa la secuencia de recordatorios de cobranza (Ley 2300 de 2023: días
  −2, +1 y +3 del vencimiento, siempre dentro de la ventana legal lun–vie
  07:00–19:00 / sáb 08:00–15:00 `America/Bogota`). Se materializan como
  `automations` + `automation_pending_executions` que drena
  `/api/automations/cron`. Es best-effort: nunca rompe la creación del link
  (`apps/web/src/lib/collections/reminders.ts`).
- Los links se crean **sin expiración** y no hay cancelación local (decisión de
  producto pendiente).

### Qué pasa cuando el cliente paga

Sobre la transición ganadora `open → paid` (UPDATE condicional con
`.eq('status','open')`), y solo entonces, corren cuatro efectos best-effort y
aislados (ninguno revierte el pago ya acreditado):

1. `deals.status = 'won'` si el link tenía deal anclado (no toca `stage_id`).
2. `increment_usage(account_id, 'payment_links')`.
3. WhatsApp de confirmación **al pagador**, siempre en español, hacia la
   conversación existente del contacto (sin contacto o sin conversación → skip
   con log; jamás se crea un chat a espaldas del agente).
4. Notificación in-app `payment_link_paid` al owner, con deep-link al chat.
5. `cancelCollectionReminders(reason: 'deal_won')` si el link tenía deal:
   expira las filas `pending` en cola y desactiva las automations de cobranza
   de ese deal. El cliente ya pagó — seguir recordándole el cobro sería peor
   que no cobrar.

## Webhook entrante

```
POST /api/wompi/webhook          maxDuration: 60s
```

Orden exacto del handler (`apps/web/src/app/api/wompi/webhook/route.ts`):

1. **Body capped** a 4 MB → `413`.
2. **JSON** → `400` si no parsea.
3. **Rama BYOA**: si `data.transaction.payment_link_id` existe, se busca la
   fila de `payment_links` **globalmente** por `gateway_link_id` (la fila
   identifica la cuenta dueña). Si aparece, la firma se verifica con el
   `webhook_secret_enc` **de esa cuenta**. Sin secret guardado → `401`
   fail-closed + log operatorio. Link desconocido → cae al paso 4 intacto.
4. **Rama suscripción**: firma con `WOMPI_WEBHOOK_SECRET` (env). Sin secreto →
   `503`. Firma inválida → `401`.
5. **2xx rápido** (`{"received":true}`) y procesamiento en `after()`: Wompi
   reintenta hasta 3 veces en 24 h si no recibe 200, así que responder rápido
   también es confiabilidad de entrega.

Los dos `401` devuelven el **mismo** body genérico: sin autenticar no se puede
sondear qué links ni qué secretos existen. El detalle vive solo en el log.

### Idempotencia (doble capa)

1. **Ledger** `wompi_events`: `event_id = "<event>:<transaction.id>:<timestamp>"`,
   upsert con `ignoreDuplicates`. Re-entrega ⇒ `evento duplicado ignorado` y
   ningún efecto.
2. **Guardas de estado**: invoice ya `paid` no se vuelve a pagar; `void` es
   terminal; link ya `paid` no re-notifica.

Si el INSERT al ledger falla, el evento no queda registrado en ningún lado:
log CRÍTICO con la marca greppable `LEDGER_INSERT_FAILED` (caso de runbook).
Si el procesamiento falla a mitad, la fila queda con **`processed_at NULL`**.

### Rama suscripción: qué hace con la transacción

Correlación por `reference`: se recorta el sufijo `-R<n>` y se busca la invoice
por `number`.

| Status de la txn | Efecto |
| --- | --- |
| `APPROVED` e invoice `open`/`failed` | invoice → `paid` (`paid_at` = `finalized_at`), `gateway_transaction_id`, `failure_code` NULL, y activación de la suscripción (períodos de la invoice) |
| `APPROVED` e invoice ya `paid` | no-op (capa 2) |
| `APPROVED` e invoice `void` | **no** se resucita: log `[CRÍTICO] … sobre invoice … VOIDADA … requiere reembolso manual` |
| `DECLINED` / `VOIDED` / `ERROR` | solo escribe `failure_code`; la invoice **sigue `open`** y el dunning del cron decide |
| reference que no matchea ninguna invoice | queda solo en el ledger |
| eventos distintos de `transaction.updated` | quedan en el ledger (no se automatizan) |

Una invoice pagada **sin suscripción viva** es una limitación conocida
(`TODO(T3B.4)` en `activateSubscription`): loguea y sale. Procedimiento manual
en el runbook.

## Simular eventos en local

El webhook verifica firma de verdad, así que hay que firmar. El algoritmo es
SHA256 plano de los valores de `signature.properties` concatenados + `timestamp`
+ secreto.

### Rama suscripción

Bloque probado tal cual contra `pnpm dev` (devuelve `200 {"received":true}`,
marca la invoice `paid` y activa la suscripción):

```bash
# dónde corre la app y con qué secreto firma NUESTRA cuenta
APP_URL=http://localhost:3000
SECRET=$(grep '^WOMPI_WEBHOOK_SECRET=' .env.local | cut -d= -f2-)

# datos del evento
TS=1765499900000
TXN_ID=4444-4444-4444
STATUS=APPROVED
REFERENCE=SUB-2026-000002-R3     # el -R3 se recorta: matchea la invoice SUB-2026-000002

# checksum = sha256(<valores de signature.properties, en orden><timestamp><secreto>)
# macOS: shasum -a 256   |   Linux: sha256sum
CHECKSUM=$(printf '%s' "${TXN_ID}${STATUS}${TS}${SECRET}" | shasum -a 256 | cut -d' ' -f1)

BODY=$(cat <<JSON
{"event":"transaction.updated","timestamp":${TS},"data":{"transaction":{"id":"${TXN_ID}","reference":"${REFERENCE}","status":"${STATUS}","amount_in_cents":15000000,"currency":"COP","finalized_at":"2026-12-12T12:00:00.000Z"}},"signature":{"properties":["transaction.id","transaction.status"],"checksum":"${CHECKSUM}"}}
JSON
)

curl -sS -i -X POST "$APP_URL/api/wompi/webhook" \
  -H 'content-type: application/json' \
  -H "x-event-checksum: ${CHECKSUM}" \
  --data "$BODY"
```

Los `properties` del ejemplo son `["transaction.id","transaction.status"]`, así
que el string firmado es `"4444-4444-4444" + "APPROVED" + <timestamp> + <secreto>`.
**Si cambiás los `properties`, cambiá el orden de la concatenación**: el
checksum se reconstruye leyendo el propio evento, y una ruta que no resuelve
sobre `data` lo invalida.

Verificar el efecto:

```bash
docker exec -i supabase_db_wacrm psql -U postgres -d postgres -c \
"select number, status, paid_at, gateway_transaction_id
   from billing_invoices where number = 'SUB-2026-000002';" \
-c "select plan_id, status, current_period_start::date, current_period_end::date
      from subscriptions;" \
-c "select event_id, processed_at is not null as procesado
      from wompi_events order by received_at desc limit 3;"
```

Salida real tras el envío:

```
     number      | status |        paid_at         | gateway_transaction_id
-----------------+--------+------------------------+------------------------
 SUB-2026-000002 | paid   | 2026-12-12 12:00:00+00 | 4444-4444-4444

 plan_id | status | current_period_start | current_period_end
---------+--------+----------------------+--------------------
 pro     | active | 2026-12-11           | 2027-01-11
```

Re-enviar **el mismo** evento (mismo `event`, `transaction.id` y `timestamp`)
no hace nada:

```
[wompi webhook] evento duplicado ignorado: transaction.updated:4444-4444-4444:1765499900000
```

Para re-procesarlo hay que borrar la fila del ledger — procedimiento en el
[runbook](./runbook-billing.md#b-el-tenant-no-puede-pagar).

### Rama BYOA

Idéntico, con dos diferencias: el evento lleva `payment_link_id` en vez de
`reference`, y se firma con el **secreto de eventos del cliente** (el que está
cifrado en `wompi_configs.webhook_secret_enc`), no con `WOMPI_WEBHOOK_SECRET`.

```bash
BYOA_SECRET='<secreto _events_ de la cuenta del cliente>'
TS=1765400000003
TXN=pl_txn_2
STATUS=APPROVED
LINK=pl_link_abc123        # gateway_link_id de la fila local

CHECKSUM=$(printf '%s' "${TXN}${STATUS}${TS}${BYOA_SECRET}" | shasum -a 256 | cut -d' ' -f1)
BODY=$(cat <<JSON
{"event":"transaction.updated","timestamp":${TS},"data":{"transaction":{"id":"${TXN}","payment_link_id":"${LINK}","status":"${STATUS}","amount_in_cents":5000000,"currency":"COP","finalized_at":"2026-12-13T10:05:00.000Z"}},"signature":{"properties":["transaction.id","transaction.status"],"checksum":"${CHECKSUM}"}}
JSON
)

curl -sS -X POST "$APP_URL/api/wompi/webhook" \
  -H 'content-type: application/json' \
  -H "x-event-checksum: ${CHECKSUM}" \
  --data "$BODY"
```

Efectos observados en local (link `open → paid`, contador y alerta in-app):

```
 gateway_link_id | status |        paid_at
-----------------+--------+------------------------
 pl_link_abc123  | paid   | 2026-12-13 10:05:00+00

    metric     | used
---------------+------
 payment_links |    2

       type        |      title      |                          body
-------------------+-----------------+--------------------------------------------------------
 payment_link_paid | Pago recibido   | El link de pago Abono factura 123 fue pagado: $50.000.
```

Y las guardas de estado, también verificadas:

```
[BYOA] link … ya está paid — no-op (sin doble notificación)
[BYOA][CRÍTICO] VOIDED (txn …) sobre link … YA PAGADO (cuenta …) — paid es terminal, no se modifica; requiere revisión manual
[BYOA][CRÍTICO] APPROVED (txn …) sobre link … en estado TERMINAL 'canceled' (cuenta …) — no se marca paid; requiere revisión manual (reembolso o reapertura)
```

#### Cargar credenciales BYOA sin pasar por la UI (solo pruebas locales)

`wompi_configs.private_key_enc` / `webhook_secret_enc` son AES-256-GCM con el
`ENCRYPTION_KEY` de `.env.local`, formato `<iv-hex>:<ciphertext-hex>:<tag-hex>`.
Para cifrar a mano con el mismo `encrypt()` del repo:

```bash
KEY=$(grep '^ENCRYPTION_KEY=' .env.local | cut -d= -f2-)
enc() { node -e 'const c=require("crypto");const iv=c.randomBytes(12);
const ci=c.createCipheriv("aes-256-gcm",Buffer.from(process.argv[1],"hex"),iv);
const e=ci.update(process.argv[2],"utf8","hex")+ci.final("hex");
console.log(`${iv.toString("hex")}:${e}:${ci.getAuthTag().toString("hex")}`)' "$KEY" "$1"; }

PRIV_ENC=$(enc 'prv_test_dummy_para_docs')
SEC_ENC=$(enc 'test_events_byoadocs0123456789abcdef')

docker exec -i supabase_db_wacrm psql -U postgres -d postgres -c \
"insert into wompi_configs (account_id, private_key_enc, public_key, webhook_secret_enc, status)
 values ('<ACCOUNT_ID>', '$PRIV_ENC', 'pub_test_dummy_para_docs', '$SEC_ENC', 'connected');"
```

En un entorno real esto se hace por **Ajustes → Pagos** (`POST
/api/wompi/config`), que además valida los prefijos.

### Respuestas del webhook

| Código | Body | Causa |
| --- | --- | --- |
| `200` | `{"received":true}` | firma válida; el procesamiento corre en `after()` |
| `400` | `{"error":"JSON inválido"}` | body no parseable |
| `401` | `{"error":"Firma inválida"}` | checksum incorrecto, secreto equivocado, o cuenta BYOA sin `webhook_secret_enc` |
| `405` | — | método distinto de POST |
| `413` | `{"error":"Payload demasiado grande"}` | más de 4 MB |
| `503` | `{"error":"Webhook de pagos no configurado"}` | falta `WOMPI_WEBHOOK_SECRET` (fail-closed: preferimos perder entregas — Wompi reintenta — antes que procesar sin autenticar) |

Tener `200` **no** garantiza que el evento se procesó: mirá `processed_at` en
`wompi_events`.

## Relacionado

- [docs/billing.md](./billing.md) — modelo de datos, cron y dunning.
- [docs/runbook-billing.md](./runbook-billing.md) — re-proceso de eventos, links huérfanos, reembolsos.
- `apps/web/src/lib/wompi/client.ts` — wrapper REST (endpoints, timeouts, reglas duras).
- `apps/web/src/lib/wompi/signature.ts` — las dos firmas, con vectores oficiales en `signature.test.ts`.
- `apps/web/src/lib/wompi/reconcile.ts` — rama BYOA del webhook.
- `apps/web/src/lib/wompi/byoa-config.ts` — vista segura / secretos server-only.
- `apps/web/src/lib/collections/payment-links.ts` — core de creación de links.
