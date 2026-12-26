# AUDIT-8: governance-g1 @ eba0bfb (independent fresh-eyes round 8)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch `audit-8` (worktree `/workspace/cod-work/audit8/wt`), based on `eba0bfb` (after clean Round 7).

**Verdict: NOT CLEAN (2 Medium findings).** Two concrete smart-contract vulnerabilities were found and demonstrated with passing Foundry PoC tests under `contracts/test/audit8/Audit8.t.sol`. Both bypass earlier Round-1 red-team fixes (`RT1-05` and `RT3-01`).

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| **A8-01** | **Medium** | `ReviewerBook.huntCount` `uint8` overflow permanently blocks all further `hunt()` calls on a proposal (re-enables RT1-05 hunt-squatting DoS) | Open review window on any proposal; `hunt()` has no stake/age requirement | `255 * minDeposit` (2,550 USDC at default 10 USDC `minDeposit`) across 128 fresh wallets + gas | Permanently silences the G-10 bounty-hunter mechanism on a malicious Class R or Class G upgrade proposal: every subsequent legitimate `hunt()` reverts with `Panic(0x11)` arithmetic overflow | Change `mapping(bytes32 => uint8) public huntCount;` to `uint256` (or `uint32`) in `contracts/src/gov/ReviewerBook.sol:99` | `contracts/test/audit8/Audit8.t.sol::test_A8_01_huntCount_uint8_overflow_blocks_all_legitimate_hunts` |
| **A8-02** | **Medium** | `VerdictAppeals.assignVerifier` missed the RT3-01 expired-seed attempt-counting fix (unbounded free appeal draw grinding) | Disputed job under appeal in `VerdictAppeals` against an offline/slow counterparty during `verifyWindow` | Gas only (`assignVerifier` calls every 257 blocks) | Attacker peeks at `registry.drawVerifier(...)` (view), lets non-colluder seeds expire (>256 blocks, ~8.5 min on Base), and re-seeds for free without incrementing `r.attempts` (~168 free retries per 24h `verifyWindow` vs `maxVerifierAttempts = 3`), drawing a colluding V2/V3 to overturn an honest verdict and slash the honest verifier's full cover (`2 * amount + 2 * bond`) | In `VerdictAppeals.assignVerifier` (`contracts/src/VerdictAppeals.sol:155-159`), when `seed == bytes32(0)`, increment `r.attempts += 1` and lapse if `r.attempts >= escrow.maxVerifierAttempts() || !escrow.windowOpen(uint256(r.appealedAt) + vw)` (matching `EscrowDisputes.assignVerifier`) | `contracts/test/audit8/Audit8.t.sol::test_A8_02_appeal_draw_grinding_unbounded_expired_seeds` |

## Finding Details

### A8-01 — `ReviewerBook.huntCount` `uint8` overflow DoS (Medium)
- **Where:** `contracts/src/gov/ReviewerBook.sol:99,181`
- **Root cause:** `RT1-05` intentionally removed the global hunt slot cap (`MAX_HUNTS = 2` per hunter, *"no global slot cap to squat"*, `docs/governance-design.md` §15 / `REDTEAM-1-FIXES.md`). However, `mapping(bytes32 => uint8) public huntCount;` remained typed as `uint8` and is incremented on every `hunt()` call via Solidity 0.8 checked arithmetic (`huntCount[id]++`).
- **Attack path:** Because `hunt()` has no `eligible()` / aged-verifier check, an attacker pushing a malicious Class R (500 USDC bond) or Class G (1,000 USDC bond) proposal uses 128 fresh wallets to commit and reveal 255 junk hunts (costing `255 * 10 USDC = 2,550 USDC` at the default `deploy.js` `minDeposit`). Once `huntCount[id] == 255`, any honest bounty hunter calling `hunt()` with a real replayable exploit proof reverts with `Panic(0x11)`, permanently disabling G-10 bounty hunting for the proposal.
- **Minimal fix:** Change `huntCount` from `uint8` to `uint256` (or `uint32`).

### A8-02 — `VerdictAppeals.assignVerifier` missed RT3-01 expired-seed attempt cap (Medium)
- **Where:** `contracts/src/VerdictAppeals.sol:155-159`
- **Root cause:** `RT3-01` fixed verifier-draw grinding in `EscrowDisputes.assignVerifier` by incrementing `c.attempts += 1` whenever `blockhash(c.seedBlock) == bytes32(0)` (expired seed > 256 blocks) and splitting once `c.attempts >= maxVerifierAttempts`. `REDTEAM-1-FIXES.md` explicitly noted that off-chain keepers for other parties' draws were not implemented and that on-chain attempt counting covers the grinding. `VerdictAppeals.assignVerifier` was missed:
  ```solidity
  if (seed == bytes32(0)) {
      if (escrow.windowOpen(uint256(r.appealedAt) + vw)) return _seed(id, r);
      return _lapse(id, r);
  }
  ```
- **Attack path:** When a verdict is appealed, the appellant (or V1/V2) previews `registry.drawVerifier(...)` at `seedBlock + 1`. Whenever a non-colluder would be drawn, they wait 257 blocks (~8.5 min on Base) and call `assignVerifier(id)`, re-seeding with `r.attempts` still `0`. Across a 24h `verifyWindow`, this permits ~168 free retries instead of `maxVerifierAttempts` (3), letting a small colluding fraction of the verifier pool be drawn as V2 (or V3) and slash an honest verifier's full cover.
- **Minimal fix:** Increment `r.attempts += 1` on `seed == bytes32(0)`, and call `_lapse(id, r)` if `r.attempts >= escrow.maxVerifierAttempts() || !escrow.windowOpen(uint256(r.appealedAt) + vw)`.

## Informational Notes (Non-material)
- **I8-1 (`GovClient.commitReview` crash window):** `node/src/gov/client.js:264-273` saves the commit salt to `gov-commits.json` *after* `this.book.commit(id, h)` confirms; a crash between tx broadcast and file write loses the salt and incurs the `minDeposit / 4` no-reveal penalty. Writing the pending salt before sending the tx avoids this.
- **I8-2 (`ApprovalServer` soft-deny expiry check):** `worker/lib/approval-server.cjs:193` guards post-body expiry with `if (r.status === "pending" && this.now() > r.expiresAt)`, omitting `r.status === "denied"` (soft-denied reopenable requests). Still requires the owner passphrase, so non-exploitable; changing to `if ((r.status === "pending" || reopenable) && this.now() > r.expiresAt)` closes the consistency edge.
- **I8-3 (`ParamRegistry.pause` cooldown after `extendPause`):** `ParamRegistry.extendPause()` updates `pausedAt` without updating `lastPause`, so if governance extends a pause past `PAUSE_MAX + PAUSE_COOLDOWN` (10 days), the sentinel can pause again immediately after unpause. Requires governance votes to extend, so informational only.

## Coverage (round 8)

Full independent sweep on `eba0bfb`:
- **Governance contracts (`contracts/src/gov/`):** `Governor.sol`, `Timelock.sol`, `ParamRegistry.sol`, `ReleaseRegistry.sol`, `ReviewerBook.sol`, `StakeSnapshot.sol`, `IGovCore.sol` — audited guardian veto/sunset, proposal lifecycle, `setTime` / `ParamRegistry.set` direction & tier re-checks, probation/activate/sync/unwire/purge, `minStakeOver` bucket coalescing, `ReviewerBook` commit/reveal/hunt/revokePass/challenge/extension/bounty/slashing/overflow checks (**A8-01** found).
- **Core market contracts (`contracts/src/`):** `JobEscrow.sol`, `JobEscrowV2.sol`, `EscrowBase.sol`, `EscrowDisputes.sol`, `VerdictAppeals.sol`, `ProviderRegistry.sol`, `PeerKeyVerifier.sol`, `QualityRatings.sol`, `Reputation.sol` — audited dispute/appeal lifecycles, verifier draw grinding (**A8-02** found), stake lock/slash accounting, pull-on-failure credits, EIP-712 replay protection, Ed25519 torsion point checks.
- **Node governance & reviewer pipeline (`node/src/gov/`):** `sandbox.js`, `hunter.js`, `reviewer.js`, `proofs.js`, `client.js`, `policy.js`, `adopter.js`, `decode.js`, `tools.js` — audited bwrap isolation, staging, `sanitizedConfig`, `inlineConfigProblem`, `stripSolidity`/`proofShape`/`--match-contract`/`--match-test`, `proofSchedule` independent ownership, scaled spare-time budget, two-RPC cross-checking & clamped log scans, release adopter anti-rollback & manifest binding. No material flaws found.
- **Worker & Node perimeter:** `worker/lib/approval-server.cjs`, `worker/lib/egress-proxy.cjs`, `node/src/agent-gate.js` — audited local approval CSRF/Origin/Host/expiry/inFlight locking, IPv4/IPv6 SSRF & DNS-rebinding pinning, byte/connection/log limits, secret scanning, taint gating, image neutralization. No material flaws found.

## Verification Suites on `audit-8`
- **Forge (`forge test --summary`):** 50 suites (49 existing + `Audit8Test`), **746 passed, 0 failed, 0 skipped** (including both Audit-8 PoC tests).
- **Node audit suites (`node --test test/audit*/*.test.js`):** **47 tests: 46 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`).
