#!/usr/bin/env bash
# Run as root on the relay VPS after cloud-init finished and /tmp/cod.tgz (the repo without node_modules) is there.
#   sudo bash install.sh [relay-hostname]      (default: relay.<ip-with-dashes>.sslip.io, a free name that points at the IP)
# Opens: 4001/tcp (libp2p TCP, PCs) and 443/tcp (wss via Caddy + Let's Encrypt, needed by networks that only allow HTTPS).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
IP="$(curl -fsS https://api.ipify.org)"
HOSTNAME_="${1:-relay.${IP//./-}.sslip.io}"
mkdir -p /opt/cod && tar -xzf /tmp/cod.tgz -C /opt/cod
(cd /opt/cod/node && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
cat > /etc/cod-relay.env <<ENV
COD_NODE_HOME=/var/lib/cod-relay
COD_CHAIN_FILE=/opt/cod/networks/base-sepolia/chain.json
COD_LISTEN=/ip4/0.0.0.0/tcp/4001,/ip4/127.0.0.1/tcp/4002/ws
COD_ANNOUNCE=/ip4/${IP}/tcp/4001,/dns4/${HOSTNAME_}/tcp/443/wss
COD_RELAY_MINUTES=180
COD_RELAY_DATA_MB=2048
ENV
chmod 640 /etc/cod-relay.env; chgrp codrelay /etc/cod-relay.env
install -m 644 /opt/cod/deploy/relay/cod-relay.service /etc/systemd/system/cod-relay.service
cat > /etc/caddy/Caddyfile <<CADDY
${HOSTNAME_} {
	reverse_proxy 127.0.0.1:4002
}
CADDY
# Oracle Cloud Ubuntu images also ship iptables REJECT rules; open the ports there too (harmless elsewhere).
for p in 80 443 4001; do iptables -C INPUT -p tcp --dport $p -j ACCEPT 2>/dev/null || iptables -I INPUT 5 -p tcp --dport $p -j ACCEPT 2>/dev/null || true; done
systemctl daemon-reload && systemctl enable --now cod-relay && systemctl restart caddy
sleep 8
PID="$(journalctl -u cod-relay --no-pager | grep -o '/p2p/12D3Koo[A-Za-z0-9]*' | tail -1 | cut -d/ -f3)"
echo
echo "Relay peer id: ${PID}"
echo "Add these to networks/<network>/chain.json as \"bootstrap\": [ ... ] (or COD_BOOTSTRAP):"
echo "  /ip4/${IP}/tcp/4001/p2p/${PID}"
echo "  /dns4/${HOSTNAME_}/tcp/443/wss/p2p/${PID}"
