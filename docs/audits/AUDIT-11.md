# AUDIT-11: governance-g1 @ d4df99a (Round 11 Independent Audit)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch `audit-11` (worktree `/workspace/cod-work/audit11/wt`), based on `d4df99a`.

**Verdict: CLEAN (1st consecutive clean round after Round 10 fixes).** No material issues (High, Medium, or Low) were found. Every Round 10 fix (`A10-01`, `A10-02`, `A10-02b`) held under adversarial edge-case testing, and the expanded sweep across release adoption, reviewer bytecode/hygiene analysis, governance policy & proof confirmation, MCP/AgentGate classification, local HTTP servers, and P2P delivery/dispute adapters turned up no new exploitable flaws.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| — | — | None — clean round | — | — | — | — | — |

## Coverage Summary (Round 11)

### 1. Round 10 Fixes Adversarially Re-Tested (`d4df99a`)
- **A10-01 (`ReviewerBook._confirm` leading `huntWinner` tracking):**
  - Verified invariant: whenever any registered proof has `huntConfirms[id][p] >= HUNT_CONFIRMS`, `huntWinner[id]` tracks the proof with `max_p huntConfirms[id][p]`.
  - Checked tie-breaking (decoy vs honest tied at `k` confirms): `challenged(id)` and `_huntExtend` depend only on the max count `k`, so ties cannot suppress challenges or extensions; a decoy tie only earns a bounty if the attacker's own proposal is challenged.
  - Checked bond/bounty accounting across multiple overtaking proofs: `huntBounty[id]` is computed once when `w == 0`; `claimHunt` enforces `block.timestamp >= voteEnd` while `reveal`/`revokePass` require `block.timestamp < voteEnd`, making `huntWinner[id]` immutable before any claim and preventing double-claims or fee/bond drift.
  - Checked `extendForHunt` one-shot guard (`p.hunted`) and monotonic trigger behavior.
- **A10-02 / A10-02b (`governance_hunt_search` & `hunter.savePackage` hardening):**
  - Probed `assertLoopbackLlmUrl` against `127.0.0.2`, `localhost.` (trailing dot), credentialed URLs (`http://127.0.0.1@evil.com`), IPv4-mapped IPv6 (`[::ffff:169.254.169.254]`, `[::ffff:127.0.0.1]`), `https:`, `file:`, `0.0.0.0`, and decimal-prefix hostnames: all blocked; `redirect: "error"` enforced on both `listModels` and `chat`.
  - Checked loopback-only SSRF against sibling local servers (`approval-server.cjs` requires 128-bit random `/a/<hex>` token; `wizard.js` requires `x-cod-token`; `anvil` rejects `GET /v1/models`).
  - Checked `resolveContainedFile` against absolute paths, `..` traversal, prefix collisions (`/tmp/dir` vs `/tmp/dir2`), symlink escapes (`fs.realpathSync`), directory targets, and null bytes.
  - Checked `hunter.savePackage` regex validation (`SAFE_PROPOSAL_ID`, `SAFE_PROOF_HASH`) and `realpathSync` containment inside `hunts/`.
  - Verified `govClassify` requires owner approval (`owner: "if_set"`) for `governance_hunt_search` whenever `gate.taint` is set.

### 2. Expanded Fresh-Surface Sweep
- **Release adoption & reviewer pipeline:** `node/src/gov/adopter.js` (dual-RPC `adoptable` + `entry` cross-check, ring delay, `releaseHash(artifact, manifest)`, host/script allowlists, data-only staging, rollback on failed health check), `node/src/gov/reviewer.js` (`stripSource`, `immutableDiff`, `tokenCallSites`, `storageDiff`, `reviewSet`, `reviewRelease`, `reviewSettings`), `node/src/gov/proofs.js`, `node/src/gov/policy.js`.
- **MCP / AgentGate & local HTTP perimeter:** `node/src/agent-gate.js` (`TAINT_GATED`, `SCANNED`, `neutralizeImages`, spend caps), `node/src/mcp.js`, `node/src/easy/mcp-combined.js`, `worker/lib/approval-server.cjs`, `node/src/easy/wizard.js`, `node/src/starter.js`.
- **P2P delivery & dispute adapter:** `node/src/delivery.js` (bounded chunking & offset validation), `node/src/dispute-adapter.js` (`pendingDraw`, `callDraw`, `disputeState`, sequencer grace handling).

## Verification Suites on `d4df99a`
- **Forge (`forge test --summary`):** 52 suites, **753 passed, 0 failed, 0 skipped** (including `Audit10Test` 3/3).
- **Node audit suites (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** **53 tests: 52 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`).
