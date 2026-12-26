#!/usr/bin/env bash
# Base Sepolia test flow between real node processes (starter/relay, provider, buyer MCP, fresh agent).
#   scripts/testnet-live.sh setup        create the test wallets under $COD_TESTNET_DIR (default /workspace/cod-testnet)
#   scripts/testnet-live.sh faucet       try the no-login ETH faucet for the deployer (rate-limited, tiny drips)
#   scripts/testnet-live.sh fork         anvil --fork-url https://sepolia.base.org + the full flow (real Circle test USDC)
#   scripts/testnet-live.sh live         the same flow on REAL Base Sepolia (needs deployer test ETH + buyer test USDC)
#   scripts/testnet-live.sh status       balances of the test wallets on real Base Sepolia
# TESTNET ONLY. The node refuses every chain except anvil (31337) and Base Sepolia (84532); no mainnet, no real funds.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export COD_TESTNET_DIR="${COD_TESTNET_DIR:-/workspace/cod-testnet}"
export PATH="$HOME/.foundry/bin:$PATH"
FORK_RPC_UPSTREAM="${FORK_RPC_UPSTREAM:-https://sepolia.base.org}"
LIVE_RPC="${LIVE_RPC:-https://sepolia.base.org}"
cd "$ROOT/node/scripts/testnet"
cmd="${1:-}"
addr() { python3 -c "import json;print(json.load(open('$COD_TESTNET_DIR/addresses.json'))['$1'])"; }
rpc() { curl -s -m 20 -X POST -H 'content-type: application/json' --data "$2" "$1"; }
bal() { rpc "$LIVE_RPC" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$1\",\"latest\"]}" | python3 -c 'import json,sys;print(int(json.load(sys.stdin)["result"],16)/1e18)'; }
usdc() { rpc "$LIVE_RPC" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_call\",\"params\":[{\"to\":\"0x036CbD53842c5426634e7929541eC2318f3dCF7e\",\"data\":\"0x70a08231000000000000000000000000${1#0x}\"},\"latest\"]}" | python3 -c 'import json,sys;print(int(json.load(sys.stdin)["result"],16)/1e6)'; }
case "$cmd" in
  setup) node setup-wallets.mjs ;;
  status)
    for r in deployer provider buyer; do echo "$r $(addr $r): $(bal "$(addr $r)") ETH, $(usdc "$(addr $r)") USDC"; done ;;
  faucet)
    D="$(addr deployer)"
    echo "a2awire public faucet (no sign-in, 0.0005 ETH per address per 24h):"
    curl -s -m 60 -X POST https://a2awire.com/agents/faucet/invoke -H 'Content-Type: application/json' -d "{\"task\":\"request_testnet_eth\",\"input\":{\"address\":\"$D\"}}"; echo ;;
  fork)
    PORT="${FORK_PORT:-8546}"
    anvil --fork-url "$FORK_RPC_UPSTREAM" --port "$PORT" --silent --block-time 1 & APID=$!
    trap 'kill $APID 2>/dev/null || true' EXIT
    for i in $(seq 1 60); do rpc "http://127.0.0.1:$PORT" '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q 0x14a34 && break; sleep 1; done
    MODE=fork RPC="http://127.0.0.1:$PORT" node flow.mjs ;;
  live)
    MODE=live RPC="$LIVE_RPC" node flow.mjs ;;
  *) sed -n 2,9p "$0"; exit 1 ;;
esac
