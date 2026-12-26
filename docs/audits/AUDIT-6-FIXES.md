# Audit round 6 fixes (branch redteam-fixes-6, 2026-12-19)

Base: `audit-6` (`1823f33`, built on `governance-g1` `44bbedf`). Local only; no push, no proxies, every contract under the 24,576-byte limit. Rule summary: `docs/governance-design.md` section 20.

Every PoC from `audit-6` (`contracts/test/audit6/Audit6Gov.t.sol`, `node/test/audit6/a6-02`, `a6-03`) is flipped to assert **BLOCKED**, with new variant tests (including I6-1 and I6-3).

| Finding | Severity | Status | Fix | Where | Tests |
|---|---|---|---|---|---|
| A6-01 | Medium | Fixed | **`Governor.setTime` direction/class re-check at execution.** If the actual change against current `times[i]` at execution is not a permitted Class S raise (`v > cur` on `REVIEW_S`, `VOTE_S`, `TL_T0`, or `TL_T0 + 1`), `setTime` requires `executing == 0 || (_p[executing].cls == GovTypes.G && _p[executing].tier == 3)`. A parallel Class S raise that has become a decrease or no-op reverts inside the timelock and goes to Failed. **Full setter audit:** audited every governed action across `Governor`, `ParamRegistry`, `ReleaseRegistry`, `ReviewerBook`, and `StakeSnapshot`; every other action has a fixed `(cls, tier)` or calldata-only rule (with `ParamRegistry.set` already re-checking `execTier()`). | `contracts/src/gov/Governor.sol` | `Audit6Gov.t.sol` (2 tests: PoC BLOCKED + no-op Class S blocked & Class G decrease still works) |
| A6-02 | Medium | Fixed (node) | **Single-contract proof files, `--match-contract`, string-aware lexer, and owned-lane wall-time cap.** `proofShape` replaces regex comment stripping with a single-pass Solidity lexer (`stripSolidity`) that blanks comments (`//`, `/* ... */`) and string literals (`"..."`, `'...'`) together, so `/*` inside strings cannot hide fuzz/invariant tests. `proofShape` requires exactly one concrete `contract` declaration (abstract base + single concrete child still allowed) and returns its name; `runForgeTest` passes `--match-contract '^<Contract>$'` to forge alongside `--match-path` and `--match-test`. `reviewProofs` caps total owned-lane wall time via `ownedBudgetMs` (default `Math.max(60 min, 6 * t)`) so `maxOwned = 16` slow junk proofs cannot stall `governance_attest` for hours. | `node/src/gov/hunter.js` (`stripSolidity`, `proofShape`, `runForgeTest`, `reviewProofs`) | `a6-02` (3 tests: unit, real bwrap sandbox, owned-lane wall-time cap) |
| A6-03 | Medium | Fixed (node) | **Independent per-proof ownership.** `proofSchedule` now derives each proof's `C` owners directly from `start = hkey("own", seed, pid, proofHash) % R`, owners `(start + c) % R`, instead of indexing `pos` in the local package list. Selective off-chain package withholding can no longer shift another proof's index or drop its owners below `C`. | `node/src/gov/hunter.js` (`proofSchedule`) | `a6-03` (PoC BLOCKED + chain BLOCKED), `a4-02` (updated from `pos`-based `maxOwned` bound to `owners === 3` and owned-first) |
| A6-04 | Low–Med | Fixed (node) | **Scaled spare-time proof budget.** When `budgetMs` is not explicitly overridden, `reviewProofs` sets the spare-time cap to `Math.max(20 min, 4 * t)` where `t = proofTimeoutFor(base)`, so slow-but-valid builds (> 4.5 min, under the 10-min `MAX_BUILD_MS`) no longer disable the spare-time lane at `t = 0`. Explicit `budgetMs` overrides are still honored. | `node/src/gov/hunter.js` (`reviewProofs`) | `a6-03` (A6-04 BLOCKED + A6-03+A6-04 chain BLOCKED), `a3-08` (explicit small `budgetMs` unchanged) |
| I6-1 | Info | Fixed (node) | **Clamped log scan when `h1 > h2`.** `GovClient.reader()` clamps `p2.getLogs` `toBlock` to `h2` (when `h2 > tag`) and, when `h1 > h2`, also scans `p1.getLogs` up to `h1`, so normal lag `<= MAX_LAG` never queries past a strict RPC's head and never causes false abstains. | `node/src/gov/client.js` (`reader`) | `a6-03` (I6-1 strict-RPC test), `a5-05` (I5-1 tests) |
| I6-3 | Info | Fixed (node) | **Idempotent `confirmProofs` re-runs.** `GovClient.revokePass` updates the local stored review (`bits: 0, evidenceHash: proofHash, revoked: true`) in `gov-commits.json` and memory after the tx mines. `confirmProofs` returns `{ confirmed: false, alreadyRevoked: true }` immediately on a revoked review instead of re-running proofs and reverting `no pass`. | `node/src/gov/client.js` (`revokePass`), `node/src/gov/proofs.js` (`confirmProofs`) | `a6-03` (I6-3 idempotency test) |
| I6-2 | Info | Documented | **A5-03 non-reveal trade-off clarification.** Because `ReviewerBook` reveals stay open until `voteEnd` (there is no earlier reveal close), sybil non-reveals suppress `extendForHunt` completely rather than only delaying it. The challenge and stricter class still apply at `voteEnd`, and each non-revealer pays `minDeposit / 4` via `penalizeNoReveal`. | `docs/governance-design.md` §20 | — |

## Trade-offs and residuals

- **A6-01:** Like A5-04, the direction/class check runs inside the timelock at execution, so a parallel Class S raise that becomes a decrease/no-op is visible as `Failed` after the delay rather than rejected at queue time. That is inherent because the direction only changes when the earlier proposal executes.
- **A6-02:** Requiring one concrete contract per proof file forbids multi-contract helper fixtures inside the same `.t.sol` file; a proof can still inherit an abstract base or import tree contracts, and `--match-contract` guarantees forge runs only that single concrete contract. `ownedBudgetMs` (default `max(60 min, 6 * t)`) caps worst-case wall time in the owned lane; under a sustained flood of > 6 worst-case slow owned proofs per reviewer, the excess owned proofs spill into `skipped`, while per-reviewer random ordering inside the owned set keeps coverage spread across reviewers.
- **A6-03:** Independent per-proof hashing removes all cross-package index coupling, so a single reviewer's owned count is now binomially distributed around `C * n / R` rather than strictly capped at `ceil(C * n / R)`. That is bounded in wall time by `maxOwned` (16) and `ownedBudgetMs`.
- **A6-04:** Scaling the spare-time budget to `max(20 min, 4 * t)` means a slow-compiling tree (e.g., 5–10 min build) can spend up to `4 * t` (40–84 min) in the spare-time lane if no owned proof confirms first, which is bounded and ensures confirmed proofs are not starved.
- **I6-1:** When `h1 > h2` and a governance change event appears on `p1` in `(h2, h1]`, `tag` advances to `h1` and the cross-check fails safe (`crossChecked = false`) until `p2` catches up to `h1`.
- **I6-2:** Non-reveals suppress `extendForHunt` completely (not just delay it), at the cost of `minDeposit / 4` per non-revealer, while the challenge and stricter class still apply at `voteEnd`.

## Verification (final)

| Suite | Result |
|---|---|
| forge (all but RedTeamGas; includes redteam, audit2–audit6 contract tests) | 739 passed, 0 failed |
| RedTeamGas with `--isolate` | 5 / 5 passed |
| node `npm test` | 346 tests: 340 pass, 0 fail, 5 skipped (Windows/pwsh-only), 1 todo |
| node redteam (`test:redteam`) | 6 / 6 |
| node audit2 / audit3 / audit4 | 8 / 8, 8 / 8, 11 / 11 |
| node audit5 | 12 tests: 11 pass, 0 fail, 1 skipped (the slow a5-02 case); with `A5_SLOW=1` a5-02 2 / 2 |
| node audit6 | 8 / 8 (a6-02 ×3, a6-03 ×5 incl. A6-04, the chain, I6-1 and I6-3) |
| node demo (`scripts/demo.js`) | PASSED, 82 checks |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| root demo (`npm run demo`) | PASSED, 40 checks |
| lifecycle driver on anvil, default phases | 12 / 12 results ok, failed [], EXIT 0 (forge count 744 inside the run) |
| lifecycle driver, `PHASES=deploy,people,hunter` | control ok; hunter proof ok (4 confirmations, hunt confirmed, challenged, bounty paid), failed [], EXIT 0 |

Forge audit6 contract tests: 2 (Audit6Gov). Note: the a4-02 coverage test was adjusted for A6-03 (ownership is per
proof now, so the old positional maxOwned bound no longer applies; it still asserts exactly 3 owners and owned-first).

## Deployed bytecode sizes (limit 24,576; no proxies)

| Contract | Bytes |
|---|---|
| Governor | 23,116 |
| ParamRegistry | 21,006 |
| JobEscrowV2 / JobEscrow | 20,228 / 20,189 |
| ProviderRegistry | 17,125 |
| ReviewerBook | 15,003 |
| VerdictAppeals | 14,220 |
| PeerKeyVerifier | 13,552 |
| EscrowDisputes | 13,462 |
| StakeSnapshot | 5,895 |
| ReleaseRegistry | 5,680 |
| Timelock | 2,390 |

