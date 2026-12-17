# Facturación electrónica DIAN (M2)

Módulo `dian` del plan Business/add-on: configuración fiscal y
credenciales cifradas, borradores de factura con totales calculados en
servidor, confirmación humana explícita, outbox con reintentos,
reconciliación, webhook HMAC del proveedor y almacenamiento privado de
XML/PDF propios.

> Chatteo actúa como **casa de software / software propio**: el NIT del
> cliente es el habilitado ante DIAN; Chatteo nunca es Proveedor
> Tecnológico. El flag DB `dian_enabled` arranca con registry default **OFF** (fail-closed; el seed de producción es ON).

## Migraciones

- `supabase/migrations/102_dian_core.sql` — tablas `dian_configs`,
  `dian_contact_profiles`, `dian_invoices`, `dian_invoice_items`,
  `dian_events`, `dian_outbox`; RLS member SELECT y escritura
  service-role; grants column-level en `dian_configs` (excluye
  columnas `*_enc`); bucket privado `dian-documents`; RPCs
  `dian_claim_outbox_job`, `dian_reap_expired_outbox`,
  `dian_confirm_invoice`; trigger de metering `invoices_dian` (solo
  transición a `accepted` de `invoice`, no notas crédito);
  `redeem_invitation` con data-guard de las 6 tablas.
- `supabase/migrations/103_dian_notification_types.sql` — expand-only
  del `CHECK notifications_type_check` agregando
  `dian_invoice_accepted`, `dian_invoice_rejected`,
  `dian_invoice_failed`, `dian_invoice_uncertain` (notificaciones
  in-app best-effort owner/admin). Se agregó porque el CHECK vigente
  (100) sólo permitía tipos de billing/scheduling.

Verificación SQL local/CI:

```bash
supabase db reset --local --no-seed
supabase db query --local --file supabase/ci/verify-schema.sql
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/dian-checks.sql
```

## Feature flag y gating

- `dian_enabled` (feature flag DB, registry default OFF fail-safe, seed
  producción ON) es el kill switch global. Toda API dashboard y el worker
  de emisión fallan cerrado si está apagado. Ver
  [docs/feature-flags.md](./feature-flags.md).
- `hasModule(accountId, 'dian')` es la autoridad de plan; cualquier
  error/throw resuelve `false`.
- Roles: `GET`/lectura `viewer+`; borradores/perfiles/confirm/retry
  `agent+`; configuración/credenciales/ready/suspend/delete/reconcile
  `admin+`. `retry` de `submission_uncertain` exige `admin+`.
- Rate limits por usuario: `dianRead` 120/min, `dianWrite` 30/min,
  `dianIssue` 20/min (confirm). Webhook y cron no tienen rate limit de
  usuario (se autentican por firma / `x-cron-secret`).

## Variables de entorno

Todas con placeholder vacío en `.env.example`; valores reales sólo en
`.env`/`.env.local` o Render.

- `DIAN_PROVIDER` — `matias` (default).
- `MATIAS_API_BASE_URL`, `MATIAS_API_TEST_BASE_URL`,
  `MATIAS_COMPANY_UUID`.
- `DIAN_CRON_SECRET` (fallback `AUTOMATION_CRON_SECRET`).
- `DIAN_BATCH_SIZE` (default 5, 1..20), `DIAN_MAX_ATTEMPTS` (5, 1..10),
  `DIAN_LEASE_SECONDS` (120, 30..600), `DIAN_REQUEST_TIMEOUT_MS`.
- Flag DB `dian_email_enabled` + `DIAN_EMAIL_FROM` — entrega por email
  (fail-closed: ambos requeridos; además el worker necesita
  `RESEND_API_KEY` para enviar). `DIAN_EMAIL_FROM` sigue siendo config de
  entorno; el flag vive en DB. El envío por WhatsApp no agrega envs:
  reusa la conexión de WhatsApp Business y su ventana de 24 h.
- Reusa `ENCRYPTION_KEY` (AES-256-GCM) y `RESEND_API_KEY`.

## APIs dashboard

Todas usan el `accountId`/rol de la sesión, nunca del body, y devuelven
errores con `{ error, code, issues? }` localizado (`Api.dian.*`); los
recursos de otra cuenta devuelven 404 genérico. Nunca devuelven
secretos, ciphertext ni certificado.

- `GET /api/dian/config` (admin+) — vista enmascarada con booleanos
  `has*`.
- `PATCH /api/dian/config` (admin+) — patch parcial; campo ausente
  preserva, `null`/vacío limpia; cambios sensibles degradan estado y
  limpian verificación/ready.
- `POST /api/dian/config/certificate` (admin+) — `.p12` vía multipart
  (`file`/`certificate` + `password`) o JSON base64; límite 256 KiB,
  tipo `.p12/.pfx`; cifra en `setConfigCertificate`.
- `POST /api/dian/config/test-connection` (admin+) — sólo
  `validated|ready`; `draft/suspended` → 409 sin llamar al adapter;
  éxito guarda `provider_verified_at`/ref/cert expiry; errores
  redactados.
- `POST /api/dian/config/ready` (admin+) — exige `validated`,
  verificación previa, ambiente `prod`, certificado vigente y set de
  pruebas (`markTestSetCompleted: true` o timestamp existente).
- `POST /api/dian/config/suspend` (admin+) — suspende y bloquea
  emisión.
- `GET/POST /api/dian/contact-profiles` y
  `GET/PUT/PATCH/DELETE /api/dian/contact-profiles/[contactId]` —
  perfiles fiscales account-scoped; valida NIT/DV y campos.
- `GET/POST /api/dian/invoices` — listado con filtros
  `status,document_type,contact_id,deal_id,from,to,q,limit,offset` y
  creación de borrador (totales 100% servidor, idempotency key →
  replay 200).
- `GET/PATCH/DELETE /api/dian/invoices/[id]` — detalle con
  items/events más un resumen aditivo `config` (`status`,
  `environment`, `legalName`, `nit`, `dv`; sin secretos) para la
  vista previa de confirmación de roles `agent+`; edición sólo `draft`
  recalculando totales; delete sólo `draft` admin+.
- `POST /api/dian/invoices/[id]/confirm` (agent+, body
  `{ confirmed: true }`) — valida config/ambiente/cert/perfil/items/
  totales y llama la RPC atómica `dian_confirm_invoice`
  (`draft→queued` + job `issue:*`). Replay sobre
  `queued/submitted/accepted` responde 200 sin duplicar job. **Nunca
  llama al proveedor dentro de la request.**
- `POST /api/dian/invoices/[id]/retry` — fallo reintentable `agent+`;
  `submission_uncertain` exige `admin+` y encola `reconcile_uncertain`
  con `relaunch:true` (nunca reintento ciego).
- `POST /api/dian/invoices/[id]/reconcile` (admin+) — encola lookup
  `reconcile_uncertain` para `submitted` o `failed/submission_uncertain`.
- `POST /api/dian/invoices/[id]/cancel` (agent+) — sólo `draft`.
- `POST /api/dian/invoices/[id]/send` (agent+, rate limit `dianWrite`)
  — body `{ channel: 'whatsapp' | 'email', conversationId?, email?,
  requestId }`. Sólo documentos `accepted` con XML/PDF almacenados;
  WhatsApp exige una conversación del contacto en la misma cuenta;
  email exige flag DB `dian_email_enabled` + `DIAN_EMAIL_FROM` y destinatario
  válido (override, `contact.email` o perfil fiscal). Encola
  `send_whatsapp`/`send_email` en outbox con dedupe
  `send:<invoiceId>:<requestId>` (doble click no duplica) y responde
  `202` con `{ job_id, status, channel, replayed }`. Errores:
  `409 invalid_status | not_ready | email_not_configured`, `400
  invalid_channel | invalid_email | invalid_body`.
- `POST /api/dian/invoices/[id]/credit-note` (agent+, rate limit
  `dianWrite`) — body `{ reason, items?, withholdingRates?,
  idempotencyKey }`. Sólo facturas (`document_type='invoice'`) en
  `accepted`; crea un borrador `credit_note` copiando
  `referred_invoice_id`/`referred_cufe` y, si no se envían ítems, los
  ítems originales (NC total). Los ítems se recalculan en servidor y el
  total no puede superar la factura original (`409
  credit_note_exceeds_original`). Replay por `idempotencyKey` responde
  `200`; creación `201`. La emisión sigue el flujo normal
  `confirm → issue_credit_note → provider`.
- `GET /api/dian/invoices/[id]/file?kind=xml|pdf` (viewer+) — proxy
  del bucket privado con `Content-Disposition: attachment`,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`; valida
  que el path pertenezca a la cuenta.
- `GET /api/dian/invoices/[id]` incluye además `delivery: {
  emailConfigured }` (capacidad no secreta) para que la UI deshabilite
  el envío por email cuando el servidor no está configurado.

## Outbox worker y cron

- Endpoint: `GET` o `POST /api/dian/cron`, protegido por header
  `x-cron-secret` comparado timing-safe contra `DIAN_CRON_SECRET`
  (fallback `AUTOMATION_CRON_SECRET`). Sin secreto configurado → 503;
  mismatch → 401. `maxDuration = 120`.
- Cada ejecución:
  1. `reapExpiredOutbox` (leases vencidos con intentos agotados →
     `failed/lease_expired`).
  2. `drainDianOutbox` reclama hasta `DIAN_BATCH_SIZE` jobs vía RPC
     `dian_claim_outbox_job` (`FOR UPDATE SKIP LOCKED` + lease) y los
     procesa aislados.
  3. `reconcileDianOutbox` procesa eventos de proveedor no procesados
     (firma ya verificada), reencola facturas `queued` sin job activo,
     crea jobs `reconcile_uncertain` para `submission_uncertain` sin
     job activo y agenda `refresh_status` acotado para `submitted`
     antiguos.
- Contadores seguros: `processed, jobs_ok, jobs_retried, jobs_failed,
  reaped, reconciled, events_processed`.
- `drainDianOutbox` con `dian_enabled` apagado no reclama jobs (no
  llama al proveedor; los pendientes quedan en cola). Cada job de
  emisión re-verifica flag/módulo/config/ambiente/perfil/totales antes
  de llamar al adapter; config degradada/suspendida → `failed
  config_not_ready` sin llamada.
- Resultado del proveedor:
  - `accepted` → persiste refs/prefijo/número/CUFE, evento, notifica
    owner/admin, encola `fetch_documents` (`docs:<invoiceId>`).
  - `rejected` formal → `rejected`, motivo sanitizado
    (`error_code=provider_rejected`), notifica.
  - error transitorio no ambiguo (408/429/red pre-envío) → job
    `pending` con backoff exponencial
    `30s/2m/10m/1h/6h` hasta `max_attempts`; luego `failed`.
  - error permanente (4xx validación/credenciales) → `failed` +
    notificación, retry manual.
  - **timeout/5xx ambiguo tras envío** → factura `failed
    error_code=submission_uncertain`, `next_attempt_at=null`, job de
    issue `failed`, **sin auto-reintento**, y job `reconcile_uncertain`
    (`relaunch:false`) que hace `getInvoiceStatus` por `external_id`.
    Vos podés disparar `reconcile` o `retry` admin; si el lookup
    confirma `not_found` con `relaunch:true`, recién ahí se reencola
    `issue:*` y la factura vuelve a `queued`.
- `fetch_documents` descarga XML/PDF, valida tamaños (5/10 MiB) y
  estructura básica (XML `<...>` sin DOCTYPE/ENTITY, PDF `%PDF-`),
  calcula SHA-256, sube a `dian-documents` con paths
  `account-<accountId>/invoices/<invoiceId>/document.xml|pdf` y guarda
  paths/hashes/`documents_stored_at` + evento `docs_stored`. Fallos
  transitorios reintentan con backoff; no se borran documentos
  aceptados (retención ≥5 años).
- `applyProviderStatus` es la única transición usada por
  worker/webhook/reconcile: monotónica e idempotente (`accepted` y
  `rejected` no retroceden; `draft/cancelled` ignoradas; CUFE
  obligatorio para `accepted`; evento interno sólo en transición).
- Jobs de entrega (`send_whatsapp`/`send_email`) delegados a
  `apps/web/src/lib/dian/delivery.ts`:
  - **WhatsApp**: verifica que la factura siga `accepted`, documentos
    almacenados, conversación del contacto en la cuenta y ventana de
    24 h (`conversations.last_inbound_at`). Fuera de ventana falla
    controlado con `delivery_failed/outside_window` sin llamar a Meta
    y sin reintentos infinitos. Dentro de ventana firma el PDF privado
    con TTL de 10 min (`SIGNED_URL_TTL_SEC`) y llama
    `sendMessageToConversation` (`messageType: 'document'`, filename
    `Factura-<prefix>-<number>.pdf` o
    `NotaCredito-...`, caption con número y total). URL firmada nunca
    se guarda en payload/eventos/logs. Error de Meta →
    `delivery_failed/send_failed` no reintentable.
  - **Email**: requiere flag DB `dian_email_enabled`, `DIAN_EMAIL_FROM` y
    `RESEND_API_KEY`; descarga XML/PDF del bucket privado y envía vía
    Resend (`POST https://api.resend.com/emails`) con adjuntos base64,
    reply-to del emisor si está configurado. `429/5xx/red` reintentan
    con backoff del outbox; `4xx` falla permanente
    (`delivery_failed/email_rejected`). Eventos guardan `email_hash`
    truncado, nunca el correo completo.
  - Eventos de auditoría en timeline: `delivery_queued`,
    `delivery_sent`, `delivery_failed` (best-effort, idempotentes por
    factura+canal; payload sólo canal, requestId, códigos e id/hash).
  - Si faltan XML/PDF al procesar, el job falla `not_ready` y encola
    `fetch_documents` (`docs:<invoiceId>`) para reintentar el envío
    manualmente después.

## Webhook del proveedor

`POST /api/dian/webhook` (público, `maxDuration = 60`):

1. Lee bytes crudos con tope 1 MiB → 413; JSON inválido → 400.
2. Usa el envelope **sólo** para obtener `provider_account_ref`
   (no confiable) y busca la config global de esa subcuenta. Sin ref o
   subcuenta desconocida → 200 `{ received: true }` sin efectos.
3. Sin secreto guardado o error de decrypt → 401 genérico
   fail-closed.
4. `DianProvider.parseWebhook` verifica HMAC-SHA256 sobre los bytes
   crudos en tiempo constante (header `x-matias-signature`); firma
   inválida/ausente → 401 con idéntico body genérico.
5. Dedupe por `provider_event_id` único por cuenta
   (`dian_events.uq_dian_events_provider_event`, fallback 23505);
   replay responde 200 sin reprocesar.
6. Inserta evento sanitizado (`signature_verified=true`,
   `processed_at=null`, sin body crudo/secretos/PII innecesaria) y
   responde 200 rápido; `after()` aplica
   `applyProviderStatus`/docs/notificaciones y marca `processed_at`.
7. Errores de procesamiento quedan en `processing_error` y el cron los
   reconcilia.

## Metring y retención

- Trigger DB `dian_invoices_meter_accepted` incrementa
  `billing_metric.invoices_dian` exactamente una vez al pasar una
  factura (no nota crédito) a `accepted`; excepciones no bloquean la
  aceptación.
- XML/PDF propios en bucket privado, sin policies de storage para
  clientes, `retention_until` default +5 años; no existe endpoint para
  borrar documentos aceptados.

## UI (D4–D5)

- `/settings/dian` (admin+, módulo `dian` + flag `dian_enabled`):
  configuración fiscal/numeración/proveedor/credenciales enmascaradas,
  certificado `.p12`, probar conexión, marcar lista y suspender.
- `/facturacion` (viewer+ lectura; agent+ crear/editar/confirmar/
  cancelar): listado con filtros/paginación y polling de estados
  `queued/submitted`, alta de borrador con perfil fiscal del contacto.
- `/facturacion/[id]`: detalle, edición de borrador, confirmación
  explícita con checkbox obligatorio, CUFE/descargas XML/PDF, timeline,
  retry/reconcile/cancel/delete según rol/estado. En `accepted` y para
  `agent+`: "Enviar por WhatsApp", "Enviar por email" (deshabilitado si
  `delivery.emailConfigured=false`) y "Nota crédito" (sólo facturas).
  Los diálogos encolan el envío / crean el borrador NC y navegan al
  nuevo borrador; el timeline muestra entregas con canal y error
  localizado.
- Sidebar "Facturación DIAN" con `useModuleGrant('dian')`, enlace admin
  a `/settings/dian` y `/facturacion` en `protectedPaths` del
  middleware. i18n `Dian.*` (incluye `delivery` y `creditNote`) +
  `Sidebar/Header.invoicesDian` en los 4 locales.

## Nota crédito y entrega — runbook corto (D5)

- Crear NC: desde una factura `accepted`, el diálogo precarga ítems y
  retenciones originales; se puede ajustar para NC parcial o dejar
  total. El servidor recalcula totales y rechaza excesos; el borrador
  referencia `referred_invoice_id`/`referred_cufe`. Confirmar emite
  `issue_credit_note` por el adapter (`issueCreditNote` en `matias.ts`,
  endpoint `/v1/documents/credit-note`; contrato exacto sujeto a PoC).
  Aceptada/rechazada aplica webhook/worker/reconcile; el trigger de
  metering excluye `credit_note`.
- Envío WhatsApp: requiere conversación del contacto con
  `last_inbound_at` dentro de 24 h; si la ventana está cerrada usar
  email o plantilla (fuera de MVP). Un fallo de Meta queda auditado
  `delivery_failed` sin reintentos infinitos.
- Envío email: activar el flag DB `dian_email_enabled`, `DIAN_EMAIL_FROM`
  verificado en Resend y `RESEND_API_KEY`; caso contrario la API
  responde `409 email_not_configured` y la UI deshabilita el canal.
- No loguear URLs firmadas, tokens, secretos ni PII; los eventos de
  entrega sólo llevan canal, requestId, códigos, message id o hash de
  email.

## Límites del MVP (fuera de D1–D5)

- RADIAN (030–034), POS, nómina, documento soporte, tool IA, API
  pública, auto-envío y enforcement de cupo quedan para D6.
- Entrega WhatsApp sólo dentro de ventana de 24 h con documento PDF
  (sin plantilla automática); email sólo con Resend y XML+PDF
  adjuntos; sin UI de administración de envíos.

## Runbook operativo (resumen)

- Activar sólo tras PoC sandbox MATIAS y contrato/anexo: encender el flag
  DB `dian_enabled`, setear `DIAN_PROVIDER=matias`, URLs/PAT/secretos,
  `DIAN_CRON_SECRET`, cron Render cada minuto con `x-cron-secret`.
  Para email configurar además `RESEND_API_KEY`, el flag DB
  `dian_email_enabled` y `DIAN_EMAIL_FROM` con dominio verificado.
- Onboarding cliente: cargar RUT/datos fiscales, certificado `.p12` y
  contraseña, credenciales MATIAS, set de pruebas; validar con "Probar
  conexión", completar set de pruebas y marcar lista sólo en `prod`.
  Los servidores/cron procesan luego jobs `issue_*`, `fetch_documents`,
  `refresh_status`, `reconcile_uncertain`, `send_whatsapp` y
  `send_email`.
- Entrega: si WhatsApp falla por `outside_window` o `send_failed`,
  revisar `dian_events` (`delivery_failed`) y reenviar por email o
  después de un mensaje del cliente. Si email falla transitoriamente,
  el outbox reintenta con backoff; si falla `email_not_configured`,
  revisar envs/dominio Resend y reenviar.
- Incidente `submission_uncertain`: NO reintentar a ciegas; revisar
  timeline/outbox, dejar que cron/`reconcile` consulte el proveedor y
  recién lanzar `retry` admin si el lookup confirma inexistencia.
- Credencial filtrada: suspender config (`POST .../suspend`), rotar
  credencial/certificado en proveedor y en la config cifrada, revisar
  `dian_events`/`dian_outbox` y conciliar manualmente.
- Rollback: apagar el flag DB `dian_enabled` bloquea UI/APIs de emisión y el
  worker no reclama jobs; webhook/cron siguen pudiendo registrar y
  reconciliar sin nuevas llamadas de emisión. Las migraciones son
  expand-only; no hay down migration ni borrado de datos fiscales.
