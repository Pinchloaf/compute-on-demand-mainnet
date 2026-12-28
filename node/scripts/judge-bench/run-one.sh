#!/usr/bin/env bash
# One bench run: start llama-server on 127.0.0.1 only (never a LAN port) with the given model + flags, generate, stop it.
# Usage: run-one.sh <llama-server> <model.gguf> <label> <limit> [extra llama-server args...]   (port: env BENCH_PORT, default 18431)
set -eo pipefail
BIN=$1; MODEL=$2; LABEL=$3; LIMIT=${4:-200}
if [ "$#" -ge 4 ]; then shift 4; else shift 3; fi
HERE=$(cd "$(dirname "$0")" && pwd); PORT=$BENCH_PORT; [ -n "$PORT" ] || PORT=18431
mkdir -p "$HERE/out"
"$BIN" -m "$MODEL" --host 127.0.0.1 --port $PORT -c 2048 -np 1 --seed 42 "$@" > "$HERE/out/$LABEL.server.log" 2>&1 &
SP=$!; trap 'kill $SP 2>/dev/null; wait $SP 2>/dev/null || true' EXIT
ready=0
for i in $(seq 1 300); do
  if curl -sf http://127.0.0.1:$PORT/health >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "run-one.sh: llama-server health check failed after 300 attempts on 127.0.0.1:$PORT" >&2
  exit 1
fi
node "$HERE/gen.mjs" --url http://127.0.0.1:$PORT --label "$LABEL" --out "$HERE/out/$LABEL.jsonl" --limit "$LIMIT"
