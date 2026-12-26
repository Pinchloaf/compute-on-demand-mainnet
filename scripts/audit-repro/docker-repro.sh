#!/usr/bin/env bash
# NOT RUN. Live checks for external-audit findings #2 (host reachable from an --internal bridge) and #8 (log growth).
# Needs a Linux Docker host that the owner has approved for the test (the box has no Docker). Creates and removes only
# resources named cod-audit-*. Starts a throw-away TCP listener on 0.0.0.0 as the "host service". No images are built.
set -u
IMG="${1:-node:22-bookworm-slim}"   # any approved image already present locally
NET=cod-audit-net; PORT=47123
cleanup(){ docker rm -f cod-audit-r cod-audit-l >/dev/null 2>&1; docker network rm $NET >/dev/null 2>&1; kill "${LPID:-0}" 2>/dev/null; }
trap cleanup EXIT
python3 -m http.server $PORT --bind 0.0.0.0 >/dev/null 2>&1 & LPID=$!   # stand-in for postgres / LM Studio / admin UI on the host
docker network create --internal $NET >/dev/null                     # EXACTLY what hosting.cjs does today (variant B below = fix)
GW=$(docker network inspect $NET -f '{{(index .IPAM.Config 0).Gateway}}')
echo "bridge gateway (host side): $GW"
docker run -d --name cod-audit-r --network $NET --user 10001:10001 --cap-drop ALL --read-only --tmpfs /tmp "$IMG" sleep 300 >/dev/null
echo "== #2A renter -> gateway:$PORT (EXPECT: connection refused/timeout if isolated; 'HTTP/1.0 200' = host service exposed)"
docker exec cod-audit-r node -e "require('net').connect($PORT,'$GW').on('connect',()=>{console.log('REACHED host service');process.exit(0)}).on('error',e=>{console.log('blocked:',e.code);process.exit(1)}).setTimeout(3000,()=>{console.log('blocked: timeout');process.exit(1)})"
echo "== #2B IPv6 / other host addrs from renter: routes + resolv"
docker exec cod-audit-r sh -c 'cat /proc/net/route | head; cat /proc/net/if_inet6 2>/dev/null; cat /etc/resolv.conf'
echo "== #2C DNS exfil check (internal networks should not forward external names)"
docker exec cod-audit-r node -e "require('dns').lookup('example.com',(e,a)=>console.log(e?('no external DNS: '+e.code):('RESOLVES externally: '+a)))"
docker rm -f cod-audit-r >/dev/null; docker network rm $NET >/dev/null
echo "== #2 fixed variant: --internal + gateway_mode_ipv4=isolated (needs recent Engine) or inhibit_ipv4"
docker network create --internal -o com.docker.network.bridge.gateway_mode_ipv4=isolated $NET >/dev/null 2>&1 || docker network create --internal -o com.docker.network.bridge.inhibit_ipv4=true $NET >/dev/null
docker run -d --name cod-audit-r --network $NET "$IMG" sleep 300 >/dev/null
GW2=$(docker network inspect $NET -f '{{(index .IPAM.Config 0).Gateway}}')
docker exec cod-audit-r node -e "require('net').connect($PORT,'$GW2').on('connect',()=>{console.log('STILL REACHED');process.exit(0)}).on('error',e=>{console.log('blocked:',e.code);process.exit(1)}).setTimeout(3000,()=>{console.log('blocked: timeout');process.exit(1)})"
echo "== #8 log growth: renter writes to PID 1 stdout (json-file driver, no caps), measure the json log"
docker rm -f cod-audit-r >/dev/null
docker run -d --name cod-audit-l --user 10001:10001 --cap-drop ALL --read-only --init "$IMG" sleep 120 >/dev/null
docker exec -u 10001 cod-audit-l sh -c 'timeout 5 sh -c "while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx > /proc/1/fd/1; done"' 2>&1 | head -3
LOG=$(docker inspect cod-audit-l -f '{{.LogPath}}'); echo "log driver: $(docker inspect cod-audit-l -f '{{.HostConfig.LogConfig.Type}}')  path: $LOG"
sudo ls -l "$LOG" 2>/dev/null || echo "(need root to stat $LOG; or: docker system df -v)"
