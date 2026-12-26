# AUDIT-4: Red-team round 4 (governance-g1 @ 8f42a09, after redteam-fixes-3)

Scope: the round-3 fixes (AUDIT-3-FIXES.md, governance-design.md section 17) against variants and chains, the listed residuals, and a final sweep of anything rounds 1–3 left uncovered.
Method: local only (forge, plus node tests that use the real bwrap sandbox). No push, no public network, no model downloads.
PoCs are on branch **audit-4** under contracts/test/audit4/ and node/test/audit4/. Every test there passes while the issue exists. All earlier audit suites still pass: forge audit2–4, 27 tests; node audit2–4, 19 tests.

**Bottom line.**
- **Contracts:** nothing High or Medium. The round-3 fixes hold against every variant I tried (registry probation, the min(snapshot, current) vote weight, FLAGGED-only permissionless unwire, the 40 % support penalty, the hunt-extension gate). The single contract finding (A4-03) is Low.
- **Sandbox:** the inline-config refusal, the tar artifact stream and O_NOFOLLOW staging hold. I found no parser differential.
- **Not a clean round:** three real issues remain in node and worker code. The worst is Low–Medium: the new hunt-proof scheduler can be starved, so a genuine proof is never re-run.

## Findings

| ID | Sev | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| A4-02 | Low–Medium | reviewProofs (A3-08) can be starved by junk proofs | A malicious proposer and fresh hunter wallets (no stake needed); reviewers use reviewProofs. It is library code, not yet wired into node tools; the lifecycle calls reviewWithProof directly. | 10 USDC hunt bond per junk proof | Proofs run in arrival order, one per wallet, at most 4, within a 20-min budget at 5 min per run, and each proof needs 2 runs. Either 4 instant junk proofs, or 2 slow ones, push the genuine proof into "skipped". Slow ones are easy: a fuzz test with /// forge-config: default.fuzz.runs = 999999 burns each full timeout, and the inline filter allows that line. No automated reviewer then confirms the real bug, so it can never be challenged. | Order the queue by something the attacker can't cheaply win (a bond, the hunter's aged stake), or randomise the order per reviewer so 3 confirmations still come from different reviewers. Charge the runtime to the hunter (a bigger bond or a stake per extra proof). Cap inline fuzz and invariant runs and depth (for example ≤ 10,000), or drop them for proof runs. | node/test/audit4/a4-02-proof-queue-starvation.test.js |
| A4-01 | Low | Approval in flight at expiry: the agent is told "expired", then the action runs | An owner approves just before expiry and exec takes longer than the time left (passphrase scrypt plus an RPC send) | Free (a timing edge) | get(), view() and wait() close the pending request as "expired" while exec is still running under the A3-05 lock. Exec then completes and the status flips to "approved". An agent that re-requests after "expired" can run the action twice. | In get(), don't expire a request while it is in flight; resolve waiters only from the final transition. Or compare expiry at POST start and treat the result of an approval that started before expiry as final. | node/test/audit4/a4-01-approval-expiry-race.test.js |
| A4-03 | Low | Last-second revokePass vetoes an approved proposal | One of the (usually exactly 3) passers colludes; a hunt proof is registered (any proof, even a 10 USDC junk one from a sock wallet) | About 10 USDC (the junk hunt bond); no deposit penalty | revokePass needs no re-run evidence: it accepts any registered proof hash, including the revoker's own, which then confirms nothing. Called in the last second of the vote, it drops passN from 3 to 2. The review quorum is checked at queue, so an honest, unanimously approved proposal can never be queued. Withholding a reveal already allowed this, but it was visible throughout the vote and cost a quarter of the deposit; revokePass is free and is decided after every other move. Gaming check: colluders can now commit PASS risk-free and switch only if they outnumber the honest passers. The arithmetic is the same as failing outright, but the colluders keep the fee when they don't switch. | Only allow revokePass for a proof that already has ≥ 1 independent confirmation, or count revokes against the review quorum only if they confirm (passN-- applies only when _confirm counted). Freeze passN for reviewOk at reviewEnd plus a short window, or require revokes before the last SWING. | contracts/test/audit4/Audit4Hunt.t.sol |
| A4-04 | Info | The 40 % penalty counts abstains | A blocking minority with extra weight | Votes | The penalty uses yes / (for + against + abstain). A coalition that already blocks an honest S or G proposal can also abstain to push yes below 40 % and take half the honest bond (example: G with 4 yes, 2 no and 6 abstain gives 33 %). This needs a coalition that controls the outcome anyway. | Leave abstain out of the 40 % denominator. | analysis |
| A4-05 | Info | State-check margins: MAX_LAG is effectively 2 | — | — | tag = max(h1,h2) − 2 must be ≤ min(h1,h2), so any lag above 2 blocks (4 s on Base) leads to asking the owner. The 8-block maxLag never binds. This is a usability issue, not a security one: it fails safe. | Use tag = min(h1,h2) − margin, keeping the hash and age checks. | analysis |
| A4-06 | Info | revokePass family bit | — | — | The bit stays set, as the fixer noted. Families are self-declared at reveal, so this is a label, not an independence proof; over-counting it gives no extra power. | Document it, or clear the bit when no other passer shares the family. | analysis |

## Residuals the fixer listed, assessed

- **Probation delays honest migration power:** confirmed and accepted. Migrants who move V1 to V2 during probation also lose their vote on open proposals, because of min(snapshot, current). The documented "keep V1 stake until active" advice is necessary.
- **The registry is trusted after activation:** accepted. A post-activation minting bug needs a G unwire. Votes the minted weight casts before the purge still count, but the attacker must wait STAKE_AGE after activation and the minted wallets also face min(current). There is no new race: once activated, honest voters can purge during the G vote.
- **revokePass family bit:** not exploitable (A4-06). revokePass itself has the timing problem in A4-03.
- **/proc mounted:** not exploitable now that inline config is refused (fs_permissions is always []; ffi is off). There are no file-reading cheatcodes, and getCode and readFile are both gated.
- **State-check parameters:** fail safe (A4-05).
- **40 % floor:** a squat with 40–60 % colluder yes is free apart from the cooldown; the cooldown now applies to any defeat, so there is no same-block re-open. Rotating wallets is still possible; this is accepted.

## Round-3 fixes checked and holding

- **Probation (A3-03):**
  - activate needs isUsable and flagSettled: Executed, more than FLAG_WINDOW + TL_T1, and the flag ended. An open, Succeeded or Queued flag blocks activation, and a passed flag leaves the target Flagged.
  - Flags can't be opened after activation is possible (FLAG_WINDOW < FLAG_WINDOW + TL_T1).
  - A record on a probation registry only sets stakeIn, so a malicious probation registry can't touch other wallets' counted stake or overflow their uint96.
  - sync is permissionless and only helps the synced wallet (its age starts at the sync).
  - A removed registry zeroes both stakeIn and counted.
  - Edge (Low, no test): a flag that passed its vote but was never queued expires after GRACE and then counts as "ended". queue and execute are permissionless, so an honest party only has to queue it.
- **min(snapshot, current) weight:** third parties can only lower current stake through purge (removed registries) or slashing. Yes voters' stake is locked; no voters keep the weight they had at vote time.
- **FLAGGED and the G-gated unwire (A3-01):** permissionless unwire needs status 3. A plain revoke needs the timelock (class G). unwire(registry0) reverts. FLAG_WINDOW changes are class G either way.
- **40 % penalty and cooldown after any defeat (A3-06):** a narrow fail gets a full refund (fixer's test). The squat dilemma from A3-06 is closed. The honest-griefing remainder is A4-04.
- **Hunt extension (A3-07a):** applied only while challenged(); one-shot.
- **Sandbox (A3-02/A3-11):**
  - A non-.sol import (.inc, .Sol) isn't resolved by forge, so there is no inline-config bypass through a different file extension (tested).
  - JS splits lines on \r, \n, U+2028 and U+2029, a superset of what Rust and solc split on. Any line containing "forge-config" (case-insensitive) must fully match the strict ASCII regex. Block comments and unicode tricks are refused.
  - Tar stream:
    - only types 0 and 5 are accepted, with names under out/ in safe segments and no "..";
    - base-256 sizes come out as NaN and are refused;
    - the size cap applies both on the pipe and in the parser;
    - files are written with O_EXCL into a fresh dir;
    - fd 3 is closed for forge.
  - stageTree uses O_NOFOLLOW, an fstat dev/ino re-check, and refuses nlink > 1.
- **State check (A3-04):** the tag is derived from both heads; a hash mismatch abstains; old or lagging blocks lead to asking the owner. The stale-block lie from A3-04 is refused.
- **Approval in-flight lock (A3-05):** there's no await between the inFlight check and the set, so it is atomic; a concurrent approve or deny gets 409. The expiry edge is A4-01.
- **Proof timeout (A3-08):** the reviewer's own review comes first and runs are short (5 min). The scheduler order is A4-02.

## Final sweep (rounds 1–3 coverage gaps)

- **Escrow, appeals, disputes:** the LaneC and Launch invariants plus the audit2 sequencer fuzz still pass (part of the fixer's 726-test forge run; the audit suites were re-run here).
- **Timelock and Governor:** the per-action gas floor, tier ordering and the 3×SWING rule all re-checked.
- **ReleaseRegistry:** statusOf and releaseOf handle unknown addresses (status 0, or a revert in releaseOf, which only appears in permissionless paths that need a deployed address).
- **libp2p and the dashboard:** unchanged since round 2. The earlier checks still apply: StrictSign, message caps, the topic allowlist, timeouts, GET-only, CSP and textContent.

## Running the PoCs

    export PATH=$HOME/.foundry/bin:$PATH
    cd contracts && forge test --match-path 'test/audit4/*'    # 1 test
    cd node && node --test test/audit4/*.test.js               # 3 tests

## Commits (branch audit-4 from 8f42a09, not pushed)

- e99e83a: A4-01 approval expiry race; A4-02 hunt proof queue starvation
- 55e4b78: A4-03 last-second revokePass veto
