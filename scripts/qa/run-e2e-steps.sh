#!/usr/bin/env bash
# ============================================================
# run-e2e-steps.sh — corrida EJECUTABLE del checklist
# scripts/qa/e2e-trial-loop.md (T6.1) contra el stack local.
#
# Fases:
#   phase1 → pasos 0-11 (registro → deal pagado visible)
#   phase2 → pasos 12-13 (cron avisos + fin de trial) +
#            criterio 2 (cobro de suscripción contra el mock) +
#            criterio 3 (gating Starter)
#   all    → phase1 + phase2
#
# Precondición: scripts/qa/start-qa-mocks.sh corriendo (mocks :4010/
# :4020/:4030 + dev server :3000 con el env QA).
#
# TODO se loguea (comando + salida) a demos/w2/e2e-trial-loop.log.
# Estado entre fases en demos/w2/.state/e2e.env.
# NO modifica src/ ni supabase/: solo psql sobre datos de la cuenta
# de prueba (igual que el checklist) y archivos bajo demos/w2.
# ============================================================
set -uo pipefail
umask 077
cd "$(dirname "$0")/../.."
ROOT="$PWD"
W2="$ROOT/demos/w2"
STATE="$W2/.state/e2e.env"
LOG="$W2/e2e-trial-loop.log"
mkdir -p "$W2/.state" "$W2/.cookies"
chmod 700 "$W2/.state" "$W2/.cookies" 2>/dev/null || true

PHASE="${1:-all}"
APP="${APP:-http://localhost:3000}"
DB_CONTAINER="${DB_CONTAINER:-supabase_db_wacrm}"
INBUCKET="${INBUCKET:-http://127.0.0.1:54324}"
# Secretos del bloque QA de apps/web/.env.local (start-qa-mocks.sh los
# genera por corrida) o del entorno; fallback al .env.local raíz (Docker).
# Sin valores por defecto en el repo.
QA_ENV_FILE="$ROOT/apps/web/.env.local"
[[ -f "$QA_ENV_FILE" ]] || QA_ENV_FILE="$ROOT/.env.local"
env_local_value() {
  local key="$1"
  [[ -f "$QA_ENV_FILE" ]] || return 0
  sed -n "s/^${key}=//p" "$QA_ENV_FILE" | tail -n 1 | tr -d '\r'
}
META_APP_SECRET="${META_APP_SECRET:-$(env_local_value META_APP_SECRET)}"
AUTOMATION_CRON_SECRET="${AUTOMATION_CRON_SECRET:-$(env_local_value AUTOMATION_CRON_SECRET)}"
if [[ -z "$META_APP_SECRET" || -z "$AUTOMATION_CRON_SECRET" ]]; then
  echo "FALTA META_APP_SECRET o AUTOMATION_CRON_SECRET (exportalos o corré scripts/qa/start-qa-mocks.sh)" >&2
  exit 2
fi
# Contraseñas de las cuentas efímeras QA: obligatorias por entorno.
E2E_PASSWORD="${E2E_PASSWORD:-}"
E2E_STARTER_PASSWORD="${E2E_STARTER_PASSWORD:-$E2E_PASSWORD}"
if [[ -z "$E2E_PASSWORD" || -z "$E2E_STARTER_PASSWORD" ]]; then
  echo "FALTA E2E_PASSWORD (y E2E_STARTER_PASSWORD si querés una distinta para la cuenta Starter)" >&2
  exit 2
fi
export E2E_PASSWORD E2E_STARTER_PASSWORD
QA_MOCK_SUFFIX="$(date +%s)"
BYOA_WEBHOOK_SECRET="${BYOA_WEBHOOK_SECRET:-wompi_events_qa_${QA_MOCK_SUFFIX}}"
BYOA_PRIVATE_KEY="${BYOA_PRIVATE_KEY:-prv_test_qa_byoa_${QA_MOCK_SUFFIX}}"
BYOA_PUBLIC_KEY="${BYOA_PUBLIC_KEY:-pub_test_qa_byoa_${QA_MOCK_SUFFIX}}"
WA_PHONE_NUMBER_ID="${WA_PHONE_NUMBER_ID:-15550001111PID}"
WA_WABA_ID="${WA_WABA_ID:-WABA_QA_E2E}"
WA_TOKEN_PLAIN="${WA_TOKEN_PLAIN:-EAAMockQaTokenE2E${QA_MOCK_SUFFIX}}"
CUSTOMER_PHONE="${CUSTOMER_PHONE:-573001112222}"

exec > >(tee -a "$LOG") 2>&1

FAILURES=0
step() { echo; echo "=========================================================="; echo "=== $1  ($(date '+%F %T'))"; echo "=========================================================="; }
# Redacta secretos que nunca deberían quedar escritos en el log. La
# contraseña se pasa por entorno (--password-env), así que no aparece en
# los comandos; esto es una defensa extra por si algún comando la incluye.
redact_cmd() {
  sed -E \
    -e "s/(--password[[:space:]]+)[^[:space:]]+/\1<redacted>/g" \
    -e "s/(--password=)[^[:space:]]+/\1<redacted>/g" \
    -e "s/(Cookie:[[:space:]]*)[^']+/\1<redacted>/g"
}
run() { echo "\$ $(printf '%s' "$1" | redact_cmd)"; eval "$1"; }
assert_eq() { # assert_eq <esperado> <actual> <etiqueta>
  if [[ "$1" == "$2" ]]; then
    echo "ASSERT ✓ $3: [$2]"
  else
    echo "ASSERT ✗ $3: esperado [$1] obtenido [$2]"
    FAILURES=$((FAILURES+1))
  fi
}
assert_contains() { # assert_contains <aguja> <pajar> <etiqueta>
  if echo "$2" | grep -qF "$1"; then
    echo "ASSERT ✓ $3 (contiene '$1')"
  else
    echo "ASSERT ✗ $3: no contiene '$1'. Salida: $(echo "$2" | head -c 400)"
    FAILURES=$((FAILURES+1))
  fi
}
psqlq() { docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -tAc "$1"; }
# POST autenticado: loguea la cookie enmascarada pero manda la real.
# El eco del comando va a STDERR (el log lo captura igual vía el exec
# de arriba) para no contaminar pipelines `apipost … | jq`.
apipost() { # apipost <path> <json-body>
  echo "\$ curl -s -X POST -H 'Cookie: <sesión-run>' -H 'Content-Type: application/json' -d '$2' $APP$1" >&2
  curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' -d "$2" "$APP$1"
}

[[ -f "$STATE" ]] && source "$STATE"

# ============================================================
phase1() {
step "PASO 0 — Precondiciones"
run "curl -s -o /dev/null -w 'dev-server:%{http_code}\n' $APP --max-time 5"
run "curl -s -o /dev/null -w 'wompi-mock:%{http_code}\n' -H 'Authorization: Bearer prv_test_x' http://127.0.0.1:4020/v1/me --max-time 5"
run "nc -z 127.0.0.1 4010 && echo 'mock-llm:up'"
run "nc -z 127.0.0.1 4030 && echo 'meta-mitm:up'"
run "psqlq \"SELECT 'migrations-072:'||column_name FROM information_schema.columns WHERE table_name='accounts' AND column_name='onboarding_state';\""

RUN_TS="$(date +%s)"
EMAIL="qa-e2e-pro-${RUN_TS}@partrio.test"
COOKIE_FILE="$W2/.cookies/e2e-pro-${RUN_TS}.cookie"
# phone_number_id único por corrida (UNIQUE global en whatsapp_config).
WA_PHONE_NUMBER_ID="PIDQA${RUN_TS}"

step "PASO 1 — Registro con tier Pro → trial 20 días (trigger 062)"
# La contraseña viaja por E2E_PASSWORD (entorno), no por argv/logs.
run "node scripts/qa/signup-and-cookies.mjs --email '$EMAIL' --password-env E2E_PASSWORD --name 'Gimnasio E2E Pro' --plan pro --cookie-out '$COOKIE_FILE'"
ACC_ID="$(psqlq "SELECT account_id FROM profiles WHERE email='$EMAIL';")"
OWNER="$(psqlq "SELECT owner_user_id FROM accounts WHERE id='$ACC_ID';")"
echo "ACC_ID=$ACC_ID OWNER=$OWNER"
SUB="$(psqlq "SELECT s.status||'|'||s.plan_id||'|'||round(extract(epoch from (s.trial_ends_at - now()))/86400) FROM subscriptions s JOIN profiles p ON p.account_id=s.account_id WHERE p.email='$EMAIL';")"
assert_eq "trialing|pro|20" "$SUB" "paso1 subscription trialing|pro|20"

COOKIE="$(cat "$COOKIE_FILE")"
api() { curl -s -H "Cookie: $COOKIE" "$@"; }

step "PASO 0.1 — Pipeline default (lo necesita la calificación del paso 8b)"
run "psqlq \"INSERT INTO pipelines (user_id, account_id, name) VALUES ('$OWNER','$ACC_ID','Ventas');\""
PID="$(psqlq "SELECT id FROM pipelines WHERE account_id='$ACC_ID' ORDER BY created_at LIMIT 1;")"
run "psqlq \"INSERT INTO pipeline_stages (pipeline_id, name, position, color) VALUES ('$PID','Nuevo',0,'#3b82f6'),('$PID','Negociación',1,'#f59e0b'),('$PID','Ganado',2,'#22c55e');\""
echo "PID=$PID"
assert_eq "3" "$(psqlq "SELECT count(*) FROM pipeline_stages WHERE pipeline_id='$PID';")" "paso0.1 3 stages creados (color NOT NULL — el SQL del checklist lo omitía)"

step "PASO 0.2 — IA variante B: mock openai_compatible en :4010"
apipost "/api/ai/config" '{"provider":"openai_compatible","model":"mock","base_url":"http://127.0.0.1:4010/v1","api_key":"sk-mock","is_active":true,"auto_reply_enabled":true}' | jq -c '{success,provider,model}'
AICFG="$(psqlq "SELECT provider||' | '||model||' | '||is_active||' | '||auto_reply_enabled||' | '||coalesce(base_url,'') FROM ai_configs WHERE account_id='$ACC_ID';")"
assert_eq "openai_compatible | mock | true | true | http://127.0.0.1:4010/v1" "$AICFG" "paso0.2 ai_configs (provider|model|active|auto-reply|base_url)"

step "PASO 2 — Aterrizaje en el wizard /onboarding"
ONB="$(api "$APP/api/onboarding" | jq -c '{state,detected,finished}')"
echo "$ONB"
assert_eq '{"state":{},"detected":{"whatsapp":false,"payments":false},"finished":false}' "$ONB" "paso2 onboarding inicial"

step "PASO 3 — Conectar WhatsApp (token cifrado con el encrypt() del repo)"
ENC_TOKEN="$(node scripts/qa/encrypt-token.mjs "$WA_TOKEN_PLAIN")"
echo "token cifrado (GCM): ${ENC_TOKEN:0:24}…"
run "psqlq \"INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, waba_id, access_token, status, connected_at) VALUES (gen_random_uuid(),'$OWNER','$ACC_ID','$WA_PHONE_NUMBER_ID','$WA_WABA_ID','$ENC_TOKEN','connected',now());\""
assert_eq "connected" "$(psqlq "SELECT status FROM whatsapp_config WHERE account_id='$ACC_ID';")" "paso3 whatsapp_config.status"
assert_eq "true" "$(api "$APP/api/onboarding" | jq -r '.detected.whatsapp')" "paso3 detected.whatsapp"

step "PASO 4 — Conectar Wompi BYOA (claves mock) + test de conexión"
apipost "/api/wompi/config" "{\"privateKey\":\"$BYOA_PRIVATE_KEY\",\"publicKey\":\"$BYOA_PUBLIC_KEY\",\"webhookSecret\":\"$BYOA_WEBHOOK_SECRET\"}" | jq -c .config
echo "\$ curl -s -X POST -H 'Cookie: <sesión-run>' $APP/api/wompi/config/test"
TESTRES="$(curl -s -X POST -H "Cookie: $COOKIE" $APP/api/wompi/config/test)"
echo "test de conexión: $TESTRES"
assert_eq "true" "$(echo "$TESTRES" | jq -r '.ok')" "paso4 /api/wompi/config/test ok"
assert_eq "connected" "$(api "$APP/api/wompi/config" | jq -r '.config.status')" "paso4 wompi config status"
assert_eq "true" "$(api "$APP/api/onboarding" | jq -r '.detected.payments')" "paso4 detected.payments"

step "PASO 5 — Vertical Gimnasio → KB sembrada + flow clonado (como el wizard)"
apipost "/api/flows" '{"template_slug":"vertical_gym"}' | jq -c '{id,name,status}'
SEEDRES="$(apipost "/api/onboarding" '{"vertical":"gym","businessName":"Gimnasio E2E"}')"
echo "POST /api/onboarding → $(echo "$SEEDRES" | jq -c '{state:.state.vertical,seeded:.seed.seeded,documents:.seed.documents}')"
assert_eq '{"vertical": "gym", "businessName": "Gimnasio E2E"}' "$(psqlq "SELECT jsonb_build_object('vertical',onboarding_state->>'vertical','businessName',onboarding_state->>'businessName') FROM accounts WHERE id='$ACC_ID';")" "paso5a onboarding_state persistido"
assert_eq "vertical:gym:horarios
vertical:gym:politicas
vertical:gym:precios
vertical:gym:reservas" "$(psqlq "SELECT title FROM ai_knowledge_documents WHERE account_id='$ACC_ID' AND title LIKE 'vertical:gym:%' ORDER BY title;")" "paso5b KB sembrada (4 docs)"
FLOWROW="$(psqlq "SELECT name||'|'||status FROM flows WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")"
assert_eq "Gimnasio: renovación de membresía|draft" "$FLOWROW" "paso5c plantilla clonada (draft)"
# 5d — idempotencia: re-correr NO duplica KB ni flow.
SEED2="$(curl -s -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' -d '{"vertical":"gym","businessName":"Gimnasio E2E"}' $APP/api/onboarding | jq -c '.seed')"
echo "re-run seed → $SEED2"
assert_eq "false" "$(echo "$SEED2" | jq -r '.seeded')" "paso5d seed idempotente (seeded:false)"
assert_eq "4" "$(psqlq "SELECT count(*) FROM ai_knowledge_documents WHERE account_id='$ACC_ID' AND title LIKE 'vertical:gym:%';")" "paso5d KB sigue en 4"
assert_eq "1" "$(psqlq "SELECT count(*) FROM flows WHERE account_id='$ACC_ID' AND name LIKE 'Gimnasio:%';")" "paso5d flow sigue en 1"

step "PASO 6 — Banner de trial (copy singular D-1 y restore)"
run "psqlq \"UPDATE subscriptions SET trial_ends_at = now() + interval '20 hours' WHERE account_id='$ACC_ID' AND status='trialing';\""
HTML="$(curl -s -H "Cookie: $COOKIE" $APP/dashboard)"
assert_contains "Te queda 1 día de trial Pro" "$HTML" "paso6 banner singular D-1 en /dashboard"
assert_contains "Suscríbete ahora" "$HTML" "paso6 CTA Suscríbete ahora"
run "psqlq \"UPDATE subscriptions SET trial_ends_at = created_at + interval '20 days' WHERE account_id='$ACC_ID';\""
HTML2="$(curl -s -H "Cookie: $COOKIE" $APP/dashboard)"
assert_contains "Te quedan 20 días de trial Pro" "$HTML2" "paso6 banner plural restaurado (20 días)"

step "PASO 7 — 3 inbound de WhatsApp (webhook de Meta firmado HMAC-SHA256)"
send_inbound() { # $1 = wamid, $2 = texto
  local BODY='{"object":"whatsapp_business","entry":[{"id":"'"$WA_WABA_ID"'","changes":[{"value":{"messaging_product":"whatsapp","metadata":{"display_phone_number":"15550001111","phone_number_id":"'"$WA_PHONE_NUMBER_ID"'"},"contacts":[{"profile":{"name":"Cliente E2E"},"wa_id":"'"$CUSTOMER_PHONE"'"}],"messages":[{"from":"'"$CUSTOMER_PHONE"'","id":"'"$1"'","timestamp":"'"$(date +%s)"'","text":{"body":"'"$2"'"},"type":"text"}]},"field":"messages"}]}]}'
  local SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$META_APP_SECRET" -hex | awk '{print $NF}')"
  echo "\$ POST /api/whatsapp/webhook wamid=$1 firma=${SIG:0:20}…"
  curl -s -o /dev/null -w '  http:%{http_code}\n' -X POST $APP/api/whatsapp/webhook \
    -H 'Content-Type: application/json' -H "x-hub-signature-256: $SIG" -d "$BODY"
}
send_inbound "wamid.E2E${RUN_TS}0001" "Hola, ¿qué precios tienen?"
# Sleep entre inbound: el guard hasNewerInbound (auto-reply.ts) descarta
# la respuesta de un turno si el cliente ya mandó otro. En la vida real
# los mensajes llegan espaciados; acá también, para que CADA inbound
# tenga su outbound (assert del paso 8).
sleep 12
send_inbound "wamid.E2E${RUN_TS}0002" "Me interesa una mensualidad, ¿cuánto cuesta?"
sleep 12
send_inbound "wamid.E2E${RUN_TS}0003" "Quiero comprar hoy mismo"
sleep 3
MSGS="$(psqlq "SELECT message_id||' | '||sender_type||' | '||content_text FROM messages WHERE message_id LIKE 'wamid.E2E${RUN_TS}%' ORDER BY created_at;")"
echo "$MSGS"
assert_eq "3" "$(echo "$MSGS" | grep -c 'customer')" "paso7 3 filas customer en messages"
CONV_ID="$(psqlq "SELECT conversation_id FROM messages WHERE message_id='wamid.E2E${RUN_TS}0001';")"
CONTACT_ID="$(psqlq "SELECT contact_id FROM conversations WHERE id='$CONV_ID';")"
echo "CONV_ID=$CONV_ID CONTACT_ID=$CONTACT_ID"
# Firma inválida → 401 (fail-closed de webhook-signature.ts)
BAD=$(curl -s -o /dev/null -w '%{http_code}' -X POST $APP/api/whatsapp/webhook -H 'Content-Type: application/json' -H 'x-hub-signature-256: sha256=deadbeef' -d '{"object":"whatsapp_business","entry":[]}')
assert_eq "401" "$BAD" "paso7 firma inválida rechazada (401)"

step "PASO 8 — La IA responde (assert real, mock LLM :4010 + Meta MITM :4030)"
sleep 20
THREAD="$(psqlq "SELECT sender_type||' | '||ai_generated||' | '||left(coalesce(content_text,''),70) FROM messages WHERE conversation_id='$CONV_ID' ORDER BY created_at;")"
echo "$THREAD"
BOTS="$(echo "$THREAD" | grep -c '^bot' || true)"
assert_eq "3" "$BOTS" "paso8 una respuesta bot/IA por cada inbound (3)"
assert_contains "Gracias por escribir" "$THREAD" "paso8 texto del mock LLM persistido"

step "PASO 8b — Calificación → deal creado (gate cada 3 turnos)"
DEALROW="$(psqlq "SELECT title||' | '||status||' | '||value FROM deals WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")"
echo "$DEALROW"
assert_eq "Lead WhatsApp | open | 0.00" "$DEALROW" "paso8b deal de calificación creado"
assert_contains "score 85" "$(psqlq "SELECT notes FROM deals WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")" "paso8b notes con score del LLM (capa IA, no fallback)"
assert_eq "lead_caliente" "$(psqlq "SELECT t.name FROM tags t JOIN contact_tags ct ON ct.tag_id=t.id WHERE ct.contact_id='$CONTACT_ID' AND t.name LIKE 'lead_%';")" "paso8b tag de temperatura aplicada"
DEAL_ID="$(psqlq "SELECT id FROM deals WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")"
echo "DEAL_ID=$DEAL_ID"

step "PASO 9 — Link de pago (ruta de dinero: módulo collections + admin)"
LINKRES="$(curl -s -w '\n%{http_code}' -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d "{\"contactId\":\"$CONTACT_ID\",\"dealId\":\"$DEAL_ID\",\"name\":\"Mensualidad E2E\",\"amountCents\":150000}" \
  $APP/api/wompi/payment-links)"
LINKCODE="$(echo "$LINKRES" | tail -1)"; LINKBODY="$(echo "$LINKRES" | head -1)"
echo "HTTP $LINKCODE → $(echo "$LINKBODY" | jq -c '{id,url,gatewayLinkId,sent}')"
assert_eq "201" "$LINKCODE" "paso9 POST /api/wompi/payment-links → 201"
assert_eq "true" "$(echo "$LINKBODY" | jq -r '.sent')" "paso9 link entregado al chat (sent:true vía Meta MITM)"
LINKROW="$(psqlq "SELECT status||'|'||amount_cents||'|'||(deal_id IS NOT NULL) FROM payment_links WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")"
assert_eq "open|150000|true" "$LINKROW" "paso9 payment_links open|150000|deal"
GW_LINK_ID="$(psqlq "SELECT gateway_link_id FROM payment_links WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")"
echo "GW_LINK_ID=$GW_LINK_ID"
assert_contains "Te compartimos tu link de pago" "$(psqlq "SELECT content_text FROM messages WHERE conversation_id='$CONV_ID' ORDER BY created_at DESC LIMIT 1;")" "paso9 mensaje del link en el chat"

step "PASO 10 — Pago reconciliado (webhook transaction.updated firmado, checksum SHA256 plano)"
TXN_ID="txn-e2e-${RUN_TS}"
TS="$(date +%s)000"
CHECKSUM="$(printf '%s' "${TXN_ID}APPROVED${TS}${BYOA_WEBHOOK_SECRET}" | shasum -a 256 | awk '{print $1}')"
EVENT='{"event":"transaction.updated","environment":"test","timestamp":'"$TS"',"data":{"transaction":{"id":"'"$TXN_ID"'","reference":"PL-E2E","status":"APPROVED","status_message":null,"amount_in_cents":150000,"currency":"COP","payment_link_id":"'"$GW_LINK_ID"'","finalized_at":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'"}},"signature":{"properties":["transaction.id","transaction.status"],"checksum":"'"$CHECKSUM"'"}}'
echo "\$ POST /api/wompi/webhook event=transaction.updated checksum=${CHECKSUM:0:16}… (secret BYOA de la cuenta)"
WCODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST $APP/api/wompi/webhook -H 'Content-Type: application/json' -H "x-event-checksum: $CHECKSUM" -d "$EVENT")"
assert_eq "200" "$WCODE" "paso10 webhook → 200"
# Firma inválida → 401 fail-closed
BADEVENT="${EVENT/APPROVED/DECLINE}"
BADCODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST $APP/api/wompi/webhook -H 'Content-Type: application/json' -H "x-event-checksum: $CHECKSUM" -d "$BADEVENT")"
assert_eq "401" "$BADCODE" "paso10 checksum que no matchea el body → 401"

step "PASO 11 — Deal pagado visible (link paid, deal won, notificación, confirmación al pagador)"
sleep 4
assert_eq "paid|true" "$(psqlq "SELECT status||'|'||(paid_at IS NOT NULL) FROM payment_links WHERE gateway_link_id='$GW_LINK_ID';")" "paso11 payment_link paid + paid_at"
assert_eq "won" "$(psqlq "SELECT status FROM deals WHERE id='$DEAL_ID';")" "paso11 deal → won"
assert_eq "payment_link_paid" "$(psqlq "SELECT type FROM notifications WHERE account_id='$ACC_ID' AND type='payment_link_paid' ORDER BY created_at DESC LIMIT 1;")" "paso11 notificación in-app"
assert_contains "¡Confirmamos tu pago!" "$(psqlq "SELECT content_text FROM messages WHERE conversation_id='$CONV_ID' ORDER BY created_at DESC LIMIT 1;")" "paso11 confirmación enviada al pagador"
assert_eq "1" "$(psqlq "SELECT count(*) FROM wompi_events WHERE processed_at IS NOT NULL AND event_id LIKE 'transaction.updated:${TXN_ID}%';")" "paso11 evento en el ledger wompi_events (procesado)"
assert_eq "processed" "$(psqlq "SELECT CASE WHEN processed_at IS NOT NULL THEN 'processed' ELSE 'pending' END FROM wompi_events WHERE event_id LIKE 'transaction.updated:${TXN_ID}%' LIMIT 1;")" "paso11 ledger processed_at"

# Nunca persistir la contraseña: record-billing-flow.mjs la lee de
# QA_PASSWORD/E2E_PASSWORD. El estado solo guarda ids/email/rutas.
cat > "$STATE" <<EOF
RUN_TS=$RUN_TS
EMAIL=$EMAIL
ACC_ID=$ACC_ID
OWNER=$OWNER
CONV_ID=$CONV_ID
CONTACT_ID=$CONTACT_ID
DEAL_ID=$DEAL_ID
GW_LINK_ID=$GW_LINK_ID
COOKIE_FILE=$COOKIE_FILE
EOF
chmod 600 "$STATE" 2>/dev/null || true
echo; echo "estado guardado en $STATE"
echo "PHASE1 FAILURES=$FAILURES"
}

# ============================================================
phase2() {
[[ -f "$STATE" ]] || { echo "FALTA $STATE — correr phase1 primero"; exit 1; }
source "$STATE"
COOKIE="$(cat "$COOKIE_FILE")"
api() { curl -s -H "Cookie: $COOKIE" "$@"; }
CRON="$APP/api/billing/cron"
run_cron() { echo "\$ GET $CRON (x-cron-secret: <AUTOMATION_CRON_SECRET>)" >&2; curl -s -H "x-cron-secret: $AUTOMATION_CRON_SECRET" "$CRON" | jq -c; }

step "PASO 12 — Avisos preventivos D-3/D-1 (cron) + idempotencia por bucket de 20h"
run "psqlq \"UPDATE subscriptions SET trial_ends_at = now() + interval '3 days' WHERE account_id='$ACC_ID' AND status='trialing';\""
R1="$(run_cron)"; echo "cron report → $R1"
assert_eq "1" "$(echo "$R1" | jq -r '.trialReminders')" "paso12 D-3 primera corrida → trialReminders:1"
R2="$(run_cron)"; echo "cron report → $R2"
assert_eq "0" "$(echo "$R2" | jq -r '.trialReminders')" "paso12 segunda corrida → 0 (bucket 20h)"
assert_eq "1" "$(psqlq "SELECT count(*) FROM notifications WHERE account_id='$ACC_ID' AND type='billing_trial_reminder' AND created_at >= now() - interval '20 hours';")" "paso12 1 notificación billing_trial_reminder en el bucket"
run "psqlq \"UPDATE subscriptions SET trial_ends_at = now() + interval '1 day' WHERE account_id='$ACC_ID' AND status='trialing';\""
R3="$(run_cron)"; echo "cron report → $R3"
assert_eq "0" "$(echo "$R3" | jq -r '.trialReminders')" "paso12 D-1 mismo bucket (<20h del D-3) → 0"

step "PASO 13 — Fin de trial → past_due → banner de pago pendiente"
run "psqlq \"UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour' WHERE account_id='$ACC_ID' AND status='trialing';\""
R4="$(run_cron)"; echo "cron report → $R4"
assert_eq "1" "$(echo "$R4" | jq -r '.trialsExpired')" "paso13 trialsExpired:1"
assert_eq "past_due" "$(psqlq "SELECT status FROM subscriptions WHERE account_id='$ACC_ID';")" "paso13 subscription past_due"
assert_eq "billing_trial_ended" "$(psqlq "SELECT type FROM notifications WHERE account_id='$ACC_ID' ORDER BY created_at DESC LIMIT 1;")" "paso13 notificación billing_trial_ended"
HTML="$(curl -s -H "Cookie: $COOKIE" $APP/dashboard)"
assert_contains "Tienes un pago pendiente" "$HTML" "paso13 banner rojo en /dashboard"
# Módulos gated tras el vencimiento (account_has_module respeta la DB, 061)
assert_eq "f" "$(psqlq "SELECT account_has_module('$ACC_ID','collections');")" "paso13 account_has_module(collections)=false con sub past_due"
GATED="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' -d "{\"contactId\":\"$CONTACT_ID\",\"name\":\"x\",\"amountCents\":100}" $APP/api/wompi/payment-links)"
assert_eq "403" "$GATED" "paso13 payment-links gated → 403 tras fin de trial"

step "CRITERIO 2 — Cobro de suscripción punta a punta (mock local de Wompi, sustituto del sandbox prv_test_)"
echo "LIMITACIÓN: Wompi sandbox real requiere claves prv_test_/pub_test_ de la cuenta de Jonathan."
echo "          Esta corrida usa scripts/qa/wompi-mock.mjs (:4020) + WOMPI_BASE_URL, con las MISMAS"
echo "          rutas/contratos que consume src/lib/wompi/client.ts. Ver demos/w2/README.md."
CHKG="$(api "$APP/api/billing/checkout")"
echo "GET /api/billing/checkout → $(echo "$CHKG" | jq -c '{configured,publicKey,acceptance:(.acceptance|keys)}')"
assert_eq "true" "$(echo "$CHKG" | jq -r '.configured')" "criterio2 checkout configurado (claves de plataforma → mock)"
ATOK="$(echo "$CHKG" | jq -r '.acceptance.acceptanceToken')"
HTOK="$(echo "$CHKG" | jq -r '.acceptance.acceptPersonalAuth')"
CHKP="$(curl -s -w '\n%{http_code}' -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d "{\"planId\":\"pro\",\"cardToken\":\"tok_test_visa_qa_4242\",\"acceptanceToken\":\"$ATOK\",\"acceptPersonalAuth\":\"$HTOK\"}" \
  $APP/api/billing/checkout)"
CHKCODE="$(echo "$CHKP" | tail -1)"; CHKBODY="$(echo "$CHKP" | head -1)"
echo "POST /api/billing/checkout → HTTP $CHKCODE $(echo "$CHKBODY" | jq -c '{status,invoice:.invoice.number}')"
assert_eq "200" "$CHKCODE" "criterio2 POST checkout → 200"
assert_eq "approved" "$(echo "$CHKBODY" | jq -r '.status')" "criterio2 cobro aprobado (gateway mock)"
INVNUM="$(echo "$CHKBODY" | jq -r '.invoice.number')"
assert_eq "paid" "$(psqlq "SELECT status FROM billing_invoices WHERE number='$INVNUM';")" "criterio2 billing_invoices paid"
assert_eq "150000" "$(psqlq "SELECT amount_cop FROM billing_invoices WHERE number='$INVNUM';")" "criterio2 monto del plan Pro (150.000 COP, desde plans — nunca del cliente)"
SUBROW="$(psqlq "SELECT status||'|'||plan_id||'|'||payment_provider||'|'||(gateway_source_token IS NOT NULL) FROM subscriptions WHERE account_id='$ACC_ID';")"
assert_eq "active|pro|wompi|true" "$SUBROW" "criterio2 subscription active con fuente tokenizada"
assert_contains "transactions" "$(tail -50 "$W2/wompi-mock.log")" "criterio2 el mock registró POST /v1/transactions (cobro merchant-initiated)"

step "CRITERIO 3 — Gating bloquea módulos no contratados"
echo "NOTA: la matriz de planes (D1, seed 061 + src/lib/billing/plans.ts) le da a Starter"
echo "      {crm_ai,collections}. El ejemplo del Scope 'Starter sin collections' no aplica a"
echo "      los datos actuales del producto; el gating se verifica con (a) módulo ausente del"
echo "      plan (scheduling) y (b) cuenta Starter con trial vencido → 403 + RequireModule niega."
S_EMAIL="qa-e2e-starter-${RUN_TS}@partrio.test"
S_COOKIE_FILE="$W2/.cookies/e2e-starter-${RUN_TS}.cookie"
# E2E_STARTER_PASSWORD ya llega por entorno (ver validación al inicio).
run "node scripts/qa/signup-and-cookies.mjs --email '$S_EMAIL' --password-env E2E_STARTER_PASSWORD --name 'E2E Starter' --plan starter --cookie-out '$S_COOKIE_FILE'"
S_ACC="$(psqlq "SELECT account_id FROM profiles WHERE email='$S_EMAIL';")"
SSUB="$(psqlq "SELECT s.status||'|'||s.plan_id||'|'||round(extract(epoch from (s.trial_ends_at - now()))/86400) FROM subscriptions s WHERE s.account_id='$S_ACC';")"
assert_eq "trialing|starter|15" "$SSUB" "criterio3 starter trialing|starter|15"
assert_eq "f" "$(psqlq "SELECT account_has_module('$S_ACC','scheduling');")" "criterio3 Starter NO tiene scheduling (módulo no contratado)"
assert_eq "t" "$(psqlq "SELECT account_has_module('$S_ACC','collections');")" "criterio3 Starter SÍ tiene collections (decisión D1 — documentado)"
S_COOKIE="$(cat "$S_COOKIE_FILE")"
# (b) trial vencido → todo gated.
run "psqlq \"UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour' WHERE account_id='$S_ACC';\""
S403="$(curl -s -w '\n%{http_code}' -X POST -H "Cookie: $S_COOKIE" -H 'Content-Type: application/json' -d '{"contactId":"00000000-0000-0000-0000-000000000000","name":"x","amountCents":100}' $APP/api/wompi/payment-links)"
echo "POST /api/wompi/payment-links (Starter vencido) → HTTP $(echo "$S403" | tail -1) body $(echo "$S403" | head -1)"
assert_eq "403" "$(echo "$S403" | tail -1)" "criterio3 requireModule('collections') niega con trial vencido → 403"
SSUBAPI="$(curl -s -H "Cookie: $S_COOKIE" $APP/api/billing/subscription)"
echo "GET /api/billing/subscription (Starter vencido) → $(echo "$SSUBAPI" | jq -c '.subscription | {status,trialEndsAt,plan:.plan.id,modules:.plan.modules}')"
assert_eq "false" "$(echo "$SSUBAPI" | jq -r --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.subscription as $s | (($s.plan.modules|index("collections")) != null and $s.status == "trialing" and ($s.trialEndsAt > $now)) | tostring')" "criterio3 RequireModule (regla espejo resolveModuleGrant) niega: trial vencido"
echo "Evidencia adicional: unit test del espejo cliente —"
run "pnpm vitest run src/components/auth/require-module.test.tsx --reporter=basic 2>&1 | tail -5"

echo; echo "PHASE2 FAILURES=$FAILURES"
}

case "$PHASE" in
  phase1) phase1 ;;
  phase2) phase2 ;;
  all) phase1; phase2 ;;
  *) echo "uso: $0 phase1|phase2|all"; exit 2 ;;
esac

echo
if [[ "$FAILURES" -eq 0 ]]; then
  echo "RESULTADO: TODOS LOS ASSERTS EN VERDE (phase=$PHASE)"
else
  echo "RESULTADO: $FAILURES ASSERT(S) EN ROJO (phase=$PHASE)"
  exit 1
fi
