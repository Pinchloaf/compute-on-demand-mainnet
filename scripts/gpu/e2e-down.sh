#!/bin/bash
# e2e-down.sh DIR : stop only the processes this harness started (pids file) + their llama-server child
D=$1
for p in $(tac $D/pids); do kill $p 2>/dev/null; done
sleep 2
for p in $(cat $D/pids); do kill -9 $p 2>/dev/null; done
pkill -f "llama-server.*--port 18140" 2>/dev/null
echo down
