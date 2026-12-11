#!/usr/bin/env bash
# stop-qa-mocks.sh — baja los mocks QA y el dev server lanzado por
# start-qa-mocks.sh. NO toca .env.local (el bloque QA se borra a mano
# si se quiere; está marcado con "QA E2E BLOCK").
set -uo pipefail
cd "$(dirname "$0")/../.."
W2="$PWD/demos/w2"

for NAME in mock-llm wompi-mock meta-mock dev-server; do
  PIDFILE="$W2/.state/$NAME.pid"
  if [[ -f "$PIDFILE" ]]; then
    PID="$(cat "$PIDFILE")"
    if kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
      echo "[qa] $NAME (PID $PID) detenido"
    fi
    rm -f "$PIDFILE"
  fi
done

# Por si algún hijo sobrevivió (pnpm dev lanza next en otro proceso).
for PORT in 4010 4020 4030 3000; do
  PIDS="$(lsof -ti tcp:"$PORT" || true)"
  [[ -n "$PIDS" ]] && kill $PIDS 2>/dev/null || true
done
echo "[qa] limpieza lista"
