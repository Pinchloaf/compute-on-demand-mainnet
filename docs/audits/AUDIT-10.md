# AUDIT-10: governance-g1 @ c3bc79c (Round 10 Independent Audit)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch `audit-10` (worktree `/workspace/cod-work/audit10/wt`), based on `c3bc79c`.

**Verdict: NOT CLEAN (2 High-severity findings; clean-round counter resets to 0).**
This independent Round 10 sweep found two concrete, previously unreported High-severity vulnerabilities—one in the on-chain bounty-hunter challenge mechanism (`ReviewerBook.sol`) and one at the MCP/AgentGate boundary (`node/src/gov/tools.js` and `node/src/gov/hunter.js`). Both are backed by passing PoC tests on `c3bc79c`.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| **A10-01** | **High** | `ReviewerBook.huntWinner` first-to-3 lock-in permanently suppresses `challenged(id)`, vote-class bump, 3-day hunt extension, and honest hunter bounty | 1 hunter wallet + 3 colluding aged reviewers (plus 3 passers already needed for `reviewOk`, or 3 honest passers who missed a bug); can also occur accidentally when two honest proofs exist | **0 net USDC** (decoy hunt bond refunded in full since `huntConfirms == 3 >= HUNT_CONFIRMS`; fail-revealers are never slashed and even share the canonical fail review fee) | Permanently disables `challenged(id)` whenever `passN >= 3`, even if dozens of honest reviewers confirm a real exploit proof. Malicious Class S/R proposals skip the stricter vote class (R/G), skip the 3-day `extendForHunt`, keep `reviewOk` true, and deny the honest bounty hunter's reward. | Update `huntWinner[id]` whenever any proof reaches `>= HUNT_CONFIRMS` and strictly exceeds `huntConfirms[id][huntWinner[id]]` (track the leading confirmed proof instead of locking permanently on the first proof to hit 3). | `contracts/test/audit10/Audit10.t.sol` (`test_A10_01_huntWinner_lockin_suppresses_challenge_and_bounty`) |
| **A10-02** | **High** | `governance_hunt_search` MCP tool bypasses `AgentGate` taint/L-04 controls: arbitrary local file read (`template_file`) + remote HTTP exfiltration / SSRF (`llm_url`) + `savePackage` path traversal (`proposal_id`) | Prompt-injected / tainted MCP agent (or any caller invoking `governance_hunt_search`) | **0 USDC**, no owner approval (`govClassify` returns `null` even when `gate.taint` is set) | Reads any local file readable by the node process via `path.resolve(a.current_dir, a.template_file)` (absolute path or `../` traversal) and POSTs its full raw contents to an unvalidated attacker-controlled `a.llm_url` (`/v1/chat/completions`), completely bypassing `AgentGate` L-01 taint, L-04 secret scanning, and D3 owner approval. Additionally, `hunter.savePackage` joins `proposalId` without sanitizing path separators, allowing writes outside `hunts/`. | 1. Restrict `llm_url` to loopback (`127.0.0.1` / `::1` / `localhost`) or drop the tool argument and use config/env only. 2. Enforce `template_file` stays strictly inside `current_dir` (reject absolute paths, `..`, and symlinks via `realpathSync`). 3. Gate `governance_hunt_search` behind owner approval when `gate.taint` is set (or always require approval for filesystem/network arguments) and scan `hint`/`template` with L-04. 4. Sanitize `proposalId` in `savePackage` to `/^0x[0-9a-fA-F]{1,64}$/` (or `path.basename` + safe charset). | `node/test/audit10/a10-hunt-search.test.js` (`A10-02`, `A10-02b`) |

---

## Finding Details

### A10-01 — `ReviewerBook.huntWinner` First-to-3 Lock-In Disables Challenges & Bounties (High)

- **Location:** `contracts/src/gov/ReviewerBook.sol:268-279` (`_confirm`), `285-288` (`_huntExtend`), `326-329` (`challenged`), `205` (`claimHunt`).
- **Root cause:** `_confirm` sets `huntWinner[id] = proof` only when `++huntConfirms[id][proof] == HUNT_CONFIRMS && huntWinner[id] == 0`. Once set, `huntWinner[id]` is never updated even if another proof accumulates far more confirmations. Both `challenged(id)` and `_huntExtend(id, t)` check only `huntConfirms[id][huntWinner[id]]`.
- **Attack scenario:**
  1. During the review window of a malicious Class R (or Class S) proposal, an attacker registers a decoy proof `decoyProof` (10 USDC bond, no stake/age required).
  2. At `reviewEnd`, 3 colluding aged reviewers immediately reveal FAIL with `evidenceHash = decoyProof`. `huntConfirms[id][decoyProof]` hits 3 and permanently locks `huntWinner[id] = decoyProof`.
  3. 3 passers reveal PASS (`passN = 3`), satisfying `reviewOk(id)`.
  4. Even if 5 (or 50) honest aged reviewers subsequently confirm the genuine exploit proof `realProof` (via `reveal` or `revokePass`), `challenged(id)` evaluates `huntConfirms[id][decoyProof] > passN` (`3 > 3`) = **`false`**.
  5. Result: the proposal is not bumped to the stricter vote class (Class R stays at 2/3 & 7 wallets instead of Class G 3/4 & 10 wallets), `extendForHunt` never fires, the decoy hunter's bond is refunded in full (`valid == true`), the decoy confirmers are never slashed (and share the canonical fail review fee), and the honest hunter receives 0 bounty.
- **Note:** This can also trigger **accidentally without collusion** when two honest hunters submit different proofs and the first one to hit 3 confirmations stalls at 3 while the second accumulates more confirmations than `passN`.
- **Minimal fix:**
  In `ReviewerBook._confirm`:
  ```solidity
  uint8 c = ++huntConfirms[id][proof];
  bytes32 w = huntWinner[id];
  if (c >= HUNT_CONFIRMS && (w == 0 || c > huntConfirms[id][w])) {
      huntWinner[id] = proof;
      if (w == 0) {
          uint128 bounty = uint128((uint256(t.fee) * BOUNTY_BPS) / 10_000);
          huntBounty[id] = bounty;
      }
      emit HuntConfirmed(id, proof, huntBounty[id]);
  }
  ```
  (Keeping `huntBounty[id]` computed once and ensuring the proof with the highest confirmation count—strictly `> passN`—is always the active `huntWinner[id]`.)

### A10-02 — `governance_hunt_search` Arbitrary File Read, Remote Exfiltration/SSRF & `savePackage` Path Traversal (High)

- **Location:** `node/src/gov/tools.js:72-80, 97` and `node/src/gov/hunter.js:185-190`.
- **Root cause:**
  1. `govClassify` (`node/src/gov/tools.js:97`) returns `null` for `governance_hunt_search`, exempting it from `AgentGate` L-01 taint gating, L-04 secret scanning, and D3 owner approval.
  2. `governance_hunt_search` accepts `a.template_file` and reads `fs.readFileSync(path.resolve(a.current_dir, a.template_file), "utf8")` with no containment check—an absolute path or `../` traversal reads any file accessible to the node user (such as wallet keystores or worker config files).
  3. `governance_hunt_search` accepts `a.llm_url` with no loopback/origin validation and passes `template` (the raw file contents), `diff`, and `hint` straight into `POST <llm_url>/v1/chat/completions`.
  4. `hunter.savePackage` (`node/src/gov/hunter.js:187`) constructs the output path with `path.join(dir, String(ev.proposalId).slice(0, 12) + "-" + ev.proofHash.slice(2, 10) + ".json")` without stripping `/` or `..`, allowing `proposalId` to escape the `hunts/` directory.
- **Minimal fix:**
  1. Reject non-loopback `llm_url` values (require `http:` and hostname in `{"127.0.0.1", "localhost", "::1"}`, or remove `llm_url` from the MCP schema and read only from `COD_LMS_URL` / config).
  2. Resolve `current_dir`, `proposed_dir`, and `template_file` via `fs.realpathSync` and require `template_file` to remain strictly within `current_dir` (no absolute paths, no `..`, no symlink escape).
  3. In `govClassify`, require owner approval for `governance_hunt_search` when `gate.taint` is set (and run L-04 secret scanning on any outbound prompt fields if non-local URLs are ever permitted).
  4. In `hunter.savePackage`, validate `proposalId` against `/^[0-9a-zA-Z_-]{1,66}$/` (or `/^0x[0-9a-fA-F]{1,64}$/`) and verify `path.resolve(f)` stays inside `path.resolve(dir)`.

---

## Coverage Summary (Round 10)

- **Governance contracts (`contracts/src/gov/`):** `Governor`, `Timelock`, `ParamRegistry`, `ReleaseRegistry`, `ReviewerBook` (**A10-01**), `StakeSnapshot` (verified checkpoint bucket math, probation/activation/unwire/purge, `MAX_SCAN` vs `MAX_TIME`).
- **Core escrow, dispute, appeal, registry, reputation & crypto contracts (`contracts/src/`):** `EscrowBase`, `JobEscrow`, `JobEscrowV2`, `EscrowDisputes`, `VerdictAppeals`, `ProviderRegistry`, `QualityRatings`, `Reputation`, `PeerKeyVerifier`. Checked money/owed/credit invariants, deposit/cover lock-unlock balance across all dispute/appeal/arbiter/lapse paths, EIP-712 domains/nonces/malleability, pool pruning/drawing, and Ed25519 torsion checks.
- **Governance node code (`node/src/gov/`):** `sandbox.js`, `proofs.js`, `hunter.js` (**A10-02b**), `reviewer.js`, `adopter.js`, `client.js`, `policy.js`, `decode.js`, `tools.js` (**A10-02**).
- **Node MCP / AgentGate / market & worker perimeter (`node/src/`, `worker/lib/`):** `agent-gate.js`, `mcp.js`, `egress-proxy.cjs`, `approval-server.cjs`, `hosting.cjs`, `worker/lib/mcp.cjs`, plus repository-wide sweep of `fetch()`, `path.resolve()`, and `spawn/execFile`.

## Verification Suites on `c3bc79c` + Audit 10 Tests

- **Forge (`forge test --summary`):** 52 suites, **751 passed, 0 failed, 0 skipped** (750 baseline + 1 new `Audit10Test`).
- **Node audit suites (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** **51 tests: 50 passed, 0 failed, 1 skipped** (48 baseline + 2 new `a10-hunt-search.test.js`, 1 opt-in `A5_SLOW=1`).
