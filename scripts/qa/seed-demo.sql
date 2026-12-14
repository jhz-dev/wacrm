-- seed-demo.sql — datos de prueba para evaluar la app (inbox, pipeline, contactos, negocios)
--
-- Uso (local o Cloud; NUNCA producción):
--   psql "$DATABASE_URL" -v account_id=<uuid> -v user_id=<uuid> -f scripts/qa/seed-demo.sql
--
-- Cómo obtener los IDs (stack local):
--   psql "postgresql://postgres:postgres@127.0.0.1:54322/postgres" -c "
--     select a.id as account_id, u.id as user_id
--     from accounts a join auth.users u on u.id = a.owner_user_id
--     order by a.created_at desc limit 1;"
--
-- La cuenta debe existir y estar confirmada. Es idempotente: borra los datos de
-- esa cuenta (contacts/conversations/messages/deals/tags/pipelines) y los recrea.
-- No toca auth.users.

\set ON_ERROR_STOP on

\if :{?account_id}
\else
  \echo 'Falta -v account_id=<uuid> (ver el encabezado)'
  \quit 1
\endif
\if :{?user_id}
\else
  \echo 'Falta -v user_id=<uuid> (ver el encabezado)'
  \quit 1
\endif

begin;

delete from deals where account_id = :'account_id';
delete from messages where conversation_id in (
  select id from conversations where account_id = :'account_id'
);
delete from conversations where account_id = :'account_id';
delete from contact_tags where contact_id in (
  select id from contacts where account_id = :'account_id'
);
delete from tags where account_id = :'account_id';
delete from contacts where account_id = :'account_id';
delete from pipeline_stages where pipeline_id in (
  select id from pipelines where account_id = :'account_id'
);
delete from pipelines where account_id = :'account_id';

insert into pipelines (id, user_id, account_id, name)
values (gen_random_uuid(), :'user_id', :'account_id', 'Ventas');

insert into pipeline_stages (id, pipeline_id, name, position, color)
select gen_random_uuid(), p.id, s.name, s.pos, s.color
from pipelines p
cross join (values
  ('Nuevo', 0, '#64748b'),
  ('Contactado', 1, '#0ea5e9'),
  ('Propuesta', 2, '#d97706'),
  ('Ganado', 3, '#059669')
) as s(name, pos, color)
where p.account_id = :'account_id' and p.name = 'Ventas';

insert into contacts (id, user_id, account_id, phone, name, company, email) values
  (gen_random_uuid(), :'user_id', :'account_id', '+573001112233', 'María González', 'Tienda Moda Rosa', 'maria@modarosa.co'),
  (gen_random_uuid(), :'user_id', :'account_id', '+573104445566', 'Carlos Ruiz', 'Oficinas Andinas', 'carlos@oficinasandinas.co'),
  (gen_random_uuid(), :'user_id', :'account_id', '+573205556677', 'Laura Martínez', '', 'laura.m@gmail.com'),
  (gen_random_uuid(), :'user_id', :'account_id', '+573156667788', 'Andrés Vélez', 'Distribuidora Vélez', 'andres@dvelez.co'),
  (gen_random_uuid(), :'user_id', :'account_id', '+573017778899', 'Sofía Ramírez', '', ''),
  (gen_random_uuid(), :'user_id', :'account_id', '+573219990011', 'Diego Herrera', 'Ferretería El Tornillo', '');

insert into conversations (id, user_id, account_id, contact_id, status, last_message_text, last_message_at, unread_count)
select gen_random_uuid(), :'user_id', :'account_id', c.id, v.status, v.last, now() - make_interval(mins => v.mins), v.unread
from (values
  ('+573001112233', 'open',    '¿Y se puede pagar con Nequi?', 4, 2),
  ('+573104445566', 'pending', '¿Te la envío por aquí?', 38, 1),
  ('+573205556677', 'open',    'Listo, hago el pedido.', 95, 0),
  ('+573156667788', 'closed',  '¡Gracias a ti! Cualquier cosa, escríbenos.', 1560, 0)
) as v(phone, status, last, mins, unread)
join contacts c on c.account_id = :'account_id' and c.phone = v.phone;

insert into messages (id, conversation_id, sender_type, content_type, content_text, status, created_at)
select gen_random_uuid(), conv.id, m.sender, 'text', m.txt, m.status, now() - make_interval(mins => m.mins)
from (values
  ('+573001112233', 'customer', 'Hola, vi el vestido azul en Instagram. ¿Lo tienen en talla M?', 30, 'delivered'),
  ('+573001112233', 'agent',    '¡Hola María! Sí, lo tenemos en M. Te lo reservo por 24 horas.', 26, 'read'),
  ('+573001112233', 'customer', 'Perfecto, ¿cuánto cuesta con envío a Medellín?', 18, 'delivered'),
  ('+573001112233', 'customer', '¿Y se puede pagar con Nequi?', 4, 'delivered'),
  ('+573104445566', 'customer', 'Buenos días, necesito cotización de 10 sillas para oficina', 80, 'delivered'),
  ('+573104445566', 'bot',      '¡Hola Carlos! Ya te paso con un asesor.', 79, 'read'),
  ('+573104445566', 'agent',    'Hola Carlos, te comparto la cotización. ¿Te la envío por aquí?', 38, 'read'),
  ('+573205556677', 'customer', '¿Tienen envío el mismo día en Bogotá?', 120, 'delivered'),
  ('+573205556677', 'agent',    'Sí, si pides antes de las 2 pm.', 110, 'read'),
  ('+573205556677', 'customer', 'Listo, hago el pedido.', 95, 'delivered'),
  ('+573156667788', 'customer', 'Gracias, ya recibí el pedido.', 1620, 'delivered'),
  ('+573156667788', 'agent',    '¡Gracias a ti! Cualquier cosa, escríbenos.', 1560, 'read')
) as m(phone, sender, txt, mins, status)
join contacts c on c.account_id = :'account_id' and c.phone = m.phone
join conversations conv on conv.account_id = :'account_id' and conv.contact_id = c.id;

insert into deals (id, user_id, account_id, pipeline_id, stage_id, contact_id, conversation_id, title, value, currency, status)
select gen_random_uuid(), :'user_id', :'account_id', p.id, s.id, c.id, conv.id, d.title, d.value, 'COP', d.status
from (values
  ('+573001112233', 'Propuesta', 'Vestido azul — María González', 180000, 'open'),
  ('+573104445566', 'Contactado', '10 sillas de oficina — Carlos Ruiz', 1250000, 'open'),
  ('+573205556677', 'Ganado', 'Pedido Laura Martínez', 95000, 'won')
) as d(phone, stage, title, value, status)
join pipelines p on p.account_id = :'account_id' and p.name = 'Ventas'
join pipeline_stages s on s.pipeline_id = p.id and s.name = d.stage
join contacts c on c.account_id = :'account_id' and c.phone = d.phone
join conversations conv on conv.account_id = :'account_id' and conv.contact_id = c.id;

insert into tags (id, user_id, account_id, name) values
  (gen_random_uuid(), :'user_id', :'account_id', 'VIP'),
  (gen_random_uuid(), :'user_id', :'account_id', 'Mayorista'),
  (gen_random_uuid(), :'user_id', :'account_id', 'Nuevo');

insert into contact_tags (contact_id, tag_id)
select c.id, t.id
from (values ('+573001112233', 'VIP'), ('+573104445566', 'Mayorista'), ('+573205556677', 'Nuevo')) as v(phone, tag)
join contacts c on c.account_id = :'account_id' and c.phone = v.phone
join tags t on t.account_id = :'account_id' and t.name = v.tag;

commit;
