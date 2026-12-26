#!/bin/bash
D=$1; for p in $(tac $D/pids 2>/dev/null); do kill $p 2>/dev/null; done; sleep 2
[ -f $D/anvil.pid ] && kill $(cat $D/anvil.pid) 2>/dev/null; for p in $(cat $D/pids 2>/dev/null); do kill -9 $p 2>/dev/null; done; echo down
