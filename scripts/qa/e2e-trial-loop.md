# E2E manual — ciclo de trial completo (criterio de aceptación #1 del Scope)

> **Checklist EJECUTABLE (T6.1).** Pasos manuales ordenados con comandos
> `curl`/`psql` reales contra el sandbox local y outputs esperados concretos.
> Cubre el criterio #1:
>
> **registro → trial → conectar WhatsApp → conectar Wompi → recibir mensaje →
> IA responde → link de pago → pago reconciliado → deal pagado visible**
>
> más los agregados de T5.2: wizard `/onboarding`, banner de trial y avisos
> preventivos D-3/D-1 del cron.
>
> Regla de esta corrida: **cada paso debe assertear su salida esperada.**
> No hay "fallback aceptable": si la IA no responde en el paso 8, la corrida
> FALLA ahí (capturar logs del servidor + fila de `messages`).

---

## 0. Precondiciones

| Requisito | Verificación |
| --- | --- |
| `apps/web/.env.local` completo (ver `.env.example`) | `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`, `AUTOMATION_CRON_SECRET` |
| Migraciones aplicadas hasta **072** | `psqlq "\d accounts"` muestra `onboarding_state jsonb` |
| App corriendo | `pnpm dev` → `http://localhost:3000` responde |
| Credenciales Wompi **sandbox** (`prv_test_…`/`pub_test_…` + webhook secret) | a mano para el paso 4 |
| Key de LLM (paso 0.2) — OpenRouter u otro provider OpenAI-compatible | a mano, o mock local (variante B de 0.2) |

### Scripts QA: credenciales por entorno

Los scripts de `scripts/qa/` no llevan credenciales hardcodeadas:

- `scripts/qa/start-qa-mocks.sh` genera `META_APP_SECRET`,
  `AUTOMATION_CRON_SECRET` y las claves Wompi mock aleatorias por corrida en el
  bloque `QA E2E BLOCK` de **`apps/web/.env.local`** (es el env que lee Next;
  se respetan los secretos del entorno si ya estaban). Ese bloque queda en
  disco: borralo al terminar la corrida y nunca lo copies a un deploy.
- `scripts/qa/run-e2e-steps.sh` exige `E2E_PASSWORD` (y opcionalmente
  `E2E_STARTER_PASSWORD`) en el entorno; la contraseña viaja por
  `--password-env`/entorno, nunca por argv ni se escribe en logs/estado.
- `scripts/qa/record-billing-flow.mjs` exige `QA_PASSWORD` o `E2E_PASSWORD`
  en el entorno (el estado `e2e.env` ya no guarda contraseñas).
- `scripts/qa/record-onboarding-wizard.mjs` exige `QA_PASSWORD` y
  `QA_WOMPI_WEBHOOK_SECRET` en el entorno.

```bash
export E2E_PASSWORD='<password-de-prueba>'
export QA_PASSWORD='<password-de-prueba>'
export QA_WOMPI_WEBHOOK_SECRET='<webhook-secret-del-mock>'
```

Los scripts QA escriben cookies/estado/certs/logs bajo `demos/w2/` (gitignoreado)
con permisos restrictivos. Las cookies y logs pueden contener credenciales de
cuentas efímeras: borralos cuando no necesites la corrida y no los compartas.

```bash
export APP=http://localhost:3000
# Connection string del proyecto (Supabase → Settings → Database):
# completá ref/región/password reales en tu shell; nunca los commitees.
# Sandbox self-hosted: postgresql://postgres:postgres@127.0.0.1:54322/postgres
export DB_URL='<tu-connection-string-de-postgres>'
psqlq() { psql "$DB_URL" -tAc "$1"; }
```

Para los `curl` autenticados como el usuario del sandbox, copiá la cookie de
sesión del navegador (DevTools → Application → Cookies → las `sb-<ref>-auth-token*`)
y exportala:

```bash
export COOKIE='sb-<ref>-auth-token=<valor>; sb-<ref>-auth-token-code-verifier=<valor>'
```

### 0.1 Pipeline default (lo necesita la calificación de leads del paso 8)

La calificación crea el deal en el pipeline MÁS ANTIGUO de la cuenta
(`src/lib/ai/qualification.ts`); sin pipeline, el deal se omite. Crealo en la
UI (`/pipelines` → nuevo pipeline con sus etapas) o por psql:

```bash
OWNER=$(psqlq "SELECT owner_user_id FROM accounts WHERE id='<acc_id>';")
psqlq "INSERT INTO pipelines (user_id, account_id, name) VALUES ('$OWNER','<acc_id>','Ventas');"
PID=$(psqlq "SELECT id FROM pipelines WHERE account_id='<acc_id>' ORDER BY created_at LIMIT 1;")
# pipeline_stages.color es NOT NULL sin default — omitirlo rompe el INSERT.
psqlq "INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES
       ('$PID','Nuevo',0,'#3b82f6'),('$PID','Negociación',1,'#f59e0b'),('$PID','Ganado',2,'#22c55e');"
```

> `<acc_id>` se obtiene tras el paso 1 con:
> `psqlq "SELECT account_id FROM profiles WHERE email='<email>';"`

### 0.2 Activar la IA (responde en el paso 8 y califica en el 8b)

La `api_key` de `ai_configs` va cifrada (AES-256-GCM con `ENCRYPTION_KEY`):
**configurar SIEMPRE por UI (`/settings?tab=ai`) o `POST /api/ai/config`**,
nunca por psql. Encender `is_active` y `auto_reply_enabled`.

**Variante A — OpenRouter (sandbox real):** provider *OpenAI-compatible*,
base URL `https://openrouter.ai/api/v1`, modelo económico (ej.
`openai/gpt-4o-mini`), API key de OpenRouter.

**Variante B — mock local openai_compatible (sin costo/red):** el provider
`openai_compatible` agrega `/chat/completions` al base_url
(`src/lib/ai/providers/openai-compatible.ts`), así que cualquier servidor que
responda ese POST sirve:

```bash
cat > /tmp/mock-llm.mjs <<'EOF'
import { createServer } from 'node:http';
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'chatcmpl-mock', object: 'chat.completion', created: Date.now(),
      model: 'mock',
      choices: [{ index: 0, finish_reason: 'stop',
        message: { role: 'assistant',
          content: '¡Hola! Gracias por escribir. En breve una persona del equipo te comparte los planes y precios disponibles.' } }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    }));
  });
}).listen(4010, () => console.log('mock LLM en http://127.0.0.1:4010'));
EOF
node /tmp/mock-llm.mjs &   # app en Docker → usar http://host.docker.internal:4010/v1
```

Configurar en `/settings?tab=ai`: provider *OpenAI-compatible*, base URL
`http://127.0.0.1:4010/v1`, modelo `mock`, key `sk-mock` (cualquier string),
auto-reply ON.

Verificación:

```bash
psqlq "SELECT provider, model, is_active, auto_reply_enabled, base_url
       FROM ai_configs WHERE account_id='<acc_id>';"
# esperado: openai_compatible | <modelo> | t | t | <base_url>
```

---

## 1. Registro con elección de tier → trial abierto (trigger 062)

1. Navegador: `/signup` → nombre, email, password, tier **Pro** (20 días;
   Starter serían 15).
2. Confirmar el email recibido. El link apunta a
   `/auth/callback?next=%2Fonboarding` — **el redirect post-signup NO cae
   directo al dashboard** (T5.2).

```bash
psqlq "SELECT s.status, s.plan_id,
              round(extract(epoch from (s.trial_ends_at - now()))/86400) AS dias
       FROM subscriptions s
       JOIN profiles p ON p.account_id = s.account_id
       WHERE p.email = '<email-del-signup>';"
# esperado: trialing|pro|20
```

## 2. Aterrizaje en el wizard `/onboarding`

La app deja al usuario en **`/onboarding`**: paso 1 activo
("Conecta tu WhatsApp"), "Paso 1 de 3", botón "Omitir por ahora" visible.

```bash
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq -c .
# esperado: {"state":{},"detected":{"whatsapp":false,"payments":false},
#            "accountName":"<nombre>","finished":false}
```

## 3. Conectar WhatsApp (paso 1 del wizard)

1. **Abrir ajustes de WhatsApp** → deep-link a `/settings?tab=whatsapp`.
2. Registrar el número (phone_number_id, WABA, token) y conectar. Sin número
   real: configuración de prueba del sandbox (ver
   `docs/whatsapp-connection-troubleshooting.md`).
3. Volver a la pestaña del wizard: el checkmark aparece al recuperar el foco
   (detección en vivo, no flag persistido).

```bash
psqlq "SELECT status FROM whatsapp_config WHERE account_id='<acc_id>';"
# esperado: connected
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq '.detected.whatsapp'
# esperado: true
```

## 4. Conectar Wompi BYOA (paso 2 del wizard)

1. **Abrir ajustes de pagos** → `/settings/payments`.
2. Cargar llaves sandbox (`prv_test_…`, `pub_test_…`) + webhook secret.
   Guardar y correr el **test de conexión** del panel (debe dar OK).

```bash
curl -s -H "Cookie: $COOKIE" $APP/api/wompi/config | jq -r '.config.status'
# esperado: "connected"
curl -s -H "Cookie: $COOKIE" $APP/api/onboarding | jq '.detected.payments'
# esperado: true
```

## 5. Elegir vertical (paso 3) → KB sembrada + flow clonado

1. Elegir **Gimnasio** (cards: Gimnasio / Clases y cursos / Consultorio /
   Tienda), dejar el nombre prellenado (o editar) y **Confirmar y terminar**.
2. Debe aparecer "¡Todo listo!" con CTA "Ir al dashboard".

```bash
# 5a. Estado persistido (071)
psqlq "SELECT onboarding_state FROM accounts WHERE id='<acc_id>';"
# esperado: {"vertical":"gym","businessName":"<nombre>","completedAt":"<iso>"}

# 5b. KB inicial sembrada (4 documentos vertical:gym:*)
psqlq "SELECT title FROM ai_knowledge_documents
       WHERE account_id='<acc_id>' AND title LIKE 'vertical:gym:%' ORDER BY title;"
# esperado: vertical:gym:horarios / vertical:gym:politicas / vertical:gym:precios / vertical:gym:reservas

# 5c. Plantilla clonada vía POST /api/flows (draft)
psqlq "SELECT name, status FROM flows WHERE account_id='<acc_id>'
       ORDER BY created_at DESC LIMIT 1;"
# esperado: Gimnasio: renovación de membresía|draft

# 5d. Idempotencia: re-correr la confirmación NO duplica KB ni flow.
#     (El wizard omite el clonado si la vertical ya fue confirmada —
#     confirm-vertical.ts; el seed es idempotente por documento.)
curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d '{"vertical":"gym","businessName":"<nombre>"}' $APP/api/onboarding | jq -c '.seed'
psqlq "SELECT count(*) FROM ai_knowledge_documents
       WHERE account_id='<acc_id>' AND title LIKE 'vertical:gym:%';"
psqlq "SELECT count(*) FROM flows WHERE account_id='<acc_id>' AND name LIKE 'Gimnasio:%';"
# esperado: {"seeded":false,"documents":0,...} | 4 | 1
```

## 6. Banner de trial en el dashboard

1. `/dashboard` con la suscripción en `trialing` → banner
   **"Te quedan N días de trial Pro"** + CTA **"Suscríbete ahora"** →
   `/settings/billing`. N se calcula en el servidor (`ceil` de
   `trial_ends_at - now`), no en el cliente.

```bash
# Copy singular (D-1): "Te queda 1 día de trial Pro"
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '20 hours'
       WHERE account_id='<acc_id>' AND status='trialing';"
# recargar /dashboard → assertear banner singular
# RESTAURAR: trial_ends_at = created_at + interval '20 days'
```

## 7. Recibir mensajes de WhatsApp (webhook de Meta firmado)

Con número real: escribir desde otro WhatsApp al número conectado. Sin número
real, simular 3 inbound del mismo cliente (el 3º dispara el gate de
calificación `QUALIFY_EVERY_N_TURNS=3`). La ruta verifica
`x-hub-signature-256` (HMAC-SHA256 del body crudo con `META_APP_SECRET`).

```bash
send_inbound() {  # $1 = wamid, $2 = texto
  local BODY='{"object":"whatsapp_business","entry":[{"id":"<waba_id>","changes":[{"value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"<numero>","phone_number_id":"<phone_number_id>"},"contacts":[{"profile":{"name":"Cliente E2E"},"wa_id":"573001112222"}],"messages":[{"from":"573001112222","id":"'"$1"'","timestamp":"'"$(date +%s)"'","text":{"body":"'"$2"'"},"type":"text"}]},"field":"messages"}]}]}'
  local SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$META_APP_SECRET" -hex | awk '{print $NF}')"
  curl -s -o /dev/null -w '%{http_code}\n' -X POST $APP/api/whatsapp/webhook \
    -H 'Content-Type: application/json' -H "x-hub-signature-256: $SIG" -d "$BODY"
}
send_inbound wamid.E2E0001 "Hola, ¿qué precios tienen?"
send_inbound wamid.E2E0002 "Me interesa una mensualidad, ¿cuánto cuesta?"
send_inbound wamid.E2E0003 "Quiero comprar hoy mismo"

psqlq "SELECT message_id, sender_type, content_text FROM messages
       WHERE message_id LIKE 'wamid.E2E%' ORDER BY created_at;"
# esperado: 3 filas | sender_type=customer | content_text = los textos enviados
CONV_ID=$(psqlq "SELECT conversation_id FROM messages WHERE message_id='wamid.E2E0001';")
CONTACT_ID=$(psqlq "SELECT contact_id FROM conversations WHERE id='$CONV_ID';")
```

> Los textos usan keywords "calientes" de calificación
> (`precio/cuesta/mensualidad/quiero comprar` — `src/lib/ai/qualification.ts`).

## 8. La IA responde (assert real — sin fallback)

Precondición: paso 0.2 completo y módulo `crm_ai` vivo (el trial Pro lo
incluye). Cada inbound debe generar su respuesta outbound:

```bash
sleep 20
psqlq "SELECT sender_type, left(content_text, 70) FROM messages
       WHERE conversation_id='$CONV_ID' ORDER BY created_at;"
# esperado: tras CADA customer inbound, una fila saliente
# (sender_type='agent', sender_id NULL o del owner de la config) con
# content_text NO vacío. Con variante B: el texto fijo del mock.
# SI NO HAY RESPUESTA → FAIL: revisar logs del server ([ai]/[auto-reply])
# y ai_configs del paso 0.2. No continuar.
```

## 8b. Calificación → deal creado (gate cada 3 turnos de cliente)

El 3er inbound del paso 7 dispara la calificación (LLM + reglas):

```bash
psqlq "SELECT d.title, d.status, d.value FROM deals d
       WHERE d.account_id='<acc_id>' ORDER BY d.created_at DESC LIMIT 1;"
# esperado: 1 deal creado en el pipeline del paso 0.1 (status 'open'/'active').
# ¿La IA sugirió solo 'tag'? → sin deal: verificar el prompt de calificación
# y las keywords del paso 7.
# ALTERNATIVA DOCUMENTADA (si el sandbox no tiene LLM utilizable): crear el
# deal a mano y seguir desde el paso 9:
#   psqlq "INSERT INTO deals (user_id, account_id, pipeline_id, stage_id,
#          contact_id, conversation_id, title, value, currency, status)
#          VALUES ('$OWNER','<acc_id>','$PID','<stage_id>','$CONTACT_ID',
#          '$CONV_ID','Mensualidad E2E',150000,'COP','open');"
DEAL_ID=$(psqlq "SELECT id FROM deals WHERE account_id='<acc_id>'
                 ORDER BY created_at DESC LIMIT 1;")
```

## 9. Link de pago

Ruta de dinero: exige módulo `collections` (trial Pro lo incluye) y rol
admin+. Desde `/inbox` (acción de cobro) o curl con la cookie:

```bash
curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d "{\"contactId\":\"$CONTACT_ID\",\"dealId\":\"$DEAL_ID\",\"name\":\"Mensualidad E2E\",\"amountCents\":150000}" \
  $APP/api/wompi/payment-links | jq -c '{id,url,gatewayLinkId,sent}'
# esperado: 201 {id, url https://…, gatewayLinkId, sent:true}

psqlq "SELECT status, amount_cents, deal_id FROM payment_links
       WHERE account_id='<acc_id>' ORDER BY created_at DESC LIMIT 1;"
# esperado: open|150000|<deal_id>   ← el estado inicial es 'open' (065)
GW_LINK_ID=$(psqlq "SELECT gateway_link_id FROM payment_links
                    WHERE account_id='<acc_id>' ORDER BY created_at DESC LIMIT 1;")
```

## 10. Pago reconciliado (webhook de Wompi firmado)

Opción real: pagar la URL del paso 9 con tarjeta sandbox de Wompi
(`4242 4242 4242 4242`, cualquier fecha/CVV) — el webhook lo dispara Wompi.

Opción simulada: el checksum es SHA256 **plano** (no HMAC) de los valores de
`signature.properties` concatenados en orden + `timestamp` + webhook secret de
la cuenta (`src/lib/wompi/signature.ts`):

```bash
TXN_ID='txn-e2e-001'
TS=$(date +%s000)
SECRET='<webhook_secret cargado en /settings/payments>'
CHECKSUM=$(printf '%s' "${TXN_ID}APPROVED${TS}${SECRET}" | shasum -a 256 | awk '{print $1}')
EVENT='{"event":"transaction.updated","environment":"test","timestamp":'"$TS"',"data":{"transaction":{"id":"'"$TXN_ID"'","reference":"PL-E2E","status":"APPROVED","status_message":null,"amount_in_cents":150000,"currency":"COP","payment_link_id":"'"$GW_LINK_ID"'","finalized_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}},"signature":{"properties":["transaction.id","transaction.status"],"checksum":"'"$CHECKSUM"'"}}'
curl -s -w '\n%{http_code}\n' -X POST $APP/api/wompi/webhook \
  -H 'Content-Type: application/json' -H "x-event-checksum: $CHECKSUM" -d "$EVENT"
# esperado: 200
```

## 11. Deal pagado visible

```bash
psqlq "SELECT status, paid_at IS NOT NULL FROM payment_links
       WHERE gateway_link_id='$GW_LINK_ID';"
# esperado: paid|t
psqlq "SELECT status FROM deals WHERE id='$DEAL_ID';"
# esperado: won   ← reconcile.ts marca el deal ganado y NO toca stage_id
psqlq "SELECT type FROM notifications WHERE account_id='<acc_id>'
       AND type='payment_link_paid' ORDER BY created_at DESC LIMIT 1;"
# esperado: payment_link_paid
```

UI: `/pipelines` muestra el deal en **Ganado**; `/inbox` muestra la
confirmación enviada al pagador; `/dashboard` KPI "Negocios ganados" +1.

## 12. Avisos preventivos D-3/D-1 (cron) + idempotencia por bucket

El dedupe es por **bucket rodante de 20h** sobre `created_at` (no día UTC):
dos corridas que cruzan medianoche NO duplican, y un aviso de ayer no bloquea
el legítimo de hoy.

```bash
export CRON="$APP/api/billing/cron"
run_cron() { curl -s -H "x-cron-secret: $AUTOMATION_CRON_SECRET" "$CRON" | jq -c; }

# D-3: trial termina en 3 días exactos (ventana ceil ∈ (2d,3d])
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '3 days'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron   # esperado: {"gatewayConfigured":…,"trialsExpired":0,"trialReminders":1,…}
run_cron   # esperado: trialReminders:0 (bucket de 20h)
psqlq "SELECT count(*) FROM notifications WHERE account_id='<acc_id>'
       AND type='billing_trial_reminder'
       AND created_at >= now() - interval '20 hours';"
# esperado: 1

# D-1:
psqlq "UPDATE subscriptions SET trial_ends_at = now() + interval '1 day'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron   # trialReminders:0 si el aviso D-3 fue hace <20h (mismo bucket);
           # con el D-3 de ayer/anteayer → 1
```

## 13. Fin de trial → past_due → banner de pago pendiente

```bash
psqlq "UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour'
       WHERE account_id='<acc_id>' AND status='trialing';"
run_cron   # esperado: {"trialsExpired":1,…}
psqlq "SELECT status FROM subscriptions WHERE account_id='<acc_id>';"
# esperado: past_due
psqlq "SELECT type FROM notifications WHERE account_id='<acc_id>'
       ORDER BY created_at DESC LIMIT 1;"
# esperado: billing_trial_ended
```

UI: `/dashboard` muestra el banner rojo **"Tienes un pago pendiente"** con CTA
a `/settings/billing` (ya NO el banner de trial); los módulos del plan quedan
gated (`account_has_module` respeta el vencimiento en la DB, 061).

---

## Criterio de cierre

Los 13 pasos en verde en una sola corrida = criterio de aceptación #1
verificado end-to-end. Cualquier paso en rojo: capturar comando, salida y
fila/tabla afectada, y abrir issue referenciando este documento (T6.1).

## Restauración del sandbox (para re-correr)

```bash
psqlq "UPDATE subscriptions SET status='trialing',
       trial_ends_at = created_at + interval '20 days'
       WHERE account_id='<acc_id>';"
psqlq "DELETE FROM notifications WHERE account_id='<acc_id>'
       AND type IN ('billing_trial_reminder','billing_trial_ended');"
# Opcional, para re-sembrar el wizard:
psqlq "UPDATE accounts SET onboarding_state='{}' WHERE id='<acc_id>';"
```
