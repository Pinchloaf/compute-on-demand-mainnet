# Running OpenClaw on Compute on Demand

Compute on Demand includes a local OpenAI-compatible HTTP proxy (`compute-on-demand proxy`) so **OpenClaw** (and any OpenAI-compatible agent framework) can run **completely** off rented GPUs on the Compute on Demand peer-to-peer network — no API keys or central accounts required.

> **Mainnet gate:** On Base mainnet (chain `8453`, real USDC) the proxy starts only when `COD_ALLOW_MAINNET=8453` is set, the same opt-in the rest of the node uses. The reviewed mainnet release sets it itself. Without it the proxy refuses to start and prints a message saying to set `COD_ALLOW_MAINNET=8453`. Other mainnet chains are always refused. All other protections stay on in every case: loopback-only binding, the bearer token, `Host` / `Origin` checks, spend caps and the automatic refund ledger.

## 1. Start the local proxy

```bash
compute-on-demand proxy --port 4141
```

What it does:
- Listens on **`127.0.0.1:4141`** (loopback only by default) with `Host` and `Origin` header checks (DNS-rebinding and browser CSRF protection).
- Generates an owner-only (`0600`) bearer token at `~/.compute-on-demand/proxy-token`. View it anytime with `compute-on-demand proxy --show-token`.
- Exposes `GET /v1/models` (live `/cod/llm` network catalog with size, quantization, context window, speed, price, and `supportsTools`) and `POST /v1/chat/completions` (full OpenAI `messages`, `tools`, `tool_choice`, `tool_calls`, `response_format`, and SSE `stream: true`).
- Routes tool-calling requests **only** to `llm_chat` v1.1 tool-capable hosts (7B+ by default), never silently downgrading to v1.0 hosts.
- Enforces per-request, rolling hourly, and session USDC spend caps on top of your wallet's owner caps, plus RPM and concurrency limits.
- Uses **Phase 2 fast multi-turn UX**: returns hash-verified results immediately while releasing escrow asynchronously, sticks to the same host across follow-up turns (automatically falling back if the host is busy, offline, or paused by Gaming Mode), and streams live tokens over `/cod/job-stream/1.1.0` (falling back cleanly to synthetic SSE for non-streaming hosts).

## 2. Configure OpenClaw

### Option A: One-line `openclaw onboard`

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice custom-api-key \
  --custom-base-url "http://127.0.0.1:4141/v1" \
  --custom-model-id "cod/auto-tools" \
  --custom-provider-id "compute-on-demand" \
  --custom-api-key "$(cat ~/.compute-on-demand/proxy-token)" \
  --custom-compatibility openai
```

### Option B: `~/.openclaw/openclaw.json`

Print this snippet anytime with `compute-on-demand proxy --openclaw-config`:

```json5
{
  models: {
    mode: "merge",
    providers: {
      "compute-on-demand": {
        baseUrl: "http://127.0.0.1:4141/v1",
        api: "openai-completions",
        apiKey: "${COD_PROXY_TOKEN}",
        timeoutSeconds: 300,
        models: [
          {
            id: "cod/auto-tools",
            name: "Compute on Demand (auto, tool-capable)",
            reasoning: false,
            input: ["text"],
            contextWindow: 32768,
            maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            compat: { requiresStringContent: true }
          }
        ]
      }
    }
  },
  agents: { defaults: { model: { primary: "compute-on-demand/cod/auto-tools" } } }
}
```

## 3. Useful proxy flags

- `--port 4141` — loopback port (default `4141`)
- `--max-req 0.005` — max USDC per request
- `--max-hour 0.25` — rolling 60-minute USDC spend cap
- `--max-session 1.0` — per-proxy-session USDC spend cap
- `--min-params 7` — minimum model size (in billions of parameters) for tool-calling turns
- `--show-token` — print the bearer token from `~/.compute-on-demand/proxy-token`
- `--openclaw-config` — print the `openclaw.json` snippet and `openclaw onboard` command

## 4. Refunds and small jobs

- A job that was funded but then refused by the provider, or that failed after funding, is written to `proxy-jobs.json` next to the spend ledger and refunded automatically once its escrow deadline passes.
- If the only providers that answer a small job have no dispute deposit, the proxy buys it as non-disputable on the first try instead of leaving it unfilled.

## Streaming recovery and progress keepalives
- If a live token stream drops mid-answer and the buyer recovers the full committed result, the local OpenAI-compatible proxy reconciles the already-streamed visible text and tool-call arguments by index and emits only the missing suffix (or returns a `stream_mismatch` error event if the recovered result diverges). Internal reasoning is never emitted into client content.
- Worker progress heartbeats are forwarded as SSE keepalive comments (`: cod progress ...`) so clients stay connected during long prompt reads without leaking status text into the assistant reply.
