#!/usr/bin/env bash
# Start llama.cpp's rpc-server on a LAN or Tailscale worker (Linux/macOS). rpc-server is UNAUTHENTICATED and has had
# RCE CVEs (use llama.cpp >= b8492): it must listen on a private LAN IP (10.x, 172.16-31.x, 192.168.x, 127.x) or a
# Tailscale CGNAT IP (100.64.0.0/10, i.e. 100.64.x - 100.127.x) only, never 0.0.0.0, never forwarded by a router.
#   RPC_BIN=~/cod-cluster/llama/llama-b13004/ggml-rpc-server RPC_HOST=192.168.137.248 ./start-rpc-worker.sh [--supervise]
#   RPC_BIN=~/cod-cluster/llama/llama-b13004/ggml-rpc-server RPC_HOST=100.118.105.53 ./start-rpc-worker.sh [--supervise]
# --supervise restarts it if it dies (it dies when the front disconnects uncleanly on some builds).
set -euo pipefail
: "${RPC_BIN:?set RPC_BIN to the rpc-server binary}"
RPC_HOST="${RPC_HOST:?set RPC_HOST to the private LAN or Tailscale IP of this worker}"
RPC_PORT="${RPC_PORT:-50052}"
THREADS="${THREADS:-$(nproc 2>/dev/null || echo 4)}"
CACHE="${LLAMA_CACHE:-$HOME/cod-cluster/rpc-cache}"
case "$RPC_HOST" in 0.0.0.0|::|"") echo "refusing to bind rpc-server to all interfaces" >&2; exit 2;; esac
# Strict IPv4 octet check + private LAN (10/8, 172.16/12, 192.168/16, 127/8) or Tailscale CGNAT (100.64.0.0/10)
if [[ "$RPC_HOST" =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]]; then
  a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}" c="${BASH_REMATCH[3]}" d="${BASH_REMATCH[4]}"
  if (( a > 255 || b > 255 || c > 255 || d > 255 )); then echo "RPC_HOST $RPC_HOST is not a valid IPv4 address" >&2; exit 2; fi
  if ! (( a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31) || (a == 100 && b >= 64 && b <= 127) )); then
    echo "RPC_HOST $RPC_HOST must be a private LAN IP (10.x, 172.16-31.x, 192.168.x) or Tailscale IP (100.64.x-100.127.x)" >&2; exit 2
  fi
else
  echo "RPC_HOST $RPC_HOST must be a private LAN or Tailscale IPv4 address (hostnames and public IPs are refused)" >&2; exit 2
fi
# Port and thread count go straight into rpc-server's argv: digits only, port 1024-65535 (no flags, no leading zeros)
if ! [[ "$RPC_PORT" =~ ^[1-9][0-9]{3,4}$ ]] || (( 10#$RPC_PORT < 1024 || 10#$RPC_PORT > 65535 )); then
  echo "RPC_PORT must be a port number between 1024 and 65535" >&2; exit 2
fi
if ! [[ "$THREADS" =~ ^[1-9][0-9]{0,3}$ ]]; then
  echo "THREADS must be a whole number between 1 and 9999" >&2; exit 2
fi
mkdir -p "$CACHE" "$(dirname "$0")/logs" 2>/dev/null || true
BIN_DIR="$(cd "$(dirname "$RPC_BIN")" && pwd)"
run() { LD_LIBRARY_PATH="$BIN_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" LLAMA_CACHE="$CACHE" "$RPC_BIN" -H "$RPC_HOST" -p "$RPC_PORT" -t "$THREADS" -c; }
if [ "${1:-}" = "--supervise" ]; then
  while true; do run || echo "$(date -Is) rpc-server exited ($?), restarting in 3s" >&2; sleep 3; done
else
  run
fi
