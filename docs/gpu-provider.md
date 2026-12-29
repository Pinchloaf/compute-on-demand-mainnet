# Providing from a GPU (GTX 1070 8 GB, Z640 test run, 2026-12-06)

Machine: HP Z640 (12-core Xeon, 15 GB RAM), Ubuntu 26.04, kernel 7.0, NVIDIA 580.196.07 (last branch with Pascal; never 590+), GTX 1070 8 GB (sm_61), compute-only (the NVS 310 drives the display).
Toolchain: Ubuntu `nvidia-cuda-toolkit` 12.4.131 (+ `gcc-13`/`g++-13`: nvcc 12.4 rejects gcc 15), cmake 4.2.3, ninja. The distro toolkit pulls no driver package.
Server: llama.cpp **b13004** (a105b19), `cmake -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=61 -DCMAKE_CUDA_HOST_COMPILER=g++-13 -DLLAMA_CURL=OFF` (CC=gcc-13), binaries in `~/cod-gpu/llama.cpp/build-cuda/bin` (needs `LD_LIBRARY_PATH` set to that directory; the worker's launcher passes it on).

## How the worker uses it
Nothing in the worker is CUDA-specific: it talks to an OpenAI-compatible server on `backends.lmstudio.url` and learns the GPU from `nvidia-smi` (`config.nvidiaSmi`). Start the hardened server with
`LLAMA_API_KEY=... LD_LIBRARY_PATH=<build>/bin cod-worker launch-llama --model M.gguf --port 18140 --ctx 8192 --parallel 2 --ngl 99 --bin <build>/bin/llama-server`
(adds `--log-disable --no-slots --no-cache-prompt --cache-ram 0 --no-webui`, key via environment only, child env = HOME LANG LD_LIBRARY_PATH LLAMA_API_KEY LOGNAME PATH USER) and point the worker at `http://127.0.0.1:18140` with `COD_LMSTUDIO_API_KEY` set. `-c` is the TOTAL context: each of N slots gets ctx/N.
Test harness: `node/scripts/launch/node.mjs provider DIR NAME --llm-url URL --real-gpu [--smi PATH]`, `scripts/gpu/e2e-up.sh` / `node/scripts/launch/e2e-buyer.mjs` (local anvil 31337 only).

## Benchmarks (llama-bench, tok/s; GPU = -ngl 99, CPU = 12 threads, same files)
| model | size | GPU pp512 | GPU tg128 | CPU pp512 | CPU tg32 |
|---|---|---|---|---|---|
| Qwen2.5 1.5B Q4_K_M | 1.0 GiB | 2534 | 121.5 | 111 | 23.1 |
| Qwen3 4B Q4_K_S | 2.2 GiB | 966 | 57.8 | 38 | 9.9 |
| Qwen2.5 7B Q8_0 | 7.5 GiB | 787 | 24.2 | 16.5 | 3.3 |
| "Qwen3.6 12B" IQ Q4_K_S (qwen35 arch) | 6.5 GiB | 435 | 25.3 | 16.3 | 3.8 |

Partial offload: 7B Q8 tg 4.7 / 6.8 / 12.2 / 24.2 tok/s at -ngl 8 / 16 / 24 / 99; 4B tg 13.7 / 21.3 / 57.8 at 12 / 24 / 99. Context depth (4B): tg 57.5 -> 49.3 (4k) -> 34.9 (16k), pp512 950 -> 496 -> 212.

## VRAM ceiling (hardened server, default fit; MiB used by the process)
1.5B: 1062 @2k, 1330 @8k, 2026 @32k. 4B Q4_K_S: 2732 @2k, 3022 @4k, 3602 @8k, 4762 @16k, 7082 @32k. 7B Q8_0: 7460 @1k ... 7858 @8k (does not fit with a large context). 12B IQ4: 6272 @1k, 6448 @8k, 6648 @16k. A full-context prompt works up to the configured context; one token over gets HTTP 400 `exceed_context_size_error`. 7B Q8 at ctx 32768 exits with code 1 in 3-4 s (with and without `-fit off`), the GPU stays clean. VRAM is back to 3 MiB after every stop.

## Concurrency (4B, prompts ~470 tokens, 64 generated)
parallel slots 1/2/4/8 -> 32.3 / 43.5 / 51 / 53.6 jobs per minute (aggregate 34 / 46 / 54 / 57 tok/s); latency grows linearly with the queue (1 slot: p50 1.9 s at 1 client, 14.8 s at 8, 29.7 s at 16). VRAM +0.3 GB per extra slot at 2k ctx each. 2-4 slots is the sweet spot.

## Sustained load (20 min, 4B, 2 slots, 2 clients, 216/216 requests ok)
Temp 70-76 C (avg 74.5, fan 29-39 %), power avg 140 W (cap 151 W), SM 1683-1847 MHz (avg 1807), util 96 %, VRAM flat 3617 MiB. Clock reason: SW power cap in 46 % of samples, **no thermal or HW slowdown**. Per-stream speed 35.7 tok/s in the first and last third; no Xid.

## Recommended settings for the 1070
* Offer **Qwen3 4B Q4_K_S/Q4_K_M** (58 tok/s) and/or a 1.5B-3B model; 2 slots, ctx 4096 per slot (`--ctx 8192 --parallel 2`), `-ngl 99`: 3.0-3.6 GB, ~44 jobs/min, leaves room for the owner's desktop.
* 7B only as Q4 (the Q8 file fills the card and leaves no KV room; Q4_K_M ~4.7 GB + 4k ctx fits, ~35-40 tok/s expected); 12B-class only as ~Q4 with <= 8k ctx (25 tok/s).
* `maxConcurrentJobs` <= slots. Keep `max_tokens` budgets small: slow models cannot finish 4096 tokens in the 120 s job limit (GPU-3).
* Never advertise a model from a server that silently fell back to the CPU (3-6x slower): see GPU-2.

# GPU security tests (Z640 + network, 2026-12-06)
Research: LeftoverLocals CVE-2023-4969 (AMD/Apple/Qualcomm local-memory leak; NVIDIA observed clean), CUDA `cudaMalloc` is documented as not zeroing, llama.cpp issue 32336 (`timings.cache_n` reveals another client's prompt prefix), arXiv 2609.18526 (prefix-cache TTFT oracle, cross-tenant slot restore with `--slot-save-path`), llama.cpp PR 27624 (stale state on LRU-selected slots), Lamplit Labs (shared prompt cache leaks measured; `cache_prompt:false` alone does not stop slot selection by similarity).

## SEC-1 remanence (scripts/gpu/sec1-remanence.mjs, scripts/gpu/remanence.cu) 13/13
* Canary prompt through the hardened server, then a second process allocates **all** free VRAM (8000 MiB, uncleared `cudaMalloc`) and scans it: 0 canary hits and 0 non-zero bytes after a clean stop and after SIGKILL mid-generation. The scanner is validated by a positive control (canary found in a live buffer). Driver 580 zeroes VRAM on context teardown; even same-process free + re-malloc returned zeros. Shared-memory LeftoverLocals-style listener: 0 hits (NVIDIA unaffected).
* One server, 4 slots: output identical (temp 0) with and without a busy neighbour and on a slot just used by another job (24 pairs). A client that sets `cache_prompt:true` still gets the previous job's KV reused on the same slot (`cache_n` 1037) even with `--no-cache-prompt`: the worker never forwards that field, and it now also sends `cache_prompt:false` (GPU-4).
* Host RAM of the **live** llama-server still holds the prompt text after the job (10-13 hits in 305 MiB). Same-uid / root only, gone on process exit (kernel zeroes pages). A provider is by design the plaintext holder; restart the server to scrub. No canary on disk (/tmp, /var/tmp, /dev/shm, ~/.cache), none in the run dir. `/slots` is off, `/props` needs the key, no key = 401.
* **Fixed GPU-5 (found by this test):** the worker forwarded llama.cpp's `usage` verbatim, so `prompt_tokens_details.cached_tokens` reached the buyer: on a llama-server started WITHOUT `--no-cache-prompt` that is a prefix oracle over the previous buyer's prompt (measured: 33 of 39 tokens reported cached). Buyers now get token counts only.

## SEC-2 VRAM exhaustion / DoS (sec2-dos.mjs, sec2b-hog.mjs) 16/16
Prompt >> ctx: HTTP 400, server fine. max_tokens 10 M: bounded by context. 64 concurrent requests on 2 slots: all queued and answered (51 s). 7 crafted prompts (repeated token, ZWJ emoji, NUL/escape, 15 k-char word, lone surrogates, 5 k braces, special tokens): handled (400 for invalid UTF-8). A co-tenant process took **all** remaining VRAM (7993/8107 MiB) after the server loaded: two ~6 k-token prompts still answered, no crash (llama-server preallocates its buffers; the hog's later allocations are what fail). 7B Q8 at 32 k context fails fast. No NVIDIA Xid / NVRM errors in dmesg. **Fixed GPU-3:** on slow models `max_tokens 4096` outruns the 120 s job limit (12B 25 tok/s = 160 s), so the job was aborted and refunded after the GPU had worked for 2 minutes: free GPU griefing. `max_tokens` is now capped to what the measured decode rate fits into 75 % of the limit (minus 10 s); the result carries `max_tokens_capped`. Before the first measurement there is no cap.

## SEC-3 hardware honesty
`gpus` and `tokensPerSec` in an offer are self-reported. A provider whose `nvidia-smi` is a script printing "NVIDIA H100 80GB HBM3", backed by a CPU-only llama-server (`CUDA_VISIBLE_DEVICES` empty), was listed as an H100 (and under the /cod/gpu tiers), won jobs, and was **paid 6/6 at ~8 s per job** (10.2 tok/s on a 4B model, CPU speed). Nothing in the buyer, the registry or reputation looked at it. **Fixed GPU-2 (detection, not proof):** offers whose GPU claim contradicts their own measured speed (< 60/paramsB tok/s; measured GPU >= 170/paramsB, CPU <= 46/paramsB) are flagged in buyer discovery (`gpuClaim.suspect`) and the provider logs a warning (covers the honest mistake of a CUDA fallback). A provider that fakes both numbers is only caught by the buyer's own timing; buyers that care should pin `want` constraints, compare observed time per token, and rate the provider.

## SEC-4 timing (sec4-timing.mjs)
Prefix-cache oracle with the hardened flags: attacker probe TTFT 2239 ms whether it shares the victim's 1.5 k-token prefix or not, AUC 0.49 (1 slot) / 0.46 (4 slots): no signal (0.5 = none). Co-tenant load: while a victim prefills a ~2.4 k-token prompt the attacker's 1-token probe takes 4.2 s vs 0.5-0.6 s for a short victim prompt, AUC 1.0 (short vs medium): a concurrent buyer can tell **how long** another buyer's prompt is, and when the GPU is busy, not what it says. Risk: low (length/traffic metadata only); mitigation would be separate GPUs/servers per buyer. Not fixed.

## SEC-5 crash and fault recovery (e2e on local anvil)
Provider g1 = worker + hardened CUDA llama-server (4B, 2 slots), throwaway wallets. 12/12 sealed jobs Paid (conc 2, 4.8-6.6 s). SIGKILL of llama-server mid-job: buyer refunded in 5.1 s, net $0, VRAM 3 MiB, no plaintext on disk or in logs; after restarting the server the next jobs were Paid. SIGSTOP (hang): refunded in 10.5 s ("model not loaded": the per-job backend probe times out), net $0; after SIGCONT the next job was Paid. **Fixed GPU-1:** stopping `cod-worker launch-llama` (SIGTERM/SIGINT/SIGHUP) left llama-server running as an orphan holding the VRAM; the launcher now forwards the signal and kills the child when it exits.

## Gaming PC mode (idle VRAM unload & pause while gaming)
Providers on personal gaming PCs can enable Gaming PC mode in the setup app (**Customize / Advanced -> Gaming PC mode**), via CLI (`compute-on-demand gaming on [--idle-min 10] [--no-pause]` / `gaming off` / `gaming status`), or under `gaming` in `config.json`:
- **Idle VRAM unload** (`unloadAfterIdleMin`, default 10 min): when no COD job, hold, or hosting session is active, unloads **only** the models this provider offered (never models the owner loaded for personal use). Unloaded ("parked") models stay advertised in offers and reload automatically before the next job; jobs whose escrow deadline is too short to cover reload time (`reloadBudgetSec`, default 45 s) are refused and refunded immediately.
- **Pause while gaming** (`pauseWhileGaming`, default true): polls every 5 s using `nvidia-smi` (GPU graphics processes + non-COD utilization), Linux AMD sysfs, built-in OS process lists, and Windows fullscreen foreground detection with zero extra installs. Uses hysteresis (2 consecutive hits to pause, 120 s clear cooldown to resume) and stores its state in `gaming-state.json` — completely separate from the owner's manual pause in `control.json`. In-flight jobs always finish cleanly before unloading; if a game starts between a hold and a funded run, the run is refused and refunded immediately.
- **Backends**: Ollama (`/api/generate` with `keep_alive: 0`), LM Studio (per-model REST unload/load or `lms unload <model>` — never `--all`), opt-in managed `llama-server` (`managedLlamaServer: true`), optional ComfyUI (`/free`), or owner-configured `unloadCommand` / `reloadCommand` (receiving `COD_MODEL_ID` in the environment).

## Job time limits, fit-based bidding, progress updates, and LLM pricing
- **Deadline-based execution limit:** Worker job execution is tied to the job's on-chain escrow deadline (default 600 s) minus a safety margin of `max(30 s, 10%)` for result delivery and settlement, up to a configurable hard cap (`jobTimeLimitSec` in `config.json` or `COD_JOB_TIME_LIMIT_SEC`, default 1800 s; direct worker runs without an escrow deadline keep the 120 s default).
- **Fit-based bidding:** Providers measure their own prompt-processing and token-generation speeds per model (falling back to conservative defaults before the first measured run) and decline bids whose estimated runtime cannot finish before the deadline with margin.
- **Progress heartbeats:** During long LLM jobs, the worker sends periodic progress updates (~every 5 s, configurable with `COD_PROGRESS_HEARTBEAT_MS`) indicating the current phase (`prompt` or `generating`), approximate progress percentage, and tokens generated so far. Buyers surface a stalled status if heartbeats stop beyond the stall window (`COD_STALL_TIMEOUT_MS`, default 45 s) without auto-refunding before the on-chain deadline.
- **Input + capped-output LLM pricing:** The `llm_chat` reference price is `$0.0005 + $0.0001 / 1k input tokens + $0.0004 / 1k output tokens`, capped at `$0.02`. When a provider's measured generation rate caps output below the buyer's requested `max_tokens`, its bid/quote is priced on the capped output so buyers do not pay for tokens the host cannot deliver.

## Gas for committing results, and jobs at the same time

* A provider must be able to commit its result on-chain. If the provider wallet has less ETH for gas than the gas floor (default 0.000005 ETH) and no gas relayer is configured or reachable, the provider declines bids with `no_gas` and refuses capacity holds, before any buyer funds are locked. The log says so. Fix: send a small amount of the chain's ETH for gas to the provider wallet (about 0.0001 ETH is plenty), or set `COD_RELAYER` to a gas relayer.
* `maxConcurrentJobs` in the owner consent is how many jobs the provider runs at the same time (1 to 8). Set it to match the parallel slots of the local model server, otherwise extra jobs in a burst are declined as busy. Raising it widens the owner's limits, so it needs the owner's approval (propose the new limits, then the owner approves them with the owner passphrase on this PC or on the local approval page).
* On Base mainnet, a provider declines a job with `below_gas_cost` when its payout after the 2% tip is less than the expected gas cost of committing the result, including the L1 data fee. It skips this check if it would submit through a reachable gas relayer. `COD_ETH_USD` or `ethUsd` in the node configuration overrides the ETH/USD rate; otherwise the provider reads the on-chain ETH/USD feed through its RPC (fallback $1,600). Job prices are unchanged.
