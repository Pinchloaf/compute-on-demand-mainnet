# AUDIT-5: governance-g1 @ 51a2646 (redteam-fixes-4)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch audit-5 (worktree /workspace/cod-work/audit5/wt). Every PoC PASSES on 51a2646 (= the issue exists).

**Verdict: NOT clean.** The round-4 fixes hold as written. But the new proof schedule (A4-02) can be ground, the
proof timeout lets a proposer switch off hunts, and the A3-07a extension gate can be raced by reveal order.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| A5-02 | Medium (when the proof path is wired; reviewProofs has no caller yet) | A slow-compiling proposed tree defeats every hunt proof | Malicious proposer; its tree builds in more than PROOF_TIMEOUT (5 min) and less than the review timeout (15 min): via_ir + optimizer_runs 999999999 survive sanitizedConfig, plus source padding (900 via_ir functions = 20 s here, so it scales linearly) | Proposal bond only | Reviewers build and pass the tree normally, but every proof's run on the proposed tree times out and is judged "no bug shown". No hunt can ever reach 3 confirmations, so the hunt and challenge path is off exactly for malicious proposals | Build each tree once per reviewer (cached artifacts reused across proof runs; only the proof file compiled per run), or give the proposed-tree proof run the same timeout as the own build. Or make the reviewer FAIL a tree whose clean build exceeds PROOF_TIMEOUT (a BUILD-time bit) | node/test/audit5/a5-02-slow-compile-proposed-tree.test.js (real bwrap sandbox; `A5_SLOW=1`) |
| A5-01 | Low–Medium (library, not wired) | proofSchedule's owned set is ordered by a grindable key | Junk hunts from fresh wallets (equal weight with a fresh-wallet honest hunter; or junk wallets with more aged stake); slow-but-compiling junk (passes on both trees after burning gas, up to PROOF_ENV 2e9 per test × many tests) so it counts toward maxProofs and eats the budget | ~6 hunt bonds (7 reviewers) | canon = keccak(pid, proofHash), and a junk proofHash is any bytes32 the junk hunter registers (the package claim is checked only after the run). The flooder hunts after the honest proof is public, with hashes whose canon sorts first. The genuine proof is last in every owner's owned list, and the random lane is never reached: 0 of 7 reviewers confirm (control: same flood, unground hashes, ≥3 confirm) | Order the owned set by the per-reviewer random key (or by a key salted with a seed fixed after the hunt deadline, e.g., a blockhash at reviewEnd), not by the canon hash. Charge the budget only for proofs whose package hash equals the on-chain hash before running (precompute proofHashOf from the source; reject a mismatch in O(1)) | node/test/audit5/a5-01-proof-schedule-grind.test.js |
| A5-03 | Low | The hunt extension fires on a transient challenge (reveal-order race) | 3 colluding reviewers fail with evidence = a sock junk hunt | One hunt bond, refunded | The colluders reveal first in the reveal phase (passN still 0), so challenged() is true at the 3rd confirmation and the one-shot extendForHunt fires (+3 d, or +5 min on testnet). The honest passes revealed next cancel the challenge, but the extension stays and the sock gets its bond back. That gives any proposal (a remedy included) a free 3-day delay with 3 colluders, which is the A3-07a gate bypassed | Decide the extension once at reviewEnd + reveal close (or lazily at the first vote or queue after the reveal phase) using final counts, or let the extension be undone if the challenge clears before voteEnd−X | contracts/test/audit5/Audit5Hunt.t.sol::test_A5_03 |
| A5-04 | Info / Low | The direction-dependent tier is fixed at propose time | Two parallel cap proposals (K_CAP: tierUp 2, tierDown 0) | None | P2 "lower 1.0→0.9" is proposed while P1 "lower to 0.6" is pending. P1 executes first, so P2 executes as a RAISE 0.6→0.9 on the tier-0 delay (and voter nodes that auto-approve decreases approved it). The step, bounds, raise interval and GT-11 are still enforced at execution, so the safety caps hold and only the timelock tier and voter intent are bypassed | In set(), require that the direction at execution matches the direction at classification (store the "up" flag in the call data or re-run classOf and require tier ≤ p.tier); or make the cap tier symmetric | Audit5Hunt.t.sol::test_A5_04 |

Info (no PoC):
- **I5-1, state check:** a lying low primary (h1 = h2−8) moves reads to h2−10. Hash and age are verified, so reads are at most MAX_LAG+MARGIN (≈10 blocks, about 20 s on Base) stale. A MITM primary knows when the node reads, so it could pair this with executing an already-passed change. Narrow. Fix: before casting, scan the logs from tag..h2 on the cross RPC for ParamSet/TimeSet/Release events and re-read at h2 if any are found.
- **I5-2, slow junk:** PROOF_ENV caps fuzz/invariant effort, but a deterministic test is bounded only by FOUNDRY_GAS_LIMIT 2e9 **per test**, and a proof file can hold hundreds of tests. Compiled-but-slow junk therefore always costs the full per-run timeout (the "compiled" counting cannot tell it apart). This is the ingredient A5-01 uses. Capping the test count per proof file (e.g., ≤ 8 test functions) would bound it.

## Coverage (round 5)

Round-4 fixes attacked:
- **proofSchedule:** ownership (pos·C+c mod R over sorted reviewers; dedupe by hash/wallet), weightOf/confirmsOf (caller-supplied from chain, capped; not exploitable as such), canon grinding (A5-01), "compiled" counting vs slow junk (I5-2), PROOF_ENV vs tree foundry.toml (env wins; sanitizer keeps only runs/depth, which env overrides) and remappings (no effect on effort), inline caps (proof files refuse any; trees capped and unused under --match-path), and the proposed-tree compile time (A5-02).
- **Approval server:** inFlight vs get() expiry; expiry recheck before exec; wait() loop; a soft-deny and approve race (get() nulls exec on an expired soft-denied request without checking inFlight, but the closure already captured exec, so the outcome is correct); wrong passphrase after expiry; the throttle. No issue.
- **revokeN / reviewOk:** revoke-then-challenge needs ≥3 confirmations and confirms > passN. A veto still requires passN < 3 honest passers (the same threshold as A2-06). Mixed honest switches plus collusion: a switch only lowers passN, as intended. Transient challenge: A5-03.
- **40% penalty without abstain:** strictly harder to trigger, so it does not help punish honest proposers.
- **State check min(h1,h2)−2 with a lying low RPC:** I5-1.
- **Probation expired-flag rule:** an Expired flag keeps the registry on probation forever, but reaching it needs a flag that PASSED (an F supermajority) and then went unqueued. The same coalition could execute it and flag the release, so the hold grants nothing beyond what the coalition already has. A flag opened at window end extends probation by at most VOTE_F. No indefinite hold by a minority.

Fixer trade-offs:
- the large-flood degrade (A5-01 shows it is reachable with equal weights, not only big floods);
- slow-compile junk (I5-2, plus the far worse proposer-side version A5-02);
- the library is not wired (reviewProofs has no caller, so automated proof confirmation does not run today).

Fresh sweep:
- ParamRegistry classOf/set direction (A5-04);
- step/bounds/raise-interval re-check at execution (holds);
- uint8 reviewer counters (as known);
- ReviewerBook reveal window and hunt claim paths;
- Governor queue reviewOk timing;
- full suites: forge 739/739 and node audit2–5 30 pass + 1 opt-in slow.
