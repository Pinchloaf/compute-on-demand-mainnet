# Audit round 5 fixes (branch redteam-fixes-5, 2026-12-13)

Base: audit-5 (5d22d34). Local only. No proxies; every contract is still under the 24,576-byte limit.

| Finding | Fix | Where | PoC |
|---|---|---|---|
| A5-01 proof-order grinding | Each package's content hash must match its claimed proofHash, and the package must be registered on chain (Hunted event), before anything runs; the hunter address comes from chain. The canonical order is keccak("canon", seed, proposalId, proofHash), where seed = hash of the first block at or after reviewEnd (fixed after the hunt deadline). Each reviewer's owned proofs are ordered by its own random key (reviewer address, seed) and always run (cap 16), outside the budget and the maxProofs cut. | node/src/gov/hunter.js (packageOk, proofSchedule, reviewProofs), client.js (proofContext) | node/test/audit5/a5-01 (4 BLOCKED) |
| A5-02 slow-compiling tree | (1) optimizer_runs above 100,000 is refused (not clamped: clamping would change the initcode) at the top level and in additional compiler profiles. (2) reviewSet times the clean build and fails BUILD when it exceeds MAX_BUILD_MS (COD_MAX_BUILD_SEC, default 600 s); the build time is stored with the review. (3) A proof run's timeout is max(requested, PROOF_TIMEOUT_MS, 2 x own build + 60 s), so a tree the reviewer could build cannot make proofs time out. | sandbox.js, reviewer.js, hunter.js (proofTimeoutFor) | a5-02 (2 BLOCKED, one under A5_SLOW=1) |
| A5-03 extension order | extendForHunt is no longer called on every confirmation. _huntExtend fires only when the leading proof's confirmations exceed revealed passes plus unrevealed reviewers (reviewers - failN), i.e. the challenge is final whatever the rest reveal. Called after a fail reveal and after revokePass (revokes only lower passes, so a final challenge stays final). | ReviewerBook.sol | Audit5Hunt.t.sol (3 tests) |
| A5-04 cap direction at execution | Governor.execTier() exposes the tier of the executing proposal; ParamRegistry.set requires the tier for the actual direction (tierUp if v >= current, else tierDown) to be <= that tier. A queued tier-0 decrease that has become an increase reverts inside the timelock and the proposal goes to Failed. | Governor.sol, IGovCore.sol, ParamRegistry.sol | Audit5Hunt.t.sol (2 tests) |
| I5-1 log scan | After both RPCs agree on the read block (min(heads) - margin), the node scans ParamSet / TimeSet / Endorsed / Revoked logs from read block + 1 to the higher head on the cross RPC. If any appear, it re-reads at the head (block hash re-checked on both RPCs). A scan error is fail safe (not cross-checked, the policy abstains). | client.js reader() | a5-05 (2 tests) |
| I5-2 proof run size | Proof files: at most 8 tests, no parameters (fuzz) and no invariant_ functions; forge runs with --match-test on exactly those names so inherited tests never run; FOUNDRY_GAS_LIMIT 5e8 per call. A proof run is bounded at about 2 trees x 8 tests x 5e8 gas. | hunter.js (proofShape, runForgeTest), sandbox.js (PROOF_ENV) | a5-05 (2 tests) |
| Wiring | GovClient.proofContext(id) reads the reviewer set (Committed events), registered proofs (Hunted events), the seed, weights (StakeSnapshot over STAKE_AGE) and huntConfirms. proofs.js confirmProofs runs reviewProofs for a node whose stored review is ALL_PASS and calls revokePass with the confirmed proof. governance_attest in the Voting state reveals, then runs confirmProofs when the review pipeline supplies proofDirs. | client.js, proofs.js, tools.js | a5-05 (1 test) |

## Trade-offs and residuals

- A5-02: I chose the timeout floor over reusing the cached build. Caching does not help when the padded contract is the one under test, because solc recompiles it for the proof anyway. The build limit is node policy (env / option), not an on-chain parameter: nodes with different limits can disagree on BUILD for a tree near the limit. A governance-set value would need a new ParamRegistry key and is left for a later round. via_ir stays allowed (the repo uses it); it is bounded by the build limit.
- A5-03: a colluder who withholds a reveal can delay the extension until the reveal window closes, at the cost of the no-reveal penalty. The challenge and the stricter class still apply at voteEnd, so the outcome is unchanged; only the extra review time is lost.
- A5-04: the check happens in the timelock at execution, so a bad proposal is visible only as Failed after the delay, not refused at queue time. That is the intended place: the direction can only change between queue and execution.
- A5-01: the seed is the hash of the first block at or after reviewEnd; a block producer could choose between two blocks at that one point. On Base the sequencer is the only producer.
- I5-1: the scan covers the three governance contracts only. A primary RPC that hides logs is not trusted for the scan (it uses the cross RPC); if both RPCs collude, the state check is beaten anyway.
- Wiring: governance_attest runs proofs only when the external review pipeline supplies proofDirs (current and proposed trees) and packages have been fetched into <home>/hunt-packages. Fetching packages over the gossip layer is not part of this branch.

## Verification

| Suite | Result |
|---|---|
| forge (all but RedTeamGas; includes redteam, audit2–audit5 contract tests) | 737 passed, 0 failed |
| RedTeamGas with `--isolate` | 5 / 5 passed |
| node `npm test` | 346 tests: 340 pass, 0 fail, 5 skipped (Windows/pwsh-only), 1 todo |
| node redteam (`test:redteam`) | 6 / 6 |
| node audit2 / audit3 / audit4 | 8 / 8, 8 / 8, 11 / 11 |
| node audit5 | 12 tests: 11 pass, 0 fail, 1 skipped (the slow a5-02 case); with `A5_SLOW=1` a5-02 2 / 2 |
| node demo (`scripts/demo.js`) | PASSED, 82 checks |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| root demo (`npm run demo`) | PASSED, 40 checks |
| lifecycle driver on anvil, default phases | 12 / 12 results ok, failed [], EXIT 0 (forge count 742 inside the run) |
| lifecycle driver, `PHASES=deploy,people,hunter` | control ok; hunter proof ok (4 confirmations, hunt confirmed, challenged, reviewOk false, bounty paid), failed [], EXIT 0 |

The forge suite and RedTeamGas were re-run on 2026-12-19 at the final code and gave the same counts.

## Deployed bytecode sizes (limit 24,576; no proxies)

| Contract | Bytes |
|---|---|
| Governor | 22,910 |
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
