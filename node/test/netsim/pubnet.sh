#!/bin/bash
# Public-only simulated internet for the seed-discovery test (no NAT, so no iptables needed): unprivileged user+network
# namespaces; world ns = internet core with bridge br-pub 34.120.0.1/24; hosts R1..R6 at 34.120.0.10..60.
# Usage: pubnet.sh up|down|exec <ns> <cmd...>   (NETSIM_DIR = state dir)
set -e
NS=${NETSIM_DIR:-/tmp/cod-pubnet}/ns
mkdir -p $NS
inw() { nsenter -t $(cat $NS/world.pid) -U -n --preserve-credentials "$@"; }
inn() { local n=$1; shift; nsenter -t $(cat $NS/$n.pid) -U -n --preserve-credentials "$@"; }
spawn_ns() { inw bash -c "setsid unshare -n sleep infinity >/dev/null 2>&1 & echo \$!" > $NS/$1.pid; sleep 0.2; }
if [ "$1" = up ]; then
  setsid unshare -Urn sleep infinity >/dev/null 2>&1 & echo $! > $NS/world.pid; sleep 0.3
  inw sh -c 'ip link set lo up; ip link add br-pub type bridge; ip addr add 34.120.0.1/24 dev br-pub; ip link set br-pub up'
  for n in R1=10 R2=20 R3=30 R4=40 R5=50 R6=60; do name=${n%%=*} last=${n##*=}; spawn_ns $name
    inw ip link add w-$name type veth peer name eth0 netns $(cat $NS/$name.pid)
    inw sh -c "ip link set w-$name master br-pub; ip link set w-$name up"
    inn $name sh -c "ip link set lo up; ip addr add 34.120.0.$last/24 dev eth0; ip link set eth0 up; ip route add default via 34.120.0.1"
  done
  echo up
fi
if [ "$1" = down ]; then for f in $NS/*.pid; do kill $(cat $f) 2>/dev/null || true; done; rm -f $NS/*.pid; echo down; fi
if [ "$1" = exec ]; then n=$2; shift 2; if [ "$n" = world ]; then inw "$@"; else inn $n "$@"; fi; fi
