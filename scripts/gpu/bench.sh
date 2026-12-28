#!/bin/bash
# GPU vs CPU llama-bench matrix on the Z640. usage: bench.sh OUTDIR
B=$HOME/cod-gpu/llama.cpp; M=$HOME/cod-gpu/models; O=${1:-$HOME/cod-gpu/results}; mkdir -p "$O"
export LD_LIBRARY_PATH=$B/build-cuda/bin
declare -A F=( [qwen2.5-1.5b-q4km]=qwen2.5-1.5b-instruct-q4_k_m.gguf [qwen3-4b-q4ks]=qwen3-4b-heretic-q4ks.gguf [qwen3.6-12b-iq4ks]=qwen3.6-12b-iq4ks.gguf [qwen2.5-7b-q8]=qwen2.5-7b-q8_0.gguf )
fail=0
for k in qwen2.5-1.5b-q4km qwen3-4b-q4ks qwen2.5-7b-q8 qwen3.6-12b-iq4ks; do
  echo "== $k GPU ngl=99" >&2
  if ! "$B/build-cuda/bin/llama-bench" -m "$M/${F[$k]}" -ngl 99 -p 512,2048 -n 128 -r 3 -o json > "$O/gpu-$k.json" 2> "$O/gpu-$k.err"; then fail=1; fi
  echo "== $k CPU" >&2
  if ! CUDA_VISIBLE_DEVICES= "$B/build-cuda/bin/llama-bench" -m "$M/${F[$k]}" -ngl 0 -t 12 -p 512 -n 32 -r 2 -o json > "$O/cpu-$k.json" 2> "$O/cpu-$k.err"; then fail=1; fi
done
exit "$fail"
