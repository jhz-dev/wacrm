# E2E manual — ciclo de trial completo (criterio de aceptación #1 del Scope)

> **Estado: NO ejecutable aún.** Checklist ordenado de pasos manuales con
> comandos `curl`/`psql` reales contra el sandbox local, para que **T6.1**
> lo ejecute de punta a punta. Cubre el criterio #1:
>
> **registro → trial → conectar WhatsApp → conectar Wompi → recibir mensaje →
> IA responde → link de pago → pago reconciliado → deal pagado visible**
>
> más los agregados de T5.2: wizard `/onboarding`, banner de trial en el
> dashboard y avisos preventivos D-3/D-1 del cron.

---

## 0. Precondiciones

| Requisito | Verificación |
| --- | --- |
| `.env.local` completo (ver `.env.local.example`) | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`, `AUTOMATION_CRON_SECRET` |
| Migraciones aplicadas hasta **072** | `psql "$DB_URL" -c '\d accounts'` muestra `onboarding_state jsonb` |
| App corriendo | `pnpm dev` → `http://localhost:3000` responde |
| Credenciales Wompi **sandbox** (`prv_test_…`/`pub_test_…`) del comercio de prueba | a mano para el paso 4 |
| Un número de WhatsApp de prueba (o webhook simulado, paso 7) | — |

Variables de este documento (exportalas en la shell):

```bash
export APP=http://localhost:3000
export SUPA=https://<ref>.supabase.co          # NEXT_PUBLIC_SUPABASE_URL
export ANON=$NEXT_PUBLIC_SUPABASE_ANON_KEY
# Connection string directa del proyecto (Supabase → Settings → Database).
# Sandbox self-hosted: postgresql://postgres:postgres@127.0.0.1:54322/postgres
export DB_URL='postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres'
psqlq() { psql "$DB_URL" -tAc "$1"; }
```

Para los `curl` autenticados como el usuario del sandbox, copiá la cookie de
sesión del navegador (DevTools → Application → Cookies → la `sb-<ref>-auth-token`
completa) y exportala:

```bash
export COOKIE='sb-<ref>-auth-token=<valor>; sb-<ref>-auth-token-code-verifier=<valor>'
```

---

## 1. Registro con elección de tier → trial abierto (trigger 062)

1. En el navegador: `/signup` → completá nombre, email, password y elegí el
   tier **Pro** (20 días de trial; Starter serían 15).
2. Confirmá el email desde el inbox de prueba (Mailpit/Inbucket del sandbox o
   casilla real). El link de confirmación apunta a
   `/auth/callback?next=%2Fonboarding` — **chequear que el redirect post-signup
   NO cae directo al dashboard** (T5.2).

Verificación del trial (psql):

```bash
psqlq "SELECT s.status, s.plan_id, s.trial_ends_at,
              round(extract(epoch from (s.trial_ends_at - now()))/86400) AS dias
       FROM subscriptions s
       JOIN accounts a ON a.id = s.account_id
       JOIN profiles p ON p.account_id = a.id
       WHERE p.email = '<email-del-signup>';"
# esperado: trialing | pro | ~now()+20 días | 20
```

## 2. Aterrizaje en el wizard `/onboarding`

Tras confirmar el email, la app debe dejar al usuario en **`/onboarding`** con
el paso 1 activo ("Conecta tu WhatsApp"), `Paso 1 de 3`, y el botón
"Omitir por ahora" visible.

```bash
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq
# esperado: {"state":{},"detected":{"whatsapp":false,"payments":false},
#            "accountName":"<nombre>","finished":false}
```

## 3. Conectar WhatsApp (paso 1 del wizard)

1. En el wizard: **Abrir ajustes de WhatsApp** → deep-link a
   `/settings?tab=whatsapp`.
2. Completar el registro del número (phone_number_id, WABA, token) y conectar.
   Si no hay número real, usar la configuración de prueba del sandbox
   (ver `docs/whatsapp-connection-troubleshooting.md`).
3. Volver a la pestaña del wizard (el estado se refresca al recuperar el
   foco — detección en vivo, no flag persistido).

```bash
psqlq "SELECT status FROM whatsapp_config WHERE account_id = '<acc_id>';"
# esperado: connected
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq '.detected.whatsapp'
# esperado: true  → checkmark verde en el paso 1
```

## 4. Conectar Wompi BYOA (paso 2 del wizard)

1. **Abrir ajustes de pagos** → `/settings/payments`.
2. Cargar las llaves sandbox del comercio: `prv_test_…`, `pub_test_…` y el
   webhook secret. Guardar y correr el **test de conexión** del panel.

```bash
curl -s -H "Cookie: $COOKIE" $APP/api/wompi/config | jq '.config.status'
# esperado: "connected"
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq '.detected.payments'
# esperado: true  → checkmark verde en el paso 2
```

## 5. Elegir vertical (paso 3) → KB sembrada + flow clonado

1. En el wizard: elegir **Gimnasio** (las 4 cards: Gimnasio / Clases y cursos /
   Consultorio / Tienda), dejar el nombre del negocio prellenado (o editar) y
   **Confirmar y terminar**.
2. Debe aparecer la pantalla final "¡Todo listo!" con CTA al dashboard.

Verificación (best-effort: seed + clone, fallos absorbidos):

```bash
# 5a. Estado persistido en accounts.onboarding_state (071)
psqlq "SELECT onboarding_state FROM accounts WHERE id = '<acc_id>';"
# esperado: {"vertical":"gym","businessName":"<nombre>","completedAt":"<iso>"}

# 5b. KB inicial sembrada (4 documentos vertical:gym:*)
psqlq "SELECT title FROM ai_knowledge_documents
       WHERE account_id = '<acc_id>' AND title LIKE 'vertical:gym:%' ORDER BY title;"
# esperado: vertical:gym:horarios | vertical:gym:precios | vertical:gym:reservas | vertical:gym:politicas

# 5c. Plantilla de flow clonada vía POST /api/flows (draft)
psqlq "SELECT name, status, trigger_type FROM flows
       WHERE account_id = '<acc_id>' ORDER BY created_at DESC LIMIT 1;"
# esperado: "Gimnasio: renovación de membresía" | draft | …

# 5d. (idempotencia) Re-correr el seed no duplica documentos:
curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d '{"vertical":"gym","businessName":"<nombre>"}' $APP/api/onboarding | jq '.seed'
psqlq "SELECT count(*) FROM ai_knowledge_documents
       WHERE account_id = '<acc_id>' AND title LIKE 'vertical:gym:%';"
# esperado: seeded=false, documents=0, count sigue en 4
```

## 6. Banner de trial en el dashboard

1. Ir a `/dashboard` con la suscripción en `trialing`.
2. Debe verse el banner **"Te quedan N días de trial Pro"** con CTA
   **Suscríbete ahora** → `/settings/billing`. N lo calcula el servidor
   (`ceil` de `trial_ends_at - now`), no el cliente.

```bash
# Simular D-1 para ver el copy singular ("Te queda 1 día…"):
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '20 hours'
       WHERE account_id = '<acc_id>' AND status = 'trialing';"
# recargar /dashboard → banner "Te queda 1 día de trial Pro"
# RESTAURAR después: trial_ends_at = created_at + interval '20 days'
```

## 7. Recibir un mensaje de WhatsApp (webhook de Meta)

Con número real: escribir desde otro WhatsApp al número conectado. Sin número
real, simular el webhook de Meta (la ruta verifica `x-hub-signature-256`,
HMAC-SHA256 del body crudo con `META_APP_SECRET`):

```bash
BODY='{"object":"whatsapp_business","entry":[{"id":"<waba_id>","changes":[{"value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"<numero>","phone_number_id":"<phone_number_id>"},"contacts":[{"profile":{"name":"Cliente E2E"},"wa_id":"573001112222"}],"messages":[{"from":"573001112222","id":"wamid.E2E0001","timestamp":"'"$(date +%s)"'","text":{"body":"Hola, ¿qué planes tienen?"},"type":"text"}]},"field":"messages"}]}]}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$META_APP_SECRET" -hex | awk '{print $NF}')"
curl -s -X POST $APP/api/whatsapp/webhook \
  -H 'Content-Type: application/json' -H "x-hub-signature-256: $SIG" \
  -d "$BODY"
# esperado: 200
psqlq "SELECT body FROM messages WHERE id = 'wamid.E2E0001' OR wamid = 'wamid.E2E0001';"
# esperado: "Hola, ¿qué planes tienen?" + contacto/conversación creados
```

## 8. La IA responde

Precondición: IA activada para la cuenta (`/settings?tab=ai`) con provider y
modelo configurados. El mensaje del paso 7 (consulta de planes, FAQ sembrada
en el paso 5) debe disparar `auto-reply`:

```bash
sleep 15
psqlq "SELECT direction, sender_type, left(body, 80) FROM messages
       WHERE conversation_id = '<conv_id>' ORDER BY created_at;"
# esperado: inbound del cliente + outbound de la IA que responde sobre
# planes/horarios SIN inventar precios (la KB dice "los define el negocio").
```

Fallback aceptable documentado: si el provider no responde, la conversación
queda en la cola de atención humana (ver `/dashboard` → ReplyQueue).

## 9. Link de pago

Desde el inbox (conversación del contacto) o vía API con la cookie de sesión
(ruta de dinero: exige módulo `collections` activo — el trial Pro lo incluye —
y rol admin+):

```bash
CONTACT_ID=$(psqlq "SELECT id FROM contacts WHERE account_id='<acc_id>' LIMIT 1;")
DEAL_ID=$(psqlq "SELECT id FROM deals WHERE account_id='<acc_id>' ORDER BY created_at DESC LIMIT 1;")
curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d "{\"contactId\":\"$CONTACT_ID\",\"dealId\":\"$DEAL_ID\",\"name\":\"Mensualidad E2E\",\"amountCents\":150000}" \
  $APP/api/wompi/payment-links | jq
# esperado: 201 {id, url, gatewayLinkId, sent:true}
```

Verificar el ledger y el deal asociado:

```bash
psqlq "SELECT status, amount_cents, deal_id FROM payment_links WHERE account_id='<acc_id>' ORDER BY created_at DESC LIMIT 1;"
# esperado: pending | 150000 | <deal_id>
```

## 10. Pago reconciliado (webhook de Wompi)

Con tarjeta sandbox real (`4242 4242 4242 4242`… de Wompi test) pagar la URL
del paso 9. Sin navegador, simular el evento aprobado firmado con el
`webhook_secret` BYOA de la cuenta (checksum = SHA256 plano de los valores de
`signature.properties` concatenados + `timestamp` + secreto — ver
`src/lib/wompi/signature.ts`):

```bash
GW_LINK_ID='<gatewayLinkId del paso 9>'
TXN_ID='txn-e2e-001'
TS=$(date +%s000)
SECRET='<webhook_secret cargado en /settings/payments>'
CHECKSUM=$(printf '%s' "${TXN_ID}APPROVED${TS}${SECRET}" | shasum -a 256 | awk '{print $1}')
EVENT='{"event":"transaction.updated","environment":"test","timestamp":'"$TS"',"data":{"transaction":{"id":"'"$TXN_ID"'","reference":"PL-E2E","status":"APPROVED","status_message":null,"amount_in_cents":150000,"currency":"COP","payment_link_id":"'"$GW_LINK_ID"'","finalized_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}},"signature":{"properties":["transaction.id","transaction.status"],"checksum":"'"$CHECKSUM"'"}}'
curl -s -X POST $APP/api/wompi/webhook -H 'Content-Type: application/json' \
  -H "x-event-checksum: $CHECKSUM" -d "$EVENT"
# esperado: 200
```

## 11. Deal pagado visible

```bash
psqlq "SELECT status FROM payment_links WHERE gateway_link_id = '$GW_LINK_ID';"
# esperado: paid
psqlq "SELECT status FROM deals WHERE id = '$DEAL_ID';"
# esperado: won  → visible como ganado en /pipelines y en el KPI del dashboard
psqlq "SELECT type, title FROM notifications WHERE account_id='<acc_id>' AND type='payment_link_paid' ORDER BY created_at DESC LIMIT 1;"
# esperado: 1 fila (notificación in-app al owner)
```

UI: `/pipelines` muestra el deal en **Ganado**; `/inbox` muestra el mensaje de
confirmación enviado al pagador; `/dashboard` KPI "Negocios ganados" +1.

## 12. Avisos preventivos D-3/D-1 (cron) + idempotencia

```bash
export CRON="$APP/api/billing/cron"
run_cron() { curl -s -H "x-cron-secret: $AUTOMATION_CRON_SECRET" "$CRON" | jq; }

# D-3: trial termina en 3 días exactos
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '3 days'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron   # esperado: {"trialReminders":1, …}
run_cron   # esperado: {"trialReminders":0, …}  ← idempotente por día
psqlq "SELECT count(*) FROM notifications
       WHERE account_id='<acc_id>' AND type='billing_trial_reminder' AND created_at::date = current_date;"
# esperado: 1 (dos corridas el mismo día NO duplican)

# D-1: mismo ejercicio a 1 día
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '1 day'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron   # trialReminders: 0 si ya hubo aviso HOY (dedupe por cuenta/día);
           # al día siguiente (o con created_at vieja) → 1
```

## 13. Fin de trial → past_due → banner de pago pendiente

```bash
psqlq "UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron
# esperado: {"trialsExpired":1,…}
psqlq "SELECT status FROM subscriptions WHERE account_id='<acc_id>';"
# esperado: past_due
psqlq "SELECT type FROM notifications WHERE account_id='<acc_id>' ORDER BY created_at DESC LIMIT 1;"
# esperado: billing_trial_ended
```

UI: `/dashboard` muestra el banner rojo **"Tienes un pago pendiente"** con CTA
a `/settings/billing` (ya NO el banner de trial); los módulos del plan quedan
gated (`account_has_module` respeta el vencimiento en la DB, 061).

---

## Criterio de cierre

Los 13 pasos en verde en una sola corrida = criterio de aceptación #1 del
Scope verificado end-to-end. Cualquier paso en rojo: capturar comando, salida
y fila/tabla afectada, y abrir issue referenciando este documento (T6.1).

## Limpieza del sandbox

```bash
psqlq "DELETE FROM notifications WHERE account_id='<acc_id>';"   # opcional
# Restaurar el trial si se quiere re-correr:
psqlq "UPDATE subscriptions SET status='trialing',
       trial_ends_at = created_at + interval '20 days'
       WHERE account_id='<acc_id>';"
```
