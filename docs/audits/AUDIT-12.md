# AUDIT-12: governance-g1 @ 699aed6 (Round 12 Independent Audit)

Authorized internal security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-12` (worktree `/workspace/cod-work/audit12/wt`), branched from `governance-g1` at `699aed6`.

**Verdict: NOT CLEAN (2 High-severity, 1 Medium-severity findings; clean-round counter resets to 0).**

This independent fresh-eyes sweep audited all four boundaries (Governance Contracts, Core Market & Crypto Contracts, Governance Node & Sandbox, and AgentGate / MCP / Worker / Easy / P2P). Boundaries 1–3 held up cleanly against all checked invariants; Boundary 4 (`node/src/mcp.js` and `node/src/agent-gate.js`) yielded three concrete, previously unreported, deterministically reproducible bypasses of the L-01 prompt-injection taint gate, EchoLeak remote-image neutralization, and L-04 secret-exfiltration scanner.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| **A12-01** | **High** | Complete L-01 session-taint & EchoLeak image-neutralization bypass in `inertPeerData` (`node/src/mcp.js`) and `neutralizeImages` (`node/src/agent-gate.js`) | Any untrusted remote peer returning a response to a `PEER_DATA_TOOLS` call (e.g., `run_job`, `job_result`, `job_fetch`, `host_session_exec`) | **0 USDC** (provider returns a normal job result within `INLINE_MAX = 1 MiB` / `DEFAULT_MAX_RESULT_BYTES = 256 MiB`) | Peer-controlled prompt injection, hidden Unicode/bidi/ANSI sequences, and live remote markdown/HTML images pass through without setting `_untrusted_flags` or `gate.taint` (and without image neutralization for depth > 12). Leaves auto-approve spending ($1/job, $5/hr), A-03 `enable_hosting` autonomy grants, `governance_vote` auto-vote, `governance_hunt_search`, and settings/rating tools unlocked after reading injected peer data, and re-enables EchoLeak exfiltration. | (1) Scan strings ≥ 200 KB in overlapping chunks (e.g. 64 KB with 512 B overlap) instead of skipping `FLAG_RES` at `text.length >= 200000`; (2) fail closed when nesting exceeds `depth > 12` (force-taint `deep_nesting` and neutralize/truncate rather than returning `v` untouched); (3) only skip `inertPeerData` on `data\|b64\|base64\|image\|png\|bytes` keys if the value is strictly valid base64/hex. | `node/test/audit12/a12-agent-gate-bypasses.test.js` (`A12-01a`, `A12-01b`, `A12-01c`) |
| **A12-02** | **High** | L-04 secret-exfiltration scanner bypass in `scanSecrets` and `scanText` (`node/src/agent-gate.js`) | Agent invokes a `SCANNED` tool (`run_job`, `run_batch`, `host_session_exec`, `host_session_start`, `get_quote`) with a secret nested > 12 levels deep or placed after 400,000 bytes of prefix text | **0 USDC** (`get_quote`, `host_session_exec`) or within auto-approve budget (`run_job`) | Secrets (PEM private keys, OpenAI/GitHub/AWS/Slack/Google API keys, hex private keys, BIP-39 seed phrases) bypass L-04 refusal and owner approval and are transmitted to a remote peer. Chains directly with **A12-01** for an end-to-end untainted prompt-injection-to-secret-exfiltration path. | (1) In `scanText`, scan the full string in overlapping chunks (e.g. 256 KB with 1 KB overlap) instead of slicing at 400,000 chars; (2) in `scanSecrets`, fail closed when `depth > 12` by recording a hit (`{ kind: "unscannable_depth", path: p }`) so L-04 refuses / requires owner approval. | `node/test/audit12/a12-agent-gate-bypasses.test.js` (`A12-02`) |
| **A12-03** | **Medium** | `host_session_exec` missing from `TAINT_GATED` in `node/src/agent-gate.js` | An active hosting session exists and the MCP session has been tainted (`gate.taint != null`) by injected peer text | **0 USDC** | Even when L-01 taint IS active, a tainted agent can call `host_session_exec` without owner approval to run arbitrary commands (`argv`, `command`, `stdin`) inside the remote session and exfiltrate data (even though `node/src/mcp.js:38` explicitly lists `host_session_exec` in `wallet_tool_mention`). State-changing control tools (`host_session_stop`, `disable_hosting`, `seller_stop`, `seller_pause`, `seller_resume`, `batch_cancel`) are similarly absent from `TAINT_GATED`. | Add `"host_session_exec"` (and `"host_session_stop"`, `"disable_hosting"`, `"seller_stop"`, `"seller_pause"`, `"seller_resume"`, `"batch_cancel"`) to `TAINT_GATED` in `node/src/agent-gate.js`. | `node/test/audit12/a12-agent-gate-bypasses.test.js` (`A12-03`) |

## Detailed Technical Analysis

### A12-01 — Complete L-01 Session-Taint & EchoLeak Image-Neutralization Bypass (High)
`node/src/mcp.js:44-55` (`inertPeerData`) and `node/src/agent-gate.js:78-91` (`neutralizeImages`) enforce the L-01 prompt-injection boundary and EchoLeak remote-image mitigation for all `PEER_DATA_TOOLS`. Three distinct fail-open cutoffs allow any remote peer to defeat them:

1. **200 KB string cutoff (`node/src/mcp.js:47`):**
   `if (text.length < 200000) for (const [f, re] of FLAG_RES) if (!flags.has(f) && re.test(text)) flags.add(f);`
   Because `delivery.js` allows inline results up to `1 MiB` and `buyer.js` allows chunked results up to `256 MiB`, any peer string ≥ 200,000 chars skips every `FLAG_RES` pattern (`remote_image`, `wallet_tool_mention`, `host_tool_mention`, `instruction_like`). `_untrusted_flags` is omitted and `AgentGate.finish()` never sets `this.taint`.
2. **Nesting depth > 12 fail-open (`node/src/mcp.js:49` & `node/src/agent-gate.js:84`):**
   Both `inertPeerData` and `neutralizeImages` return `v` completely untouched when `depth > 12`. A JSON result nested 13 levels inside `result` (depth 14 from tool output root) bypasses `revealHidden` (ANSI/bidi/zero-width), `FLAG_RES`, `_untrusted_flags`, `gate.taint`, AND `neutralizeImages`—delivering live markdown/HTML image URLs and hidden characters verbatim.
3. **Unvalidated magic key-name skip (`node/src/mcp.js:52`):**
   Any object property matching `/^(?:data|b64|base64|image|png|bytes)$/i` with a string value > 512 chars skips `inertPeerData` entirely without verifying that the string is actually base64/binary. Plain-text prompt injections and bidi overrides placed under `{ result: { data: "..." } }` bypass `revealHidden`, `FLAG_RES`, and session tainting.

### A12-02 — L-04 Secret-Exfiltration Scanner Bypass (High)
`node/src/agent-gate.js:48-75` (`scanText` and `scanSecrets`) implements the L-04 outbound secret scanner for `run_job`, `run_batch`, `host_session_exec`, `host_session_start`, and `get_quote`:
1. **Depth cutoff (`node/src/agent-gate.js:71`):** `if (depth > 12 || out.length > 20) return out;` silently ignores any value nested > 12 levels deep.
2. **Length truncation (`node/src/agent-gate.js:53`):** `const text = s.length > 400000 ? s.slice(0, 400000) : s;` silently drops everything past byte 400,000.

Combined with **A12-01**, an attacker-controlled provider can inject an untainted instruction into the agent to send secrets via `run_job` / `get_quote` / `host_session_exec` at depth 13 or after 400 KB of padding; neither L-01 nor L-04 triggers.

### A12-03 — `host_session_exec` Missing from `TAINT_GATED` (Medium)
`node/src/agent-gate.js:95` omits `host_session_exec` from `TAINT_GATED`, and `spendOf("host_session_exec")` returns `null`. Even when `gate.taint` is set, `AgentGate.classify()` returns `null` (no owner approval), allowing a tainted agent to execute arbitrary commands and send `stdin` to an open remote hosting session.

## Coverage Summary

- **Boundary 1 — Governance Contracts (`contracts/src/gov/`):** Reviewed `Governor.sol`, `Timelock.sol`, `ParamRegistry.sol`, `ReleaseRegistry.sol`, `ReviewerBook.sol`, `StakeSnapshot.sol`, `IGovCore.sol`. Verified `huntWinner` leading-proof tracking (A10-01), `revokePass` / `reviewOk` / `claimFee` / `huntBounty` accounting, `setTime` / `ParamRegistry.set` direction re-checks, `StakeSnapshot` bucketed checkpoints and probation/purge flows, `ReleaseRegistry` CREATE2 endorsement and `handOver` ceilings. **No material findings.**
- **Boundary 2 — Core Market & Crypto Contracts (`contracts/src/`):** Reviewed `EscrowBase.sol`, `JobEscrow.sol`, `JobEscrowV2.sol`, `EscrowDisputes.sol`, `VerdictAppeals.sol`, `ProviderRegistry.sol`, `QualityRatings.sol`, `Reputation.sol`, `PeerKeyVerifier.sol`. Verified `owed` accounting, pull-payment credits, 2-of-3 appeal slashing/lapsing, pool stability and `canPrune`, Ed25519 torsion-point rejection, sequencer grace bounds. *(Informational note only: in `VerdictAppeals.arbitrate`, the `else` branch unlocks `r.verifier` without zeroing it, though `arbitrate` is restricted to the trusted Safe arbiter.)* **No material findings.**
- **Boundary 3 — Governance Node & Sandbox (`node/src/gov/`):** Reviewed `sandbox.js`, `proofs.js`, `hunter.js`, `reviewer.js`, `adopter.js`, `client.js`, `policy.js`, `decode.js`, `tools.js`. Verified `bwrap` isolation, `O_NOFOLLOW` + hardlink staging, ustar artifact streaming, inline `forge-config` stripping, A10-02 loopback LLM URL + `resolveContainedFile` + `savePackage` hardening, dual-RPC batch checks. **No material findings.**
- **Boundary 4 — AgentGate, MCP, Worker, Easy/Wizard & P2P (`node/src/`, `worker/lib/`):** Reviewed `agent-gate.js`, `mcp.js`, `easy/mcp-combined.js`, `easy/wizard.js`, `easy/seller-control.js`, `starter.js`, `delivery.js`, `worker/lib/approval-server.cjs`, `worker/lib/egress-proxy.cjs`, `worker/lib/hosting.cjs`, `worker/lib/mcp.cjs`. **Found A12-01 (High), A12-02 (High), A12-03 (Medium).**

## Verification Suites on `699aed6`
- **Forge (`forge test --summary`):** All 52 suites passed (exit 0).
- **Node audit suites (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** **58 tests: 57 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`), including **5/5** new `test/audit12/a12-agent-gate-bypasses.test.js` PoC tests.
