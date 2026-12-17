# DPA / subprocessor checklist (owner + legal)

Internal checklist — verified 2026-12-15 from official provider pages. **This
file does not claim any contract is signed, executed, or legally sufficient.**
Mark each item with evidence (account screenshot, downloaded PDF, contract
reference, date) before making customer commitments or publishing legal copy.
Status column: `[ ] verificar` = not confirmed in repo/accounts yet.

## AI providers

| Provider | Purpose | Official DPA / contact | Official subprocessors / trust | Pending / verificar |
| --- | --- | --- | --- | --- |
| OpenRouter | Primary chat/vision/STT inference | <https://openrouter.ai/assets/data-processing-agreement.pdf> (last updated 2026-12-02, effective 2027-01-10; also linked from <https://openrouter.ai/business> and `/data-processing-agreement`). DPA applies through ToS; signed copy on request (Business/Enterprise; Enterprise customizations). | <https://trust.openrouter.ai/> | [ ] verificar tier actual (Standard vs Business), si hace falta copia firmada, configuración "ZDR only", allowlist de providers y países de `deepseek/deepseek-v4-flash`. EU routing requiere Business y base URL `https://eu.openrouter.ai/api/v1`. |
| Mistral AI | Fallback chat + optional STT | DPA: <https://legal.mistral.ai/terms/data-processing-addendum/> (effective 2026-07-27). Privacy/DPA contact: `privacy@mistral.ai`. ZDR request: <https://help.mistral.ai/en/articles/347612-can-i-activate-zero-data-retention-zdr>; docs: <https://docs.mistral.ai/admin/monitor-comply/zero-data-retention>. | <https://trust.mistral.ai/subprocessors> (subscribe to updates in Trust Center; DPA §7.1/7.2). | [ ] verificar aceptación/ejecución del DPA por Chatteo; aprobación ZDR en la org; revisión legal de transferencia Colombia→UE/Francia (Ley 1581/Decreto 1377, SCCs del DPA); disponibilidad real de `mistral-small-latest` en `https://api.eu.mistral.ai/v1/models`; si se exige residencia UE, configurar `AI_PLATFORM_FALLBACK_BASE_URL=https://api.eu.mistral.ai/v1` (+10% en tokens). Regional EU: solo function calling como tool; sin Agents/Batch/Files; control plane puede salir de la región. |
| OpenAI | Embeddings (`text-embedding-3-small`, 1536) | DPA: <https://openai.com/policies/data-processing-addendum> (effective 2026-01-01; PDF <https://cdn.openai.com/pdf/openai-data-processing-addendum.pdf>). Execution flow linked from the policy page. Contact `privacy@openai.com`. | <https://platform.openai.com/subprocessors> | [ ] verificar si Chatteo ejecutó el DPA en la cuenta de plataforma, si se usa OpenAI directo o embeddings vía OpenRouter, y opciones de residencia/retención contractuales. |

## Platform / operational providers

| Provider | Purpose | Official DPA / terms | Official subprocessors / trust | Pending / verificar |
| --- | --- | --- | --- | --- |
| Supabase | Postgres/Auth/Storage | DPA: <https://supabase.com/legal/customer-resources/data-processing-addendum>; Terms: <https://supabase.com/terms> | <https://supabase.com/legal/customer-resources/subprocessor-list> | [ ] verificar región del proyecto (idealmente EU si se requiere residencia), aceptación/ejecución del DPA por ToS, y copia/registro para el expediente. DPA §6.1: DB/backups en la región del proyecto; metadata/logs pueden procesarse fuera. |
| Render | App compute / env secrets | DPA: <https://render.com/dpa> (last modified 2025-01-13); ToS incorporates DPA: <https://render.com/terms> | <https://render.com/trust> | [ ] verificar aceptación en la cuenta, descargar copia del GDPR DPA desde Dashboard Document Center/trust, y región de los servicios. Render indica procesamiento primario en US con DPF/SCCs. |
| Cloudflare | DNS/proxy/CDN/WAF | DPA: <https://www.cloudflare.com/cloudflare-customer-dpa>; self-serve subscription agreement: <https://www.cloudflare.com/terms/> | Cloudflare Trust Hub / DPA page | [ ] verificar cuenta/plan y si se necesita copia firmada o basta incorporación por ToS; revisar SCCs y subprocessors aplicables. |
| Resend | Auth/transactional email | DPA: <https://resend.com/legal/dpa>; GDPR page: <https://resend.com/security/gdpr> (pre-signed Article 28 DPA executed on signup; download signed copy from Settings → Documents; contact `privacy@resend.com`) | <https://resend.com/legal/subprocessors> (14 days notice) | [ ] verificar que la cuenta exista con el email correcto y descargar la copia firmada desde `/settings/documents`. Resend no firma DPAs país-específicos; datos almacenados en US (SCCs + DPF). |
| Meta (WhatsApp Business Platform) | WhatsApp message transport | Terms: <https://www.facebook.com/legal/Meta-Terms-for-WhatsApp-Business-Platform>; Data Processing Terms: <https://whatsapp.com/legal/business-data-processing-terms>; Meta Data Processing Terms: <https://www.facebook.com/legal/terms/dataprocessing> | Meta Business/developer portal / Trust Center | [ ] verificar términos aceptados por la app de Meta y por cada WABA, roles controller/processor, y si se requiere acuerdo adicional o región de procesamiento. |
| Wompi (Bancolombia) | Payment gateway | Privacy policy: <https://wompi.com/es/co/politica-de-privacidad>; authorization/regulation PDFs at `wompi.com/assets/downloadble/`. No public DPA equivalent located in official pages. | Wompi/Bancolombia commercial contact | [ ] verificar contrato comercial, DPA/acuerdo de encargado si existe, roles frente a datos de pago y contacto legal con Wompi/Bancolombia. No afirmar DPA firmado. |

## Cross-cutting items before customer commitments

- [ ] verificar si Chatteo es responsable (controller) y cada proveedor encargado
  (processor/subprocessor) en la política de privacidad y en los términos con
  clientes; alinear `apps/landing/app/privacidad` y `apps/landing/app/terminos` solo con
  hechos confirmados.
- [ ] verificar notificación de subprocesadores/cambios (OpenRouter, Mistral,
  Supabase, Render, Cloudflare, Resend, Meta, Wompi) y suscribirse a las listas
  de actualización (Mistral Trust Center, Resend subprocessors, Supabase
  subprocessor list, Render trust, OpenRouter trust).
- [ ] verificar transferencias internacionales Colombia→EEUU/UE y mecanismos
  (SCCs/DPF) según Ley 1581/Decreto 1377 y política interna de tratamiento de
  datos; guardar evidencia en el expediente legal.
- [ ] verificar proveedores legacy `NAN` no usados en producción comercial
  (`NAN_API_KEY` fuera de producción una vez verificado el cutover).
- [ ] verificar configuración de entorno: `AI_PLATFORM_ZDR=true`, provider
  allowlist (`AI_PLATFORM_PROVIDER_ONLY`), y si aplica residencia EU:
  `AI_PLATFORM_FALLBACK_BASE_URL=https://api.eu.mistral.ai/v1` (+10% costo
  regional verificado) y modelo EU disponible según `GET /v1/models`.
