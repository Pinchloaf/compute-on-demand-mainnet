#!/bin/bash
# up.sh DIR [direct=2] [relay=2] [extra provider flags...]: start chain + starter + providers in the background (pids in DIR/pids)
D=$1; ND=${2:-2}; NR=${3:-2}; shift 3; H=$(dirname "$0")
mkdir -p $D; : > $D/pids
setsid node $H/node.mjs chain $D --block-time ${BLOCK_TIME:-2} > $D/chain.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 100); do [ -f $D/chain.json ] && break; sleep 0.3; done
setsid node $H/node.mjs starter $D > $D/starter.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 100); do [ -f $D/starter.json ] && break; sleep 0.3; done
for i in $(seq 1 $ND); do setsid node $H/node.mjs provider $D d$i "$@" > $D/pd$i.out 2>&1 & echo $! >> $D/pids; done
for i in $(seq 1 $NR); do setsid node $H/node.mjs provider $D r$i --relay "$@" > $D/pr$i.out 2>&1 & echo $! >> $D/pids; done
for i in $(seq 1 200); do [ $(ls $D/provider-*.json 2>/dev/null | wc -l) -ge $((ND+NR)) ] && break; sleep 0.3; done
ls $D/provider-*.json | wc -l
