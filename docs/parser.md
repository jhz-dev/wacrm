# Document parser (M3)

Módulo `parser` del plan Business: convierte facturas electrónicas DIAN
(XML UBL 2.1 / ZIP con un XML) y PDF/fotos (extracción IA + revisión
humana) en documentos canónicos con validación aritmética, APIs de
gestión y export XLSX/CSV.

## Estado de slices

- **S1–S2**: migración `101_parser_core.sql`, parser XML determinista,
  validación, sniff/límites, extracción IA PDF/imagen, worker/cola y
  cron `/api/parser/cron`.
- **S3–S4 (este cambio)**: APIs `/api/parser/documents*`, upload web,
  hook WhatsApp inbound, cupos/roles, export XLSX/CSV con
  `parser_exports` y descarga privada.
- S5: UI `/documentos` y claves de navegación/i18n de UI.

## Migración

`supabase/migrations/101_parser_core.sql` es expand-only e idempotente:

- tablas `parser_documents`, `parser_document_lines`, `parser_exports`
  con RLS (miembros solo SELECT; escritura exclusiva `service_role`),
- bucket privado `parser-documents` (sin policies de cliente),
- RPCs `parser_claim_document(text, integer)` (lease + `FOR UPDATE SKIP
  LOCKED`) y `parser_reap_expired_leases(integer)`, solo `service_role`,
- `redeem_invitation` redeclarada con las 3 tablas en el data-guard.

Verificación SQL local/CI:

```bash
supabase db reset --local --no-seed
supabase db query --local --file supabase/ci/verify-schema.sql
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/parser-checks.sql
docker exec -i "$db" psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/ci/tenant-write-checks.sql
```

## Feature flag y gating

- `parser_enabled` es un feature flag en DB (`feature_flags`, migración
  112; registry default **OFF** fail-safe, seed de producción **ON**).
  Ante error de DB el loader cae al default fail-safe del registry. Ver
  [docs/feature-flags.md](./feature-flags.md) para SQL de administración.
- Además se exige `hasModule(accountId, 'parser')` (entitlement de plan
  Business vía `account_has_feature`), fail-closed ante error/throw. El
  gate vive en `apps/web/src/lib/parser/gate.ts`.

## Cron y cola

- Endpoint: `GET /api/parser/cron` con header `x-cron-secret` comparado
  timing-safe contra `PARSER_CRON_SECRET` (fallback
  `AUTOMATION_CRON_SECRET`). Sin secreto configurado responde `503`;
  secreto incorrecto `401`.
- Cada ejecución:
  1. `parser_reap_expired_leases(MAX_ATTEMPTS)` marca `failed`
     (`error_code='lease_expired'`) los leases vencidos con intentos
     agotados.
  2. `drainParserQueue` reclama hasta `PARSER_BATCH_SIZE` documentos y
     los procesa aislados (un fallo no aborta el batch).
- Lease default 180s, `PARSER_MAX_ATTEMPTS` default 3. Fallos
  transitorios (timeout/red/429/5xx/402 del proveedor IA, storage
  temporal, JSON inválido) vuelven a `queued` con backoff
  60s/300s/900s; al agotar intentos quedan `failed`
  (`extraction_failed`). Fallos permanentes (`xml_unsafe`, `zip_*`,
  `pdf_no_text`, `too_large`, `duplicate_cufe`, `ai_unavailable`,
  `ai_vision_unavailable`) fallan de inmediato.
- Render Cron Job sugerido: cada minuto (o el mínimo del plan) llamando
  al endpoint con el header. El dominio `drainParserQueue` es
  reutilizable si luego se migra a Render Background Worker.

## Límites y seguridad de archivos

- Sniff por bytes (magic bytes), nunca por extensión/MIME declarado.
- Límites: XML 5 MiB, ZIP 20 MiB (20 entradas, 5 MiB/entrada, 50 MiB
  descomprimidos, solo 1 XML en MVP), PDF 15 MiB (máx 10 páginas,
  mínimo 100 chars de texto extraíble; PDF escaneado falla
  `pdf_no_text`), imagen 10 MiB (JPEG/PNG/WEBP).
- XML: se rechazan `<!DOCTYPE`/`<!ENTITY` antes de parsear
  (`xml_unsafe`); `fast-xml-parser` corre con `processEntities:false`,
  `parseTagValue:false` y namespaces por local-name.
- ZIP: central directory validado antes de descomprimir (encriptados,
  path traversal, métodos no soportados y límites de tamaño).
- Bucket privado `parser-documents` (`account-<uuid>/...`); sin acceso
  directo de `authenticated`/`anon`.

## Parsing y estados

- XML UBL 2.1 determinista (sin IA, costo $0): Invoice, CreditNote,
  DebitNote y AttachedDocument (XML embebido base64 o CDATA).
  Validación aritmética con enteros (centavos/micros), nunca floats:
  línea/totales, base × tarifa, IVA/INC/ICA/retenciones, moneda,
  fechas, CUFE (96 hex) y referencias de nota crédito.
- XML limpio → `parsed`; XML con errores/faltantes → `needs_review`.
  PDF con texto → LLM de texto (`extraction_method='llm_text'`).
  Imagen → LLM de visión (`'llm_vision'`). PDF/foto **siempre** nacen
  `needs_review`; nunca se auto-aprueban ni exportan sin revisión.
- Costo IA: tokens y `cost_usd`/`cost_cop`/`usd_cop_rate` estimados con
  `estimateChatCost` y persistidos en `parser_documents` (no se escribe
  `ai_usage_log`). XML deja costo/tokens en null.
- Dedupe por `(account_id, cufe)` vía índice único parcial; un segundo
  documento con el mismo CUFE en la cuenta falla `duplicate_cufe`.

## Cupos

Topes mensuales por cuenta (mes UTC, conteo derivado de
`parser_documents`): `PARSER_AI_MONTHLY_CAP` (default 300) para
PDF/imagen y `PARSER_XML_MONTHLY_CAP` (default 2000) para XML/ZIP.
`isWithinParserMonthlyCap` / `parserMonthlyCap` viven en
`apps/web/src/lib/parser/limits.ts`. Se aplican tanto en upload web como en el
hook WhatsApp; al exceder, el upload devuelve `429 parser_cap_reached`
sin escribir storage/fila y el hook WhatsApp es no-op.

## APIs, roles y upload web

Todos los endpoints `/api/parser/*` (salvo el cron con secreto) pasan
por `requireParserContext(minRole)`: sesión + `hasModule('parser')`
fail-closed + rol mínimo + flag `parser_enabled` encendido. Errores con códigos
estables (`Api.parser.*` en los 4 locales) y rate limit por usuario
(`RATE_LIMITS.parserUpload` 20/min, `parserAction` 60/min,
`parserExport` 10/min).

| Endpoint | Método | Rol mínimo | Comportamiento |
| --- | --- | --- | --- |
| `/api/parser/documents` | GET | viewer | Lista de la cuenta con `status`, `doc_type`, `source_channel`, `from`, `to` (fecha UTC de carga), `q` (archivo/CUFE), `limit≤100`, `offset`. |
| `/api/parser/documents` | POST | agent | Upload multipart campo `file` (un archivo por request; el cliente puede subir varios secuencialmente). Sniff por bytes, límites por tipo, sha256, dedupe `(account_id, sha256)` en estados no `failed` → `200 {duplicate:true}`, cupo, upload a `parser-documents` y fila `queued`; responde `202`. Nunca procesa sincrónicamente. |
| `/api/parser/documents/[id]` | GET | viewer | Detalle con `extracted`, `validation`, `lines` y `file_url`. ID inválido/ajeno → 404 genérico. |
| `/api/parser/documents/[id]` | PATCH | agent | Edita `extracted`/`lines`/`review_note` solo en `needs_review`/`parsed`; normaliza, recalcula validación y reemplaza líneas; campos de estado/tenant/CUFE top-level rechazados (400); otro estado → 409. |
| `/api/parser/documents/[id]/approve` | POST | agent | `needs_review`/`parsed` → `approved` con `reviewed_by/at` y nota opcional ≤1000; otro estado → 409. |
| `/api/parser/documents/[id]/retry` | POST | agent | Solo `failed` → `queued`, `attempts=0`, limpia error/lock/lease; otro estado → 409. |
| `/api/parser/documents/[id]/file` | GET | viewer | Proxy del original desde `parser-documents`/`chat-media` usando solo el `storage_path` de la fila de la cuenta; `no-store`, `nosniff`, `Content-Disposition` sanitizado; 404 cross-tenant. |
| `/api/parser/documents/[id]` | DELETE | admin | Borra fila (cascade líneas) y objeto `parser-documents` best-effort; en `chat-media` no borra el objeto compartido del inbox. |
| `/api/parser/export` | POST | agent | Genera XLSX/CSV (ver abajo) y responde `201 {export}`. |
| `/api/parser/exports/[id]/download` | GET | viewer | Descarga el export de la cuenta desde `parser-documents` con `attachment`, `no-store`, `nosniff`; 404 cross-tenant. |

El upload web valida `Content-Length` (~21 MiB), rechaza archivo vacío
(400), tipo no soportado (415), XML con DOCTYPE/ENTITY (422
`xml_unsafe`), tamaño por tipo (413) y cupo (429). Un insert fallido
remueve el objeto subido best-effort.

## Hook WhatsApp inbound

`apps/web/src/lib/parser/inbound.ts` (`maybeEnqueueParserFromWhatsApp`) se
invoca en el webhook tras persistir un mensaje `image`/`document` no
replay (después del hook de comprobantes de pago, que puede consumir el
mensaje). Es best-effort y nunca lanza ni bloquea el webhook:

- exige flag `parser_enabled` encendido + `hasModule('parser')` (fail-closed);
- solo acepta `media_url` durable `parseMediaUrl` con bucket
  `chat-media` y owner `account-<accountId>` (nunca proxy de Meta);
- allowlist MIME/archivo: XML, ZIP, PDF, JPEG/PNG/WEBP (MIME explícito
  no permitido como docx/xlsx es no-op);
- dedupe por `message_id` interno (pre-check + unique parcial);
- respeta cupo mensual del bucket;
- inserta fila `queued` `source_channel='whatsapp_media'` con
  `storage_bucket='chat-media'`, contact/conversation/message id y
  `size_bytes=0`; **no** descarga bytes ni llama IA.

## Export XLSX/CSV

`POST /api/parser/export` body `{format:'xlsx'|'csv', filters?}`.
Selecciona solo documentos de la cuenta en estados
`parsed|approved|exported`, aplica filtros (`from`/`to` fecha de carga
UTC, `status`, `doc_type`, `document_ids` UUID) y deduplica por CUFE
(preferencia `approved > parsed > exported`, luego más reciente; sin
CUFE se conservan todos). Límite: 2000 documentos / 10000 líneas →
`400 export_too_large` sin archivo ni fila.

- **XLSX** (`exceljs`, import dinámico server-only): hojas exactas
  `Documentos`, `Líneas`, `Impuestos`, `Avisos`. Montos como strings
  decimales fijos (sin floats para dinero); notas crédito con signo -1
  en totales/líneas/impuestos y aviso `credit_note_negative`; fila
  `TOTAL <MONEDA>` al pie de Documentos; Avisos incluye issues de
  validación, notas de revisión y descartes `duplicate_cufe`.
- **CSV**: hoja Documentos plana, UTF-8 con BOM, separador `;`, comillas
  escapadas.
- Archivo en `parser-documents` path `account-<id>/exports/<exportId>.<ext>`;
  inserta `parser_exports` (`format`, `filters`, `file_name`,
  `storage_path`, `size_bytes`, `row_count`, `document_count`,
  `created_by`, `expires_at=null`) y marca `parsed|approved` →
  `exported` (los ya `exported` no se tocan). Responde `201` con
  `download_url` relativo al endpoint autenticado.

## UI y navegación

- `/documentos` (server page bajo `(dashboard)`): si el flag `parser_enabled`
  está apagado muestra un estado "no disponible" sin hacer fetch; si está
  activo envuelve la vista en `ParserModuleGate` (`RequireModule`
  `parser`, fail-closed, fallback de upgrade a `/settings/billing`).
- Lista de documentos: filtros server-side (`status`, `doc_type`,
  `source_channel`, búsqueda archivo/CUFE, fechas), paginación de 50,
  badges por estado, polling cada 3 s **solo** mientras haya documentos
  `queued`/`processing` y la pestaña esté visible (limpia intervalo y
  listener al desmontar), estados de carga/vacío/error.
- Subida web múltiple secuencial desde el navegador (valida tipo/tamaño
  con los mismos límites del server; muestra error o duplicado por
  archivo). Roles: `viewer` solo lectura/descarga; `agent+` sube, edita,
  aprueba, reintenta y exporta; `admin+` además elimina.
- `/documentos/[id]`: visor del original vía `/api/parser/documents/[id]/file`
  (iframe PDF, imagen, XML con vista de texto acotada), metadatos,
  método/modelo/costo, avisos de validación localizados, edición de
  campos/líneas sólo en `needs_review|parsed` por `agent+` (`PATCH`),
  aprobar (`POST .../approve`, confirma si hay avisos), reintentar
  (`failed`), descargar original y nota de revisión. Mismo gate global y
  de módulo.
- Diálogo de exportación: formato XLSX/CSV, filtros opcionales de fecha,
  tipo y estado elegible; llama `POST /api/parser/export` y ofrece/enlaza
  la descarga autenticada `/api/parser/exports/[id]/download`.
- Navegación: item "Documentos" en el sidebar con `useModuleGrant('parser')`
  fail-closed (oculto sin módulo), título en el header, `/documentos`
  agregado a `protectedPaths` del middleware. Textos bajo `Parser.*`,
  `Sidebar.documents` y `Header.documents` con paridad es/en/pt/ko.

## Privacidad, IA y ZDR

- Solo se usa la configuración de plataforma
  (`loadPlatformAiConfig`, requiere `AI_PLATFORM_ENABLED=true`). No se
  usan claves BYOK de la cuenta.
- Al proveedor solo se envía el documento (texto truncado a 60k chars o
  la imagen); no se envían datos de cuenta/contacto/CRM.
- No se loguean contenido del documento, JSON extraído, nombres, NIT,
  CUFE ni tokens; logs solo con ids/códigos/contadores.
- OpenRouter aplica `providerRouting` con `zdr:true` y
  `data_collection:'deny'` desde la config de plataforma. El ZDR
  estricto depende además de la configuración de la cuenta OpenRouter
  (modo ZDR only) y de los subprocesadores/DPA vigentes.

## Rollback

Apagar el flag `parser_enabled` en DB (y deshabilitar el cron) apaga todo sin
down-migration: tablas y bucket quedan inertes y los datos persisten.

## Limitaciones MVP

- ZIP con más de un XML no soportado (`zip_multiple_xml_unsupported`).
- PDF escaneado sin capa de texto falla `pdf_no_text` (OCR/rasterizado
  en F2).
- Sin consulta de estado DIAN ni validación XAdES.
