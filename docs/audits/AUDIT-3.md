# AUDIT-3: Red-team round 3 (governance-g1 @ 8555ce8, after redteam-fixes-2)

Scope: every round-2 fix (AUDIT-2-FIXES.md, governance-design.md section 16), checked against variants and chained combinations. Also the fixer's listed residuals, and the areas round 2 only partly covered.
Method: local only (forge, plus node tests that use the real bwrap sandbox). No push, no public network, no model downloads.
PoCs are on branch **audit-3** under contracts/test/audit3/ and node/test/audit3/. Every test there PASSES while the issue exists (names end in _VULNERABLE). All round-2 regression tests (18 forge, 8 node) still pass.

**Bottom line.** Most round-2 fixes hold against variants, and none of the exact PoCs from round 2 works any more. The fixes do leave material gaps:
- **One High.** The A2-04 remedy (flag, then unwire, then purge) loses a timing race. Weight minted before the purge stays on every older snapshot, so one passing R release still gives one class-G action.
- **Four Medium.**
  - Inline forge config gets around the sandbox's forced fs and gas limits.
  - unwire lets an R- or F-level vote remove an honest V2 electorate irreversibly.
  - The G-slot squat is free whenever honest voters oppose it.
  - The two-RPC state check is pinned to a block number taken from the untrusted primary RPC.
- **One Low–Medium**, a race in the approval page, plus Low and Info items.

## Findings

| ID | Sev | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| A3-03 | **High** (needs one passing R release) | A2-04 remedy loses the race: minted power outlives flag, unwire and purge | A malicious registry passes review and an R vote. addSet is permissionless, so it is wired in the execution block. | Gas plus 100 USDC of "stake" per minted wallet, which exists only as registry state | Mints age after STAKE_AGE. A flag can't start before the release executes, and it needs VOTE_F + TL_T1: mainnet floors 5 d + 2 d, the same as the 7 d STAKE_AGE floor; testnet 30 min against 10 min. Any detection delay loses. A G proposal snapshotted once the mints are aged keeps that weight for its whole life, because unwire and purge only add new checkpoints. In the PoC, every honest voter votes NO and the flag, unwire and purge all complete during the G vote. Even votes cast *after* the purge count (forV = 40 × 100), and the tip recipient goes to the attacker. | (a) Give power from a non-bootstrap registry a probation period: count it only once its release's flag window has closed with no open or passed flag. (b) Or keep per-registry checkpoints and have weightAt/totalAt skip registries that are removed *now*, so removal is retroactive, and re-check at queue time. | contracts/test/audit3/Audit3Residual.t.sol |
| A3-02 | **Medium** | Inline forge config (/// forge-config:) overrides the forced FOUNDRY_FS_PERMISSIONS, gas_limit and memory_limit | Any tree the reviewer or hunter runs | Free | A test that sets fs_permissions "/" inline gets full read-write inside the sandbox. The host /export dir is bind-mounted read-write *while forge runs*, outside every sized tmpfs. With gas_limit set to u64 max, the PoC writes 48 MB to the host disk in 0.2 s; only the 15 min timeout bounds it, so the reviewer's disk fills. It can also read /proc/self/mountinfo, which leaks host paths. Inline ffi stays disabled, and no host secrets are mounted, so this is not key theft. | Refuse trees with "forge-config" in any .sol file, or strip those comments when staging. Don't bind /export during forge: copy artifacts out after exit through a size-capped tar in a second step, or bind a quota'd loop or tmpfs. | node/test/audit3/a3-02-sandbox-inline-config.test.js |
| A3-01 | **Medium** | unwire turns any revoke (R) or flag (F) into an irreversible electorate change | An R coalition (2/3 support, 20 % turnout, 7 voters) revokes an honest V2 entry at any time, or an F vote flags it within FLAG_WINDOW. FLAG_WINDOW raises are class S and retroactive, which widens the F path. | R bond | Anyone can then unwire the V2 registry and purge every V2 staker. In the PoC 1,200 of the electorate is removed by an 8 yes / 4 no vote, which would fail G. The registry can never be re-added, the stake stays locked in V2, and moving back to V1 restarts the stake age. Shrinking the electorate was deliberately made class G for PROPOSER_AGE and STAKE_AGE; this path is R/F. | Run unwire automatically only for a **passed flag** whose target is that release. Make removal after a plain revoke class G, or let a G vote re-add a removed registry. Make FLAG_WINDOW raises class G and non-retroactive (store the flag deadline per proposal). | contracts/test/audit3/Audit3Unwire.t.sol |
| A3-06 | **Medium** | A2-01 residual is worse than listed: honest NO votes refund the G squatter | 1 aged proposer plus 3 colluding reviewers | 0 when opposed; 500 USDC per cycle when ignored | The half bond and cooldown apply only *below* the class quorum. When honest voters defeat the squat, their own turnout passes 30 %, so the squatter gets the full 1,000 USDC back, has no cooldown, and re-takes the single G slot in the block the squat ends. Honest voters can only choose between leaving it unopposed (squatter pays half) and making it free. Either way the remedy slot stays blocked. | Base the penalty on support, not turnout: for example, refund the full bond only if forV ≥ 1/3 of votes cast, or ≥ the class quorum in YES votes. Reserve a remedy lane (pause or handOver proposals with their own slot), or let a G proposal displace a G squat that has fewer YES votes. | contracts/test/audit3/Audit3Gov.t.sol |
| A3-04 | **Medium** | The two-RPC state check is pinned to the primary's block number | Primary RPC compromised (the case the check exists for); cross-check RPC serves historical state (archive) | RPC MITM | The block tag is min(primary.getBlockNumber(), cross.getBlockNumber()). The primary only has to lie about the block number. Both RPCs then honestly report the *old* value (2 d before a raise to 7 d), the check passes with no mismatches, and the halving to 3.5 d decodes as ×1.75, an automatic YES. | Pin to the cross-check RPC's head, or to a block that both report within a few blocks of each other. Require the tag to be ≥ the proposal's creation block and within N blocks of the cross RPC's head. | node/test/audit3/a3-04-state-check-stale-block.test.js |
| A3-05 | Low–Medium | Concurrent approval POSTs close the request as "failed" | An honest double click, or a local script | Free | r.exec is nulled while a passphrase check runs. A second POST calls null, the TypeError isn't an owner_* error, and the request is closed "failed". (a) Double click: the agent is told "failed" while the action runs, then the status silently flips to "approved", so the agent may retry and the action runs twice. (b) A script makes any request final without the passphrase, which gets around the A2-09 soft deny. | Keep an in-flight flag: while a check runs, other POSTs get 409 "in progress" and never call exec. Never close the request on an internal error caused by concurrency. Make the approved transition idempotent, and notify waiters only once with the final state. | node/test/audit3/a3-05-approval-concurrent-post.test.js |
| A3-07 | Low | Hunt mechanics after the A2-06 fix | 3 colluding reviewers | Free | (a) Any confirmed hunt (3 evidence fails) extends the vote by 3 days, whether or not it challenges, so 3 colluders delay any proposal, the remedy included, by 3 d + 3 × SWING for free. (b) A real bug found after honest reviewers already passed needs confirmers > passers: the more honest reviewers miss it, the harder it is to challenge. A confirmed but unchallenged hunter gets no bounty, which discourages late hunting. | Extend only when the hunt challenges (confirmers > passers), or extend by SWING. Consider pass revocation: let a passer re-reveal as a confirmer before voteEnd. | analysis |
| A3-08 | Low | Reviewer runtime DoS (fixer residual: about 4 min uncached runs) | Hunts need no stake; the hunt bond is 10 USDC; unlimited hunter wallets | About 10 USDC per run forced | Mainnet review windows (5–7 d) dwarf a 4-min run. A reviewer that re-runs every hunt proof serially can be saturated by junk hunts, each burning the full 15-min timeout (inline gas_limit, A3-02): about 480 hunts (≈ 4,800 USDC) per reviewer-week. On testnet windows (10 min) one run nearly fills the window. Missed reviews mean !reviewOk, which costs the honest proposer half the bond plus a cooldown. | Run the reviewer's own attestation before any hunt proofs. Use a short per-proof timeout (2–3 min) and one proof per hunter wallet per proposal in the queue. Cache the trusted build of the tree once per proposal (read-only, produced by the build step) instead of recompiling per proof. | analysis |
| A3-09 | Info | Checkpoints inside one 6 h bucket are rewritten in place | — | — | _pushW updates the bucket's checkpoint (v and lo). A purge or record in the same bucket as a snapshot changes past weight, while _total, which is pushed per timestamp, does not. Weights and the quorum denominator diverge within a bucket, and a purge can retroactively zero votes on proposals snapshotted in that bucket. | Document this, or snapshot at bucket boundaries (snap = floor to the bucket − 1). | seen while building A3-03 |
| A3-10 | Info | Permissionless purge adds checkpoints to any wallet | Some registry removed; PROPOSER_AGE or STAKE_AGE raised above 40 d (G votes) | Gas | purge(removedReg, anyWallet) pushes a checkpoint even when nothing changes. Once 160 buckets (40 d) fit in an age window, MAX_SCAN zeroes the victim's weight or proposer eligibility. Not reachable at the current floors (30 d / 7 d). | No-op purge: return when stakeIn is already 0. | analysis |
| A3-11 | Info | stageTree follows hardlinks; lstat-then-copy race | The tree is written by a fetcher the attacker influences (none exists in node/src yet) | — | A hardlink to a file in a secret root is staged, because lstat sees a regular file. If a concurrent writer swaps a file for a symlink between lstat and copy, the copy follows it. | Open with O_NOFOLLOW, fstat, require nlink == 1, and copy from the fd. Fetch into a fresh dir owned by the node. | node/test/audit3/a3-02 (second test) |
| A3-12 | Info | Smaller observations | — | — | The deploy asserts detect a partial deploy but don't roll it back: rerun or redeploy guidance is needed. After a soft deny the agent has already been told "denied"; a later approval runs silently (agents must re-poll). The F flag still needs no review, while reveal-driven extensions exist only for reviewed classes (fine). | Docs | — |

## Fixer's residuals, assessed

- **Pre-purge weight on older snapshots:** exploitable. See A3-03 (High). The "needs the full stake age" barrier is no shorter than the flag pipeline.
- **Rotating squatter proposers:** worse than listed. See A3-06: rotation isn't even needed when honest voters oppose the squat. When they don't, it's 500 USDC per G cycle (REVIEW_G + VOTE_G ≥ 14 d at mainnet floors).
- **Self-flag through a second wallet:** Low. The sock-puppet flag holds the single flag slot, and a defeated flag's bond goes back to the attacker. But honest voters can still vote YES on the sock's flag (applyFlag revokes whoever filed it), so the remedy isn't blocked; only the flagger reward is captured. Fix: pay a passed flag's reward to the tip wallet if the flagger shares a funding source, or split it between the flag's YES voters.
- **Local malware deny or throttle:** confirmed as a renewable 15-min page DoS (3 tries per 15 min, global across requests). A3-05 adds that a script can also make a request *final*.
- **About 4 min uncached reviewer runs:** see A3-08. This isn't a problem against mainnet windows unless the reviewer runs hunts before its own attestation; it is tight on testnet windows.

## Scenarios checked and handled correctly

- **Sandbox (A2-07/A2-18):**
  - A .env or dotfile is dropped.
  - A symlink anywhere refuses the run; FIFOs, sockets and devices are refused.
  - The secret roots are refused.
  - The FOUNDRY_* safety env is forced, and --config-path points at the sanitized toml.
  - **Inline ffi=true stays disabled** (tested).
  - solc is pinned through FOUNDRY_SOLC and /opt/solc, with no auto-detect, and additional_compiler_profiles can't name a compiler.
  - Each run gets a fresh output and export dir, and the hunter cache is removed.
  - The proof is written into the stage, not the tree.
  - Tmpfs sizes and the CPU and fsize prlimits apply.
  - No host home is mounted (verified through mountinfo), and the build and test runs are separate, so a test can't tamper with the initcodes the reviewer hashes.
- **StakeSnapshot unwire and purge (A2-04/A2-12):**
  - removeRegistry is callable only by params and never for registry0.
  - A removed registry can never be re-added, and its records can only remove power.
  - purge is permissionless and only zeroes.
  - There are no external calls, so no re-entry. removeRegistry loops over at most 8 entries; purge is O(1).
  - unwire is refused for a usable release and for the bootstrap registry.
- **Capped quorum total (A2-02):** totalAt sums min(per-wallet sum, POWER_CAP), the same cap and de-duplication as weightAt; the arithmetic can't underflow.
- **G-list (A2-03):** only REVIEW_S, VOTE_S, TL_T0, TL_T1 and FLAG_WINDOW can be raised in class S (but see the FLAG_WINDOW note in A3-01). 3 × SWING ≤ VOTE_S is re-checked on every setTime, so a VOTE_S cut can't break it. The hunt extension is bounded at once, +3 d.
- **No-op and revoke checks (A2-01):**
  - Every action is checked against the current value, so a batch that cancels itself out is also refused.
  - A revoke must name an endorsed entry, and revoke-only batches are free from the caps.
  - The proposer cooldown is applied by _prune *before* _openGate, so a squatter can't dodge it by never settling.
- **Lazy settle (A2-08):** bounded at 5 per class; settles before the cooldown and cap checks; blockedUntil and proposerUntil are set at settle time.
- **Hunt tie rule (A2-06):**
  - claimHunt only runs after voteEnd. The bounty is paid only if the hunt challenged the proposal, and challenged() is final because reveals close at voteEnd.
  - claimFee stays solvent: the pool is the fee minus the bounty only when challenged.
  - On a tie the passers are canonical.
- **Two-RPC state check (A2-10):**
  - A mismatch makes the vote abstain, and there is no auto-yes without a completed stateCheck.
  - The class is compared on both RPCs.
  - A cross-check RPC that doesn't answer leads to asking the owner (but see A3-04 on the block pin).
- **Approval page (A2-09):**
  - A deny is non-final until expiry and never reaches the verifier.
  - Wrong passphrases on the page are throttled at 3, below owner-secret's 5.
  - Concurrent wrong passphrases can't exceed one verifier call at a time.
- **Ed25519 (A2-13):**
  - y ≥ p is rejected for both A and R.
  - The torsion set {0, 1, p−1, and the two order-8 y values} was verified mathematically: both constants are order-8 points and are negatives of each other.
  - x = 0 sign-bit variants fall inside that set. The 168-case real-key differential still passes.
- **Post-deploy asserts (A2-11/A2-17):** admin()==0 on all 5 contracts, ParamRegistry owns the core, and pauser()==0. adopt clears the legacy pausers.
- **Unchanged since round 2, re-run:** the escrow sequencer-hold fuzz, the gas-burning feed, and the round-2 governance regressions.

## Running the PoCs

    export PATH=$HOME/.foundry/bin:$PATH
    cd contracts && forge test --match-path 'test/audit3/*'    # 3 suites, 3 tests (Unwire, Residual, Gov)
    cd node && node --test test/audit3/*.test.js               # 4 files, 5 tests (needs bwrap, forge, pinned solc)

## Commits (branch audit-3 from 8555ce8, not pushed)

- 34137bc: A3-02 inline forge-config, A3-11 hardlink
- 91f7eba: A3-01 R revoke unwires the honest V2 electorate
- 42a5c4e: A3-03 minted power outruns flag/unwire/purge
- 4f906a6: A3-04 stale block pin in the two-RPC check
- 4abd8b2: A3-05 concurrent approval POST
- e6996cc: A3-06 G squat refunded by honest NO votes
