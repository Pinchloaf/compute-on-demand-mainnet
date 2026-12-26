#!/bin/bash
# e2e-up.sh DIR MODEL [parallel=2] [ctx-per-slot=4096] [extra provider flags...]
# local anvil 31337 + starter + hardened CUDA llama-server (worker launcher) + 1 provider using it (throwaway wallet). Pids in DIR/pids.
export PATH=$HOME/.local/opt/node-v22.21.1-linux-x64/bin:$HOME/.foundry/bin:$PATH
D=$1; MODEL=$2; PAR=${3:-2}; CPS=${4:-4096}; shift 4
COD=${COD:-$HOME/cod-gpu/cod}; H=$COD/node/scripts/launch
mkdir -p $D; : > $D/pids
export COD_LMSTUDIO_API_KEY=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
echo $COD_LMSTUDIO_API_KEY > $D/.llama-key; chmod 600 $D/.llama-key
setsid node $H/node.mjs chain $D --block-time 1 > $D/chain.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 100); do [ -f $D/chain.json ] && break; sleep 0.3; done
setsid node $H/node.mjs starter $D > $D/starter.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 100); do [ -f $D/starter.json ] && break; sleep 0.3; done
# hardened llama-server through the worker's own CLI launcher
GGUF=$(node -e 'const m={"1.5b":"qwen2.5-1.5b-instruct-q4_k_m.gguf","4b":"qwen3-4b-heretic-q4ks.gguf","7b":"qwen2.5-7b-q8_0.gguf","12b":"qwen3.6-12b-iq4ks.gguf"};console.log(process.env.HOME+"/cod-gpu/models/"+(m[process.argv[1]]||process.argv[1]))' $MODEL)
LLAMA_API_KEY=$COD_LMSTUDIO_API_KEY LD_LIBRARY_PATH=$HOME/cod-gpu/llama.cpp/build-cuda/bin setsid node $COD/worker/cli.cjs launch-llama --model $GGUF --port 18140 --ctx $((CPS*PAR)) --parallel $PAR --ngl ${NGL:-99} --bin $HOME/cod-gpu/llama.cpp/build-cuda/bin/llama-server ${LLAMA_CLI_EXTRA} > $D/launch-llama.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 240); do curl -s -o /dev/null http://127.0.0.1:18140/health 2>/dev/null && break; wget -q -O /dev/null --timeout=1 http://127.0.0.1:18140/health 2>/dev/null && break; sleep 0.5; done
setsid node $H/node.mjs provider $D g1 --llm-url http://127.0.0.1:18140 --real-gpu --max ${MAXJOBS:-4} "$@" > $D/pg1.out 2>&1 & echo $! >> $D/pids
for i in $(seq 1 200); do [ -f $D/provider-g1.json ] && break; sleep 0.3; done
ls $D/provider-*.json 2>/dev/null | wc -l
