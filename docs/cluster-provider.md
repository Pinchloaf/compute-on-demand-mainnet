# Cluster provider: one model split across machines on a LAN

Status: **testnet first** (local anvil / Base Sepolia). Do not deploy to Base mainnet until verified on testnet. Tested on one home LAN (RTX 5070 + RTX 3060 PC and a CPU-only Xeon workstation over 1 GbE).
No contract or protocol change: **one provider fronts the cluster and is paid as one provider** by the unchanged escrow.
Open multi-party sharding (strangers each hosting a slice, paid per slice) is a different problem and needs a contract
change after the audit; it is not part of this.

## When it makes sense (measured)

Qwen3.8-27B Q4_K_M (15.65 GiB), llama.cpp b13004, llama-bench pp512 / tg128, PC = RTX 5070 12 GB + RTX 3060 12 GB, worker = Xeon E5-2620 v3, 1 GbE:

| Setup | Worker share | pp512 t/s | tg128 t/s |
|---|---|---|---|
| PC only (fits in 24 GB VRAM) | 0 % | 857 | 24.3 |
| PC + worker, `-ts 1/16/16` | ~3 % | 139 | 15.4 |
| PC + worker, `-ts 1/8/8` | ~6 % | 81 | 12.1 |
| PC + worker, `-ts 1/4/4` | ~11 % | 45 | 7.4 |
| PC + worker, `-ts 4/4/1` (RPC first by mistake) | ~44 % | 10.5 | 2.7 |
| 5070 only + worker, `-ts 1/2` (model does not fit the PC) | ~33 % | 15.3 | 3.7 |

* Worker threads: 12 threads on the 6-core Xeon changed nothing (pp 151 / tg 14.7 at `1/16/16`, 48 / 6.9 at `1/4/4`); keep `-t` = physical cores.
* Parallel slots help: `-np 2` (with `-c` = 2 x the per-slot context you want, llama.cpp divides `-c` by `-np`) served two concurrent 150-token requests in 12.7 s each, ~24 tok/s aggregate at `1/16/16`.
* Cold vs warm worker cache (`-c`): first load 41 s, reload 17 s for a 1.7 GB worker share.
* Splitting is for models that do **not fit** on the local GPUs. If the model fits, never involve the network: it is ~3x slower to decode and ~6x slower to read the prompt even with a 3 % share.
* Every attached shard adds a fixed per-token network cost (~26 ms here) on top of its own compute, so give the worker the smallest share that makes the model fit, and put as much as possible on the fastest GPUs.
* A CPU worker makes prompt processing the bottleneck: a 1.4k-token prompt took ~31 s to the first token at `-ts 1/4/4`. Set `timeLimitSec` and prices accordingly; do not offer long-context work from a CPU-shard cluster.

## Setup

1. Same llama.cpp build (>= b8492, which fixes CVE-2026-34159) on every machine. The official release zips already contain the RPC backend (`ggml-rpc-server`, `ggml-rpc`).
2. Worker (**private LAN or Tailscale CGNAT `100.64.0.0/10` only**, never forwarded by a router, never `0.0.0.0`, no public IPs or hostnames — `rpc-server` is unauthenticated):
   - Linux/macOS: `RPC_BIN=~/llama/ggml-rpc-server RPC_HOST=<worker LAN or 100.x Tailscale IP> scripts/cluster/start-rpc-worker.sh --supervise`
   - Windows (PowerShell): `.\scripts\cluster\start-rpc-worker.ps1 -RpcBin "C:\llama\ggml-rpc-server.exe" -RpcHost "<worker LAN or 100.x Tailscale IP>" -Supervise`
3. Front (the machine with the GPUs):
   - **Easy setup page:** open Compute on Demand Setup and expand **Link another PC (multi-machine model split)** to enter your worker IP(s), get a suggested tensor split, and write both `cluster.json` and the seller's `backends.lmstudio.cluster` block automatically.
   - **CLI helper:** `node scripts/cluster/setup-cluster.mjs --workers 192.168.1.50:50052 --model /path/to/model.gguf --llama-server /path/to/llama-server --local-gpus 12,12 --out cluster.json --config ~/.cod-worker/config.json`
   - **Manual:** copy `scripts/cluster/cluster.example.json`, edit the paths, `rpc` and `tensorSplit`, then run `node scripts/cluster/supervisor.mjs cluster.json`.
   The supervisor refuses unsafe configs (all-interfaces binds, public worker IPs, hostnames, reserved ports), ties the child process lifetime via `bindChildLifetime`, starts the front only once every worker **answers an RPC hello** (a plain TCP connect is not enough, see below), and restarts it when it dies, hangs, or stalls in load. Worker IPs are never advertised in network offers (offers only carry `{ nodes, label }`).
   **llama.cpp lists RPC devices first**, so `tensorSplit.rpc` weights come before `gpus` (the supervisor does this for you). Getting the order wrong gave the slow worker 44 % of the model.
4. Provider `config.json` (`COD_HOME`):

```json
"backends": { "lmstudio": { "enabled": true, "url": "http://127.0.0.1:8082", "defaultModel": "cluster-model",
  "cluster": { "enabled": true, "workers": ["192.168.137.248:50052"], "label": "front PC + worker PC", "expectedTokensPerSec": 7,
  "jobTimeLimitSec": 120, "expectedPromptTokensPerSec": 40 } } }
```

Optional cluster settings (all clamped): `jobTimeLimitSec` (default 120, max 420; provider-side time limit for cluster `llm_chat` jobs, always capped by the escrow deadline minus 45 s), `expectedPromptTokensPerSec` (reading speed used by admission until one is measured), `admitFraction` (default 0.5), `minPartialFraction` (default 0.25), `stream` (default true).
Supervisor settings (`cluster.json`): `helloTimeoutMs` (default 2500), `loadStallSec` (default 120: no front output for that long while loading = stuck, restart), `startTimeoutSec` (default 900: a load may take this long overall as long as it keeps printing progress), `stallSec`.

## What the code does

* **Honest offers.** The catalog entry reports the real parameter count, quantisation and context from the GGUF file name and `/props` (the front serves it under an alias), a `cluster` marker, and `tokensPerSec` from the measured EWMA (falling back to `expectedTokensPerSec`).
* **Health = every shard alive.** The provider's probe calls the front's `/health` and a cached 1-token canary completion that crosses all shards (skipped while all slots are busy). When it fails the provider stops offering `llm_chat` (`runnable` drops it) and declines bids (`declinedCluster` stat).
* **Fail fast on a lost shard.** A lost rpc-server makes llama-server crash or hang with no error (measured: the stream hung for 130 s). While an `llm_chat` job runs the worker polls `/health` and aborts the job after `watchFailures` (default 2 x 4 s) failed checks; nothing is committed, the escrow stays Funded and the buyer refunds after the deadline.
* **Refuse before the lock.** `preflightLlm` asks the same check, so a buyer reserving against a broken cluster gets a clear refusal before any funds are locked.
* **Retry budget vs time.** A thinking model that spends the whole token budget on reasoning is retried with a bigger budget; that retry is now skipped, with an explanation, when the measured speed says it cannot finish before the job's time limit (previously the 2nd generation ran into the 120 s abort and the job died with nothing).

* **Streaming + partial results.** Cluster `llm_chat` jobs stream (SSE). When the job time limit nears (3 s or 4 % of the limit before it), the stream is cut and what was generated is committed with `truncated: true` and `finish_reason: "time_limit"`; the buyer gets `warning: "truncated_result"` plus a note. A partial answer is committed **only if it holds at least 25 % of `max_tokens` and real answer text** (not just reasoning): that keeps the length ratio of the dispute verifier (0.25 to 4 against a full re-run) satisfied for any honest full answer. Below that nothing is committed and the escrow stays Funded (refund after the deadline). Measured live: a thinking model asked for a 3000-token essay spent the whole 117 s window (about 1500 tokens at ~14 tok/s) on reasoning, so the job was refused, not committed empty. A hard abort (shard lost, hard limit) or a dropped connection still commits nothing.
* **No pro-rata payment (contract limit).** The escrow is pre-paid on `max_tokens` and has only release or refund, so a partial answer is paid in full. A fair per-token payment would need a contract change; none was made. The guard instead is the admission check below plus the 25 % floor.
* **Time-based admission.** The worker remembers the measured prompt and decode tok/s of the front (EWMA, falling back to `expectedTokensPerSec` / `expectedPromptTokensPerSec`). `preflightLlm` (before the lock) estimates `capacity = (0.9 x window - prompt / pp) x tg` and refuses when capacity is below 50 % of `max_tokens`, with a message naming the `max_tokens` that would fit. With no speed information at all it admits.
* **Longer window for clusters.** The provider gives cluster jobs `jobTimeLimitSec` (default 120 s, max 420 s) instead of the plain 120 s, never beyond the escrow deadline minus 45 s.
* **Worker liveness = RPC hello.** A frozen rpc-server still accepts TCP through the kernel backlog, so a connect probe passes and the front then hangs in load for minutes. Before starting the front the supervisor sends the llama.cpp RPC hello (cmd 14, protocol 11.x) to every worker and requires an answer within `helloTimeoutMs`. **The probe never hangs up on a timeout:** measured on b13004, a frozen rpc-server that later resumes and answers a client that already left dies of SIGPIPE, so a timed-out probe stays as one pending connection per worker and is closed politely after the answer. Run workers under `start-rpc-worker.sh --supervise` anyway, so a dead worker comes back.
* **Load watchdog.** While the front loads, its output (llama.cpp prints load progress) is the progress signal. No output for `loadStallSec`, or no ready within `startTimeoutSec`, kills the front, re-checks the workers and starts over. The status file shows `waiting-for-workers` with the reason while a worker is silent.

* **No-thinking mode.** A reasoning model on a slow cluster spends its whole job window thinking (measured: 1500 to 2800 reasoning tokens before the first answer token at ~14 tok/s). Buyers send `args.thinking: false` (or `"off"`) in `llm_chat`; providers can set `cluster.thinking: "off"` (or `lmstudio.thinking: "off"`) to suppress reasoning for every job, and a buyer's `thinking: true` forces it back on. The worker sends `chat_template_kwargs: {enable_thinking: false}`; if the model's template ignores that and reasoning tokens still arrive, the first reasoning token aborts the attempt and the job is re-run with an empty `<think></think>` assistant prefill (non-stream path: same fallback after an empty length-finish). The option is a private arg, not part of the escrow spec or price. Admission accounts for it: the worker measures the reasoning tokens of thinking jobs per front (`thinkingReserveTokens` seeds it) and refuses, before the lock, a thinking job that cannot fit (`capacity < max_tokens` and `capacity - reasoning < 25 % of max_tokens`) with the hint to resend `thinking:false`; with reasoning off no reserve is taken. A time-limit refusal that saw only reasoning also names `thinking:false`.

## Failure behaviour (measured)

| Event | Result |
|---|---|
| rpc-server stopped 5-45 s mid-generation (SIGSTOP) | decode resumes by itself, job completes |
| rpc-server killed mid-job | front crashes; job fails in ~25 s with a readable error; no commit, escrow stays Funded (buyer refunds after the deadline); offers withdrawn within one announce (10 s), bids decline at once; supervisor restarts the front and it is serving ~20 s after the worker is back |
| shard frozen > 20 s mid-job (health stays 200) | job aborted after 20 s without a token; supervisor restarts the front after `stallSec` (90 s default) |
| thinking model, small budget, slow cluster | retry with a bigger budget only if it fits the time left, otherwise one retry with thinking off |
| long prompt + large max_tokens that the measured speed says cannot fit the window | refused at reserve (nothing locked) with the max_tokens that would fit |
| generation reaches the time limit with >= 25 % of max_tokens | partial answer committed, `truncated: true`, buyer warned; paid in full (no pro-rata without a contract change) |
| generation reaches the time limit with < 25 % of max_tokens | nothing committed, escrow Funded, buyer refunds after the deadline |
| worker frozen (SIGSTOP) while the supervisor starts the front | front is NOT started until the worker answers a hello; status `waiting-for-workers` |
| front stuck in load (worker froze mid-load) | load watchdog restarts it after `loadStallSec` without output |
| buyer process killed mid-job (after the lock) | the provider finishes, commits and frees the slot; the escrow stays Committed until the buyer (or the timeout path) releases it |
| provider node restarted mid-job | the in-memory result is lost: the buyer sees a connection error, the escrow stays Funded, `job_refund` after the deadline; the front frees its slot by itself |
| prompt larger than a slot's context window | refused at reserve, before the lock, with the token count and the window |
| two parallel jobs, owner `maxConcurrentJobs` 2 | both run (each uses one front slot, `parallel` >= 2); a third is told busy before it locks. Speed per job drops: the slots share the same shards |

## Privacy: the front starts quiet, and job payloads are sealed
* **Quiet front (default).** `scripts/cluster/supervisor.mjs` builds the front's command line with `worker/lib/privacy.cjs` `llamaServerArgs`: `--log-disable --no-slots --no-cache-prompt --cache-ram 0 --no-webui`, plus the RPC split flags (`--rpc`, `-ts`, `-fit off`, `--alias`, your `extraArgs`). `extraArgs` that bring logging or persistence back (`--log-file`, `--slot-save-path`, `--verbose-prompt`, `--slots`, `--cache-prompt`, `--api-key`, ...) are refused. The front gets a minimal environment (no wallet or owner secrets from the supervisor's environment; add anything it really needs under `"env"`, GPU selection variables pass already). An optional `"apiKey"` reaches it as `LLAMA_API_KEY`, never as an argument (`ps` shows arguments); put the same key in the worker's `backends.lmstudio.apiKey`. The supervisor stores nothing the front prints (`logFile` is ignored while quiet).
* **What quiet costs, and what replaces it.** `--no-slots` removes `/slots`, which the old frozen-shard detection read, and `--log-disable` removes the load-progress output the load watchdog read. A job's stall check now uses the worker's own clock of streamed tokens (`runJob` gives the stream and the cluster watch a shared `progress`), so a shard that freezes mid-answer is still caught after `stallSec` (default 20 s), with or without `/slots`. The load-stall watchdog only judges a front that prints something: a quiet front is bounded by `startTimeoutSec` (the rpc hello probe before the start still catches a frozen worker). `"quiet": false` restores the verbose front and its `/slots` and log file for debugging; never use it for private jobs.
* **Sealed payloads.** The cluster path changes nothing about the encryption: the buyer's prompt arrives sealed, the worker streams the answer (a time-limit partial included, with `truncated:true`), and the finished result is encrypted to the buyer before it is stored or sent.

## Limits and known issues

See `ISSUES.md` next to the prototype for the full list. The important ones: rpc-server serves **one front at a time** (do not run two fronts or TCP-probe a worker while a front is attached); a crashed Windows llama-server can leave a Windows Error Reporting snapshot holding the full model's commit charge until reboot (**optional, NOT applied: needs Darren's approval** - per-app opt-out so a front crash leaves no snapshot: `reg add "HKLM\SOFTWARE\Microsoft\Windows\Windows Error Reporting\ExcludedApplications" /v llama-server.exe /t REG_DWORD /d 1 /f` from an elevated shell, or per user `HKCU\Software\Microsoft\Windows\Windows Error Reporting` `DontShowUI=1` and `Disabled=1`; undo by deleting the value. Both stop the crash dump/snapshot for that app, which also removes the crash report for debugging. Not tested live); the rpc-server advertises the machine's total RAM as free, so the tensor split must be set manually; a cold load of a big model over RPC is slow (the worker's `-c` cache makes the second load fast).
