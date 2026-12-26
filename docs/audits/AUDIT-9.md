# AUDIT-9: governance-g1 @ 4adcadf (redteam-fixes-8)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch `audit-9` (worktree `/workspace/cod-work/audit9/wt`), based on `4adcadf`.

**Verdict: CLEAN (1st consecutive clean round after round-8 fixes).** No material issues (High, Medium, or Low) were found. Every round-8 fix (`A8-01`, `A8-02`, `I8-1`, `I8-2`, `I8-3`) held under variant and edge-case inspection, and the expanded deep sweep across contracts, narrow casts, P2P/delivery/encryption, Docker hosting isolation, local HTTP servers, and governance policy turned up no new exploitable flaws.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| — | — | None — clean round | — | — | — | — | — |

## Coverage (round 9)

Round-8 fixes verified:
- **A8-01 (`ReviewerBook.huntCount` `uint256` & full narrow-counter / cast sweep):**
  - Verified `ReviewerBook.huntCount` widened to `uint256` and `node/abi/ReviewerBook.json` regenerated.
  - Audited all 80 narrow-type casts (`uint8`/`uint16`/`uint32`/`uint64`/`uint96`/`uint128`) and every incremented narrow counter across `contracts/src/` and `contracts/src/gov/`: no remaining permissionless overflow, underflow, or unsafe truncation.
- **A8-02 (`VerdictAppeals.assignVerifier` expired-seed attempt counting):**
  - Verified full parity with `EscrowDisputes.assignVerifier`: `seed == bytes32(0)` increments `r.attempts += 1` and calls `_lapse(id, r)` when `r.attempts >= escrow.maxVerifierAttempts() || !escrow.windowOpen(uint256(r.appealedAt) + vw)`.
  - Checked boundary at `attempts == maxVerifierAttempts - 1`, empty-draw `w == address(0)`, `verifierTimeout`, Stage 2 -> Stage 3 reset (`r.attempts = 0`), `pendingDraws` balance across `_seed`/`assignVerifier`/`arbitrate`, and `_lapse` cover unlock & bond refund accounting.
- **I8-1 (`GovClient.commitReview` pre-broadcast salt persistence):**
  - Verified `{ ...rec, pending: true }` is atomically persisted before `book.commit`, restored on broadcast failure, and finalized after `tx.wait()`. Checked interaction with `revealReview` and `confirmProofs`.
- **I8-2 (`ApprovalServer` soft-deny post-body expiry):**
  - Verified post-body expiry check covers both `pending` and `reopenable` (soft-denied) requests, clearing `r.exec = null` on expired soft-denied requests; checked concurrent `inFlight` and wrong-passphrase catch paths.
- **I8-3 (`ParamRegistry.extendPause` refreshing `lastPause`):**
  - Verified `extendPause()` updates both `pausedAt` and `lastPause`, preserving the RT1-09 `PAUSE_MAX + PAUSE_COOLDOWN` cooldown after governance-extended pauses.

Expanded repository sweep (previously unexamined surfaces + cross-layer checks):
- **Governance & core contracts:** `Governor`, `Timelock`, `ParamRegistry`, `ReleaseRegistry`, `ReviewerBook`, `StakeSnapshot`, `JobEscrow`, `JobEscrowV2`, `EscrowBase`, `EscrowDisputes`, `VerdictAppeals`, `ProviderRegistry`, `PeerKeyVerifier`, `QualityRatings`, `Reputation`.
- **Node P2P, crypto, delivery, verification & governance policy:** `node/src/p2p.js` (4 MiB message caps, gossip age/rate limits, per-IP inbound connection gater, per-peer/per-IP read/run stream caps, error scrubbing), `node/src/sig.js`, `node/src/seal.js` (X25519 + HKDF-SHA256 + AES-256-GCM with AAD binding), `node/src/delivery.js` (chunked delivery bounds), `node/src/verify.js` (PNG decoder decompression cap & NaN fail-closed behavior), `node/src/acl.js`, `node/src/gov/decode.js`, `node/src/gov/policy.js`.
- **Worker & local HTTP perimeter:** `worker/lib/hosting.cjs` (`specError`, `buildRunArgs`, `buildNetworkArgs`, fail-closed `hostExposure`, `exec` argv isolation inside container), `worker/lib/owner-secret.cjs` (scrypt2 + HMAC-guarded lockout), `worker/lib/privacy.cjs`, `worker/lib/approval-server.cjs`, `worker/lib/egress-proxy.cjs`, `node/src/starter.js` (read-only dashboard, Host/CSP/GET-only guards), `node/src/easy/wizard.js` (127.0.0.1, Host/Origin, timing-safe `x-cod-token`, JSON-only, body cap).

## Verification Suites on `4adcadf`
- **Forge (`forge test --summary`):** 51 suites, **750 passed, 0 failed, 0 skipped** (including `Audit8Test` 5/5 and `Audit8PauseTest` 1/1).
- **Node audit suites (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** **49 tests: 48 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`).
