# Document parser (M3)

Módulo `parser` del plan Business: convierte facturas electrónicas DIAN
(XML UBL 2.1 / ZIP con un XML) y PDF/fotos (extracción IA + revisión
humana) en documentos canónicos con validación aritmética y export
futuro (S4/S5).

## Estado de slices

- **S1–S2 (este cambio)**: migración `101_parser_core.sql`, parser XML
  determinista, validación, sniff/límites, extracción IA PDF/imagen,
  worker/cola y cron `/api/parser/cron`. Sin APIs de documentos, UI ni
  export todavía.
- S3–S5: endpoints `/api/parser/documents*`, hook WhatsApp, export
  XLSX/CSV y UI `/documentos`.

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

- `PARSER_ENABLED` es un kill switch **default OFF**: solo el valor
  literal `true` (trim/case-insensitive) lo habilita. Cualquier otro
  valor o ausencia lo deja apagado.
- Además se exige `hasModule(accountId, 'parser')` (plan Business),
  fail-closed ante error/throw. El gate vive en `src/lib/parser/gate.ts`.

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
`src/lib/parser/limits.ts`.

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

`PARSER_ENABLED=false` (y deshabilitar el cron) apaga todo sin
down-migration: tablas y bucket quedan inertes y los datos persisten.

## Limitaciones MVP

- ZIP con más de un XML no soportado (`zip_multiple_xml_unsupported`).
- PDF escaneado sin capa de texto falla `pdf_no_text` (OCR/rasterizado
  en F2).
- Sin consulta de estado DIAN ni validación XAdES.
