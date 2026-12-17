-- ============================================================
-- 115_template_catalog.sql — platform-curated starter WhatsApp
-- template catalog (template-catalog-onboarding).
--
-- Expand-only / idempotent. Adds:
--   1. public.template_catalog — global catalog of starter templates
--      (4 slugs x 4 languages), text-only Utility templates.
--   2. Service-role-only access: RLS enabled with zero policies, no
--      privileges for PUBLIC/anon/authenticated, full DML for
--      service_role (same pattern as migration 112).
--   3. Idempotent seed of the 4 starter slugs in es_CO, en_US, pt_BR
--      and ko.
--
-- No account_id: the catalog is global platform config. Account
-- submissions live in message_templates keyed by
-- (account_id, name, language). No media headers or buttons in v1
-- (media headers depend on the deployment-wide META_APP_ID; see
-- docs/whatsapp-templates.md and docs/multi-waba.md).
-- ============================================================

CREATE TABLE IF NOT EXISTS public.template_catalog (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           text NOT NULL,
  language       text NOT NULL,
  name           text NOT NULL,
  category       text NOT NULL,
  sort_order     integer NOT NULL DEFAULT 0,
  is_active      boolean NOT NULL DEFAULT true,
  header_type    text,
  header_content text,
  body_text      text NOT NULL,
  footer_text    text,
  buttons        jsonb,
  sample_values  jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT template_catalog_slug_language_key UNIQUE (slug, language),
  CONSTRAINT template_catalog_category_check
    CHECK (category IN ('Marketing', 'Utility')),
  CONSTRAINT template_catalog_header_type_check
    CHECK (header_type IS NULL OR header_type = 'text'),
  CONSTRAINT template_catalog_slug_check
    CHECK (slug ~ '^[a-z0-9_]+$'),
  CONSTRAINT template_catalog_name_check
    CHECK (name ~ '^[a-z0-9_]+$'),
  CONSTRAINT template_catalog_language_check
    CHECK (length(btrim(language)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_template_catalog_language_active
  ON public.template_catalog (language, is_active, sort_order, slug);

DROP TRIGGER IF EXISTS set_updated_at ON public.template_catalog;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.template_catalog
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- Access model: RLS on, zero policies, service_role only
-- ============================================================
ALTER TABLE public.template_catalog ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.template_catalog FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.template_catalog TO service_role;

-- ============================================================
-- Idempotent seed: 4 slugs x 4 languages = 16 rows
-- All Utility, text-only, no buttons. sample_values.body matches
-- the body variables 1:1.
-- ============================================================
INSERT INTO public.template_catalog (
  slug, language, name, category, sort_order, is_active,
  header_type, header_content, body_text, footer_text, buttons, sample_values
) VALUES
  -- es_CO
  (
    'appointment_reminder', 'es_CO', 'appointment_reminder', 'Utility', 1, true,
    NULL, NULL,
    'Hola {{1}}, te recordamos tu cita de {{2}} el {{3}}. Si necesitas cambiarla, responde a este mensaje.',
    NULL, NULL,
    '{"body":["Ana","Corte de cabello","viernes 19 de diciembre a las 10:00 a. m."]}'::jsonb
  ),
  (
    'payment_reminder', 'es_CO', 'payment_reminder', 'Utility', 2, true,
    NULL, NULL,
    'Hola {{1}}, te recordamos que el pago de {{2}} está pendiente. Puedes responder a este mensaje cuando lo hagas.',
    NULL, NULL,
    '{"body":["Ana","$120.000"]}'::jsonb
  ),
  (
    'quote_followup', 'es_CO', 'quote_followup', 'Utility', 3, true,
    NULL, NULL,
    'Hola {{1}}, te compartimos la cotización de {{2}}. ¿Quieres agendar o resolver alguna duda? Responde a este mensaje.',
    NULL, NULL,
    '{"body":["Ana","plan mensual"]}'::jsonb
  ),
  (
    'order_ready', 'es_CO', 'order_ready', 'Utility', 4, true,
    NULL, NULL,
    'Hola {{1}}, tu pedido de {{2}} está listo. Puedes responder a este mensaje para coordinar la entrega.',
    NULL, NULL,
    '{"body":["Ana","café molido 500 g"]}'::jsonb
  ),
  -- en_US
  (
    'appointment_reminder', 'en_US', 'appointment_reminder', 'Utility', 1, true,
    NULL, NULL,
    'Hi {{1}}, this is a reminder about your {{2}} appointment on {{3}}. If you need to reschedule, reply to this message.',
    NULL, NULL,
    '{"body":["Ana","haircut","Friday, December 19 at 10:00 a.m."]}'::jsonb
  ),
  (
    'payment_reminder', 'en_US', 'payment_reminder', 'Utility', 2, true,
    NULL, NULL,
    'Hi {{1}}, this is a reminder that your payment for {{2}} is pending. You can reply to this message once you make it.',
    NULL, NULL,
    '{"body":["Ana","$120.00"]}'::jsonb
  ),
  (
    'quote_followup', 'en_US', 'quote_followup', 'Utility', 3, true,
    NULL, NULL,
    'Hi {{1}}, here is the quote for {{2}}. Would you like to schedule or ask a question? Reply to this message.',
    NULL, NULL,
    '{"body":["Ana","monthly plan"]}'::jsonb
  ),
  (
    'order_ready', 'en_US', 'order_ready', 'Utility', 4, true,
    NULL, NULL,
    'Hi {{1}}, your order of {{2}} is ready. You can reply to this message to arrange delivery.',
    NULL, NULL,
    '{"body":["Ana","500 g ground coffee"]}'::jsonb
  ),
  -- pt_BR
  (
    'appointment_reminder', 'pt_BR', 'appointment_reminder', 'Utility', 1, true,
    NULL, NULL,
    'Olá {{1}}, estamos lembrando do seu horário de {{2}} em {{3}}. Se precisar remarcar, responda a esta mensagem.',
    NULL, NULL,
    '{"body":["Ana","corte de cabelo","sexta-feira, 19 de dezembro às 10h"]}'::jsonb
  ),
  (
    'payment_reminder', 'pt_BR', 'payment_reminder', 'Utility', 2, true,
    NULL, NULL,
    'Olá {{1}}, lembramos que o pagamento de {{2}} está pendente. Você pode responder a esta mensagem quando fizer o pagamento.',
    NULL, NULL,
    '{"body":["Ana","R$ 120,00"]}'::jsonb
  ),
  (
    'quote_followup', 'pt_BR', 'quote_followup', 'Utility', 3, true,
    NULL, NULL,
    'Olá {{1}}, compartilhamos com você a cotação de {{2}}. Quer agendar ou tirar alguma dúvida? Responda a esta mensagem.',
    NULL, NULL,
    '{"body":["Ana","plano mensal"]}'::jsonb
  ),
  (
    'order_ready', 'pt_BR', 'order_ready', 'Utility', 4, true,
    NULL, NULL,
    'Olá {{1}}, seu pedido de {{2}} está pronto. Você pode responder a esta mensagem para combinar a entrega.',
    NULL, NULL,
    '{"body":["Ana","café moído 500 g"]}'::jsonb
  ),
  -- ko
  (
    'appointment_reminder', 'ko', 'appointment_reminder', 'Utility', 1, true,
    NULL, NULL,
    '안녕하세요 {{1}}님, {{2}} 예약 일정이 {{3}}에 있습니다. 일정을 변경하시려면 이 메시지에 답장해 주세요.',
    NULL, NULL,
    '{"body":["Ana","헤어컷","12월 19일 금요일 오전 10시"]}'::jsonb
  ),
  (
    'payment_reminder', 'ko', 'payment_reminder', 'Utility', 2, true,
    NULL, NULL,
    '안녕하세요 {{1}}님, {{2}} 결제가 아직 완료되지 않았습니다. 결제하신 후 이 메시지에 답장해 주세요.',
    NULL, NULL,
    '{"body":["Ana","$120.00"]}'::jsonb
  ),
  (
    'quote_followup', 'ko', 'quote_followup', 'Utility', 3, true,
    NULL, NULL,
    '안녕하세요 {{1}}님, {{2}} 견적서를 보내드립니다. 예약하시거나 궁금한 점이 있으신가요? 이 메시지에 답장해 주세요.',
    NULL, NULL,
    '{"body":["Ana","월간 플랜"]}'::jsonb
  ),
  (
    'order_ready', 'ko', 'order_ready', 'Utility', 4, true,
    NULL, NULL,
    '안녕하세요 {{1}}님, {{2}} 주문이 준비되었습니다. 배송 일정을 조율하시려면 이 메시지에 답장해 주세요.',
    NULL, NULL,
    '{"body":["Ana","분쇄 커피 500g"]}'::jsonb
  )
ON CONFLICT (slug, language) DO UPDATE SET
  name = EXCLUDED.name,
  category = EXCLUDED.category,
  sort_order = EXCLUDED.sort_order,
  is_active = EXCLUDED.is_active,
  header_type = EXCLUDED.header_type,
  header_content = EXCLUDED.header_content,
  body_text = EXCLUDED.body_text,
  footer_text = EXCLUDED.footer_text,
  buttons = EXCLUDED.buttons,
  sample_values = EXCLUDED.sample_values
WHERE public.template_catalog.name IS DISTINCT FROM EXCLUDED.name
   OR public.template_catalog.category IS DISTINCT FROM EXCLUDED.category
   OR public.template_catalog.sort_order IS DISTINCT FROM EXCLUDED.sort_order
   OR public.template_catalog.is_active IS DISTINCT FROM EXCLUDED.is_active
   OR public.template_catalog.header_type IS DISTINCT FROM EXCLUDED.header_type
   OR public.template_catalog.header_content IS DISTINCT FROM EXCLUDED.header_content
   OR public.template_catalog.body_text IS DISTINCT FROM EXCLUDED.body_text
   OR public.template_catalog.footer_text IS DISTINCT FROM EXCLUDED.footer_text
   OR public.template_catalog.buttons IS DISTINCT FROM EXCLUDED.buttons
   OR public.template_catalog.sample_values IS DISTINCT FROM EXCLUDED.sample_values;
