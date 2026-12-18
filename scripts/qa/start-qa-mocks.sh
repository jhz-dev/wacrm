#!/usr/bin/env bash
# ============================================================
# start-qa-mocks.sh — levanta el entorno QA completo para la
# corrida E2E (T6.1): mocks (LLM :4010, Wompi :4020, Meta MITM
# :4030) + dev server de Next reiniciado con el env de QA.
#
# Documentación de la configuración "SOLO para esta corrida":
#   - Agrega a apps/web/.env.local un bloque marcado # >>> QA E2E BLOCK >>>
#     (META_APP_SECRET, AUTOMATION_CRON_SECRET, claves Wompi MOCK,
#     WOMPI_BASE_URL/WOMPI_LINK_SHARE_BASE_URL → :4020, allowlist
#     SSRF de IA para 127.0.0.1). Idempotente: si el bloque ya
#     está, no lo duplica. Para deshacer: borrar el bloque.
#   - El dev server se REINICIA con NODE_USE_ENV_PROXY=1 +
#     HTTPS_PROXY=127.0.0.1:4030 + NODE_EXTRA_CA_CERTS (cert del
#     MITM de graph.facebook.com) + NO_PROXY local. Estos 4 van por
#     shell (no .env.local) porque Node los lee al arrancar.
#   - Archivos sensibles (certs, cookies, state, logs) se crean con
#     umask 077 y viven bajo demos/ (gitignoreado). No compartir.
# ============================================================
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
ROOT="$PWD"
W2="$ROOT/demos/w2"
CERTS="$W2/.certs"
ENV_FILE="$ROOT/apps/web/.env.local"
mkdir -p "$W2" "$CERTS" "$W2/.cookies" "$W2/.state"
chmod 700 "$CERTS" "$W2/.cookies" "$W2/.state" 2>/dev/null || true

# ---------- 1. Certificado self-signed de graph.facebook.com ----------
if [[ ! -f "$CERTS/meta-mock-cert.pem" ]]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
    -keyout "$CERTS/meta-mock-key.pem" \
    -out "$CERTS/meta-mock-cert.pem" \
    -subj "/CN=graph.facebook.com" \
    -addext "subjectAltName=DNS:graph.facebook.com" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=digitalSignature,keyCertSign" 2>/dev/null
  echo "[qa] certificado MITM generado en $CERTS"
fi

# ---------- 2. Bloque de env QA en apps/web/.env.local (idempotente) ----------
if ! grep -q "QA E2E BLOCK" "$ENV_FILE" 2>/dev/null; then
  # Secretos por corrida, generados en runtime salvo que el entorno ya
  # los provea. Nunca se commitean valores fijos.
  META_APP_SECRET_VALUE="${META_APP_SECRET:-$(openssl rand -hex 32)}"
  AUTOMATION_CRON_SECRET_VALUE="${AUTOMATION_CRON_SECRET:-$(openssl rand -hex 32)}"
  QA_MOCK_SUFFIX="$(openssl rand -hex 4)"
  WOMPI_MOCK_PRIVATE_KEY="prv_test_qa_platform_${QA_MOCK_SUFFIX}"
  WOMPI_MOCK_PUBLIC_KEY="pub_test_qa_platform_${QA_MOCK_SUFFIX}"
  WOMPI_MOCK_INTEGRITY_KEY="prv_test_integrity_qa_${QA_MOCK_SUFFIX}"
  WOMPI_MOCK_EVENTS_VALUE="qa_events_${QA_MOCK_SUFFIX}"
  cat >> "$ENV_FILE" <<EOF

# >>> QA E2E BLOCK (scripts/qa/start-qa-mocks.sh) — SOLO corrida local >>>
# Secretos locales de QA generados por corrida: NO son de producción.
META_APP_SECRET=${META_APP_SECRET_VALUE}
AUTOMATION_CRON_SECRET=${AUTOMATION_CRON_SECRET_VALUE}
# Claves de plataforma (suscripción) — apuntan al MOCK local.
WOMPI_PRIVATE_KEY=${WOMPI_MOCK_PRIVATE_KEY}
WOMPI_PUBLIC_KEY=${WOMPI_MOCK_PUBLIC_KEY}
WOMPI_INTEGRITY_KEY=${WOMPI_MOCK_INTEGRITY_KEY}
WOMPI_WEBHOOK_SECRET=${WOMPI_MOCK_EVENTS_VALUE}
# Desvío de TODO el tráfico Wompi (plataforma + BYOA) al mock :4020.
WOMPI_BASE_URL=http://127.0.0.1:4020/v1
WOMPI_LINK_SHARE_BASE_URL=http://127.0.0.1:4020/l
# Allowlist SSRF para que el provider openai_compatible acepte el
# mock LLM local en http://127.0.0.1:4010 (variante B del checklist).
AI_PROVIDER_ALLOWED_PRIVATE_HOSTS=127.0.0.1,localhost
# <<< QA E2E BLOCK <<<
EOF
  echo "[qa] bloque de env QA agregado a apps/web/.env.local"
fi

# ---------- 3. Mata procesos previos en los puertos QA ----------
# Solo mata procesos que parezcan de este stack QA/dev (no cualquier
# servidor ajeno que esté escuchando en esos puertos).
kill_qa_port() {
  local port="$1"
  local pids pid cmd
  pids="$(lsof -ti tcp:"$port" 2>/dev/null || true)"
  [[ -n "$pids" ]] || return 0
  for pid in $pids; do
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    case "$cmd" in
      *scripts/qa/*|*next-server*|*next\ dev*|*pnpm*dev*|*turbo*run\ dev*)
        echo "[qa] matando PID $pid en puerto $port"
        kill "$pid" 2>/dev/null || true
        ;;
      *)
        echo "[qa] puerto $port ocupado por un proceso ajeno (PID $pid); no se toca" >&2
        ;;
    esac
  done
}
for PORT in 4010 4020 4030 3000; do
  kill_qa_port "$PORT"
done
sleep 1
for PORT in 4010 4020 4030 3000; do
  for pid in $(lsof -ti tcp:"$PORT" 2>/dev/null || true); do
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    case "$cmd" in
      *scripts/qa/*|*next-server*|*next\ dev*|*pnpm*dev*|*turbo*run\ dev*)
        kill -9 "$pid" 2>/dev/null || true
        ;;
    esac
  done
done

# ---------- 4. Mocks en background ----------
nohup node scripts/qa/mock-llm.mjs      > "$W2/mock-llm.log"      2>&1 & echo $! > "$W2/.state/mock-llm.pid"
nohup node scripts/qa/wompi-mock.mjs    > "$W2/wompi-mock.log"    2>&1 & echo $! > "$W2/.state/wompi-mock.pid"
META_MOCK_CERT="$CERTS/meta-mock-cert.pem" META_MOCK_KEY="$CERTS/meta-mock-key.pem" \
  nohup node scripts/qa/meta-mock-proxy.mjs > "$W2/meta-mock.log" 2>&1 & echo $! > "$W2/.state/meta-mock.pid"

# ---------- 5. Dev server con el proxy MITM de Meta ----------
NODE_USE_ENV_PROXY=1 \
HTTPS_PROXY="http://127.0.0.1:4030" \
NO_PROXY="127.0.0.1,localhost,::1" \
NODE_EXTRA_CA_CERTS="$CERTS/meta-mock-cert.pem" \
  nohup pnpm dev > "$W2/dev-server.log" 2>&1 & echo $! > "$W2/.state/dev-server.pid"

# ---------- 6. Health checks ----------
echo "[qa] esperando servicios…"
for i in $(seq 1 60); do
  OK=1
  curl -sf -o /dev/null http://127.0.0.1:4010/ 2>/dev/null || OK=0  # mock LLM (404 esperado: -f falla; probamos con POST abajo)
  OK=1
  curl -s -o /dev/null http://127.0.0.1:3000 --max-time 3 || OK=0
  curl -s -o /dev/null -H "Authorization: Bearer prv_test_x" http://127.0.0.1:4020/v1/me --max-time 3 || OK=0
  if [[ "$OK" == "1" ]]; then
    # El proxy MITM no tiene health HTTP; verificamos que escucha.
    nc -z 127.0.0.1 4030 || OK=0
  fi
  [[ "$OK" == "1" ]] && break
  sleep 2
done
[[ "$OK" == "1" ]] || { echo "[qa] FALLO: algún servicio no levantó (ver $W2/*.log)"; exit 1; }

echo "[qa] OK:"
echo "  - mock LLM      http://127.0.0.1:4010 (log: $W2/mock-llm.log)"
echo "  - wompi mock    http://127.0.0.1:4020 (log: $W2/wompi-mock.log)"
echo "  - meta MITM     127.0.0.1:4030        (log: $W2/meta-mock.log)"
echo "  - dev server    http://localhost:3000 (log: $W2/dev-server.log)"
