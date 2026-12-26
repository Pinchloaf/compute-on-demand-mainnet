#!/bin/bash
# Simulated internet for the relay-network test: unprivileged user+network namespaces (no root needed).
#   world ns = internet core, public segment 34.120.0.0/24 on bridge br-pub: R1 .10, R2 .20, R3 .30
#   home routers (WAN veth to world, LAN bridge, MASQUERADE out, inbound NEW dropped = no port forward, no UPnP):
#     HA: WAN 81.2.10.2   LAN 192.168.1.0/24  provider P .10
#     HB: WAN 93.184.20.2 LAN 192.168.1.0/24  buyer B .11   (same private range as HA on purpose)
# Usage: net.sh up|down|exec <ns> <cmd...>   (NETSIM_DIR = state dir, IPT = iptables binary, default iptables)
set -e
NS=${NETSIM_DIR:-/tmp/cod-netsim}/ns
IPT=${IPT:-iptables}
mkdir -p $NS
inw() { nsenter -t $(cat $NS/world.pid) -U -n --preserve-credentials "$@"; }
inn() { local n=$1; shift; nsenter -t $(cat $NS/$n.pid) -U -n --preserve-credentials "$@"; }
spawn_ns() { inw bash -c "setsid unshare -n sleep infinity >/dev/null 2>&1 & echo \$!" > $NS/$1.pid; sleep 0.2; }
if [ "$1" = up ]; then
  setsid unshare -Urn sleep infinity >/dev/null 2>&1 & echo $! > $NS/world.pid; sleep 0.3
  inw sh -c 'ip link set lo up; echo 1 > /proc/sys/net/ipv4/ip_forward; ip link add br-pub type bridge; ip addr add 34.120.0.1/24 dev br-pub; ip link set br-pub up'
  for n in R1=10 R2=20 R3=30; do name=${n%%=*} last=${n##*=}; spawn_ns $name
    inw ip link add w-$name type veth peer name eth0 netns $(cat $NS/$name.pid)
    inw sh -c "ip link set w-$name master br-pub; ip link set w-$name up"
    inn $name sh -c "ip link set lo up; ip addr add 34.120.0.$last/24 dev eth0; ip link set eth0 up; ip route add default via 34.120.0.1"
  done
  mkhome() { local R=$1 WAN=$2 WGW=$3 LANGW=$4 PFX=$5; shift 5
    spawn_ns $R
    inw ip link add w-$R type veth peer name wan netns $(cat $NS/$R.pid)
    inw sh -c "ip addr add $WGW/24 dev w-$R; ip link set w-$R up"
    inn $R sh -c "ip link set lo up; echo 1 > /proc/sys/net/ipv4/ip_forward; ip addr add $WAN/24 dev wan; ip link set wan up; ip route add default via $WGW; ip link add br-lan type bridge; ip addr add $LANGW/24 dev br-lan; ip link set br-lan up"
    inn $R $IPT -t nat -A POSTROUTING -o wan -j MASQUERADE
    inn $R $IPT -A FORWARD -i wan -m conntrack --ctstate NEW -j DROP
    inn $R $IPT -A INPUT -i wan -m conntrack --ctstate NEW -j DROP
    for h in "$@"; do local name=${h%%=*} last=${h##*=}; spawn_ns $name
      inn $R ip link add l-$name type veth peer name eth0 netns $(cat $NS/$name.pid)
      inn $R sh -c "ip link set l-$name master br-lan; ip link set l-$name up"
      inn $name sh -c "ip link set lo up; ip addr add $PFX.$last/24 dev eth0; ip link set eth0 up; ip route add default via $LANGW"
    done
  }
  mkhome HA 81.2.10.2 81.2.10.1 192.168.1.1 192.168.1 P=10
  mkhome HB 93.184.20.2 93.184.20.1 192.168.1.1 192.168.1 B=11
  echo up
fi
if [ "$1" = down ]; then for f in $NS/*.pid; do kill $(cat $f) 2>/dev/null || true; done; rm -f $NS/*.pid; echo down; fi
if [ "$1" = exec ]; then n=$2; shift 2; if [ "$n" = world ]; then inw "$@"; else inn $n "$@"; fi; fi
