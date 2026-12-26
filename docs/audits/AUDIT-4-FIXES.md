# AUDIT-4 fixes (branch redteam-fixes-4, from audit-4 at 9ebef91 on governance-g1 8f42a09)

Every PoC from audit-4 (contracts/test/audit4/Audit4Hunt.t.sol, node/test/audit4/a4-01, a4-02) is flipped to assert the
attack is BLOCKED. New variant tests sit next to them (Audit4Gov.t.sol, a4-05). Contract sizes stay under 24,576 bytes; no
proxies. Rule summary: docs/governance-design.md section 18.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| A4-02 | Low–Med | Fixed (node) | **Proof schedule.** `hunter.proofSchedule` replaces arrival order. (1) One package per hunter wallet and per proof hash. (2) A canonical order that every reviewer derives from the same chain data: hunter weight (`weightOf`: aged stake plus any hunt bond above the minimum, read from chain by the caller, capped at 100 USDC; a weight inside the package file is ignored), then keccak(proposalId, proofHash). (3) **Coverage:** given the committed reviewer set, proof p is owned by reviewers (p·C + c) mod R for c < C = min(3, R), and owners run their proofs first. Each proof gets C distinct reviewers, and no reviewer owns more than ⌈C·n/R⌉. (4) Then proofs with on-chain confirmations (`confirmsOf`). (5) Then a per-reviewer weighted random order (Efraimidis–Spirakis keys from keccak(reviewer, proposalId, proofHash)). `maxProofs` counts only proofs that compiled, so instant junk costs a second and no slot. **Inline config:** a proof file may carry no `forge-config` at all. Proof runs get `PROOF_ENV` (fuzz runs 256, invariant runs 32 / depth 64, gas limit 2e9), and env beats foundry.toml. In trees, inline runs are capped at 10,000 and depth at 1,000 (the repo uses 256/60). | a4-02 (6 tests), a3-08 (cap now counts compiled proofs) |
| A4-01 | Low | Fixed | `ApprovalServer.get()` never expires a request while an approval POST is in flight, and an approval can only start before expiry (checked right before exec). `wait()` loops until a final state (approved / denied / failed / expired) or its own timeout: at expiry with a POST in flight it keeps waiting for the outcome. If an in-flight POST ends with a wrong passphrase after expiry, the handler closes the request as expired, and waiters see "expired" exactly once. | a4-01 (3 tests), a3-05 |
| A4-03 | Low | Fixed | `ReviewerBook` counts revoked passes in `Tally.revokeN`. `revokePass` still makes the passer a fail (no fee share) that confirms the cited proof, and still lowers the live passN used by `challenged()`. `reviewOk` adds the revokes back unless the proposal is challenged at the end (confirmers of the hunt winner > remaining passers). A last-second revoke citing a junk or unconfirmed proof can therefore no longer veto an approved proposal. "Confirmers must outnumber passers" is unchanged, and no "3+ confirmers win ties" rule was added (it would reopen A2-06). | Audit4Hunt.t.sol: PoC (BLOCKED), two colluding revokers on junk (BLOCKED), honest switch still challenges and drops the quorum |
| A4-04 | Info | Fixed | `claimBond`: the S/G half-bond penalty is now yes < 40 % of (yes + no). Abstain is left out. | Audit4Gov.t.sol: 4 yes / 2 no / 6 abstain gets a full refund; 37.5 % of yes+no still loses half; A3-06 squat test unchanged |
| A4-05 | Info | Fixed (node) | The state check reads at min(h1, h2) − margin when the heads are within maxLag, so lags up to 8 blocks cross-check. Heads further apart are not cross-checked (unchanged), and the displayed values are then read at max(h1, h2) − margin, so a lying low head cannot make a halving look like a raise on the approval page. The hash and age checks are unchanged. | a4-05 (2 tests), a3-04 (3 tests) |
| A4 probation edge | Low | Fixed | `Governor.flagSettled`: a flag in state Expired (it passed its vote but was never queued or executed) is not settled, so `activate` keeps the registry on probation. This is fail-safe: anyone could have queued and executed the flag. | Audit4Gov.t.sol (fails without the fix) |
| A4-06 | Info | Documented | revokePass leaves the passer's family bit set. Families are self-declared at reveal, so the bit is a label, not proof of independence. Over-counting by one per revoker gives no extra power: since A4-03, a revoke that does not challenge leaves the quorum as it was, and one that challenges makes reviewOk false anyway. | — |

## A4-03: why "revokes count only if they challenge" and not "close revokes before the last SWING"

Closing revokes before the final swing window only moves the free veto earlier. A colluding passer could still cite a junk
proof one second before the cut-off and destroy the review quorum at no cost (the vote cannot add passes after reveals).
Making a revoke leave the quorum only when it produces a real challenge removes the veto entirely, at any time:

- A junk hunt never gets HUNT_CONFIRMS independent confirmations plus a majority over the passers, unless a majority
  of passers collude. That is the existing A2-06 threshold, and such a majority could already block by withholding reveals.
- The honest late-bug path from A3-07b is unchanged. Each passer that re-runs a real proof and switches is −1 pass and +1
  confirmation. Once the confirmers outnumber the remaining passers, the proposal is challenged: stricter class, the
  hunt extension, and the switched passes leave the quorum.
- The revoker pays: it becomes a fail, which is off the canonical (pass) side for the fee split.

Trade-off: a real bug confirmed by fewer reviewers than the remaining passers does not drop the quorum through revokes
alone. That is the same position as before A3-07b, and it is the A2-06 rule.

## A4-02 trade-offs and residuals

- **Coverage bound.** Every proof is re-run by 3 owners while 3·n ≤ R·k (k ≈ 2 proofs in the 20-min budget at a 5-min
  timeout per tree). A bigger flood (more than about 2R/3 junk hunts at 10 USDC each) exceeds it. Owned proofs then run
  in weight order, so hunters with aged stake keep coverage, and fresh-wallet proofs compete in a seeded random order.
- **Weight must come from chain.** The caller passes `weightOf` and `confirmsOf` from StakeSnapshot / ReviewerBook reads.
  The function ignores any weight a package claims.
- **Owned before confirmed.** A colluding reviewer could confirm junk to push it up everyone's list, but that costs its
  own pass (a fail vote against the proposal it wants). Owned proofs therefore keep priority, and confirmations only rank
  the spare slots.
- reviewProofs is still library code. Wiring it into node tools must pass `reviewer`, `reviewers` (committed set from
  ReviewerBook), `weightOf` and `confirmsOf`. Without a reviewer set it falls back to the seeded weighted random order.
- Proof runs still build the whole tree (no shared cache, A2-07), so slow-compiling junk is bounded only by the per-run
  timeout and the budget, not by PROOF_ENV.

## Verification (final; code frozen at 02dee29, later commits are docs only)

| Suite | Result |
|---|---|
| forge (all but RedTeamGas; includes redteam, audit2, audit3, audit4) | 732 passed, 0 failed |
| RedTeamGas with `--isolate` | 5 / 5 passed |
| node `npm test` | 346 tests: 340 pass, 0 fail, 5 skipped (Windows/pwsh-only), 1 todo |
| node redteam (`test:redteam`) | 6 / 6 |
| node audit2 | 8 / 8 |
| node audit3 | 8 / 8 |
| node audit4 | 11 / 11 (a4-01 ×3, a4-02 ×6, a4-05 ×2; included in the node total) |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| node demo (`scripts/demo.js`) | PASSED, 82 checks |
| root demo (`npm run demo`) | PASSED, 40 checks |
| lifecycle driver on anvil, default phases | 12 / 12 results ok, failed [] (forge count 737 inside the run) |
| lifecycle driver, `PHASES=deploy,people,hunter` | control and hunter proof both ok (4 confirmations, hunt confirmed, challenged, bounty paid) |

Forge audit4 contracts tests: 6 (Audit4Hunt ×3, Audit4Gov ×3). Notes: a3-04 and a3-08 tests were adjusted for A4-05 / A4-02
(block is now min−margin within maxLag; the proof cap counts compiled proofs).

## Deployed bytecode sizes (limit 24,576; no proxies)

| Contract | Bytes |
|---|---|
| Governor | 22,830 |
| ParamRegistry | 20,794 |
| JobEscrow / JobEscrowV2 | 20,189 / 20,228 |
| ProviderRegistry | 17,125 |
| ReviewerBook | 14,937 |
| VerdictAppeals | 14,220 |
| PeerKeyVerifier | 13,552 |
| EscrowDisputes | 13,462 |
| StakeSnapshot | 5,895 |
| ReleaseRegistry | 5,680 |
| Timelock | 2,390 |
