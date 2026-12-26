# AUDIT-2: Red-team round 2 (governance-g1 @ e9e4679)

Scope: branch governance-g1 at e9e4679. This was a local-only audit: anvil (chain 31337), forge tests, and throwaway wallets. Nothing was pushed, no public network was used, and no models were downloaded.
Inputs: REDTEAM-1.md, REDTEAM-1-FIXES.md, and governance-design.md section 15.
Every PoC is on branch audit-2 under contracts/test/audit2/ and node/test/audit2/. A test name ending in _VULNERABLE passes because the issue is present. A name ending in _HANDLED asserts the defence holds.

**Bottom line.** The round-1 fixes mostly hold. The specific attacks from round 1 are closed, and the escrow money invariants pass under fuzzing. Round 2 still found material issues:
- two High: the review sandbox is bypassable, and a revoked registry keeps its power;
- six Medium: mostly cheap variants of round-1 issues (slot squatting, S-class raises of remedy-path times, the RT2-01b tie), plus a quorum-denominator bug that can brick G votes;
- several Low and Info items.

## Findings

| ID | Sev | Title | Preconditions | Cost to attacker | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| A2-07 | **High** | Review/hunt sandbox bypass | Reviewer or hunter runs forge on an attacker-supplied tree (any proposal's source) | Free (proposal bond only if the attacker proposes; any public tree works for hunters) | A tree **.env** with FOUNDRY_CONFIG=evil.toml replaces the sanitized config. That turns on ffi and fs_permissions "/" and lets the tree pick solc (a binary shipped in the tree). A top-level **symlink** in the tree is followed to host paths: the canary file was read and leaked through a revert reason. vm.writeFile writes into the host workDir, and the hunter caches that workDir across runs. The result is code execution as the node user, inside bwrap but with host files visible through symlinks. That includes ~/.cod-node (the keystore and the optional wallet-unlock.secret, which share a uid). | Copy the tree without dotfiles or symlinks (lstat; reject a tree that contains any). Pass --config-path to the sanitized toml, and set FOUNDRY_FFI=false and FOUNDRY_FS_PERMISSIONS= in the bwrap env (dotenv does not override env vars that are already set). Bind only /src (ro), a fresh per-run out dir, and the solc path. Size the tmpfs /tmp and the workDir, and give each run a fresh workDir. | node/test/audit2/a2-07-sandbox-bypass.test.js (2 tests) |
| A2-04 | **High** (needs one passing R vote) | A flagged or revoked contract set keeps its StakeSnapshot write rights | A malicious ProviderRegistry passes review and an R vote. addSet is permissionless, so anyone can wire the set during the flag window. | One R-class release, then gas | A later flag passes and revoke() executes, yet the registry stays in snapshot.registries and keeps calling record(). The PoC mints 10 wallets × 100 = 1000 USDC of aged weight after the revoke. Weight is capped per wallet, not per registry, so the wallet count is unlimited: G quorum and majority can be captured, along with verifierSince, which drives reviewer eligibility and canPropose. This turns one R pass into permanent G control. | Have ParamRegistry call snapshot.removeRegistry(reg) on revoke. Make weightAt/record ignore registries whose release !isUsable. Add a per-registry cap on summed weight. | Audit2Residual.t.sol test_A2_04 |
| A2-03 | Medium | Remedy-path times can be raised with only an S vote | S majority (any honest-looking majority) | One S vote per ×2 step | Raising SWING, RAISE_INTERVAL, VOTE_F, REVIEW_R, VOTE_R or TL_T2 is class S, but undoing RAISE_INTERVAL is class G. In the PoC, SWING is doubled until it exceeds VOTE_G. On the G remedy proposal, 3 reviewers stagger fail reveals inside the last SWING, giving voteEnd = ve0 + 3×SWING. With SWING at its 90 d ceiling, that is 270 d of extra vote time on any proposal, the remedy included. | Put raises of these indices on the G list. Cap SWING at ≤ VOTE_x/3 and cap the total extension at ≤ 1× the vote time. | Audit2Gov test_A2_03, Audit2Residual test_A2_03b |
| A2-01 | Medium | Open-proposal caps can still be squatted almost for free | (a) 4 or more aged verifiers: 1 proposer and 3 colluding reviewers. (b) For the R slots, a single aged proposer. | (a) About 0 per cycle: a defeated proposal that passed review refunds the full bond. (b) The base R bond (500), refunded the same way. | (a) A no-op G setTime(GRACE, cur) holds the single G slot, is re-opened in the same block, and blocks every honest G proposal ("too many open proposals"). (b) revoke(999) and revoke(998) fill openCount[R]=2 and block honest endorse proposals. The S cap of 5 works the same way. | Refund the full bond only if the vote reached class quorum, otherwise refund half. Don't count revoke-only or no-op payloads in openCount, or reject no-op setTime/set at propose time. | Audit2Gov test_A2_01a / 01b |
| A2-02 | Medium | Quorum denominator is the raw stake total, while weight is capped at 100 per wallet | MAX_STAKE raised above 100 (an S vote), **or** honest dual staking in V1 and V2 during a migration | S votes, or nothing on the honest path | totalAt sums raw stake across registries, but weightAt caps each wallet. In the PoC every voter stakes 400 and votes yes unanimously: forV is 1200 against a total of 4810, so the G vote is defeated. Once stake rises, G governance (the remedy included) is permanently unreachable. | Checkpoint a total of capped per-wallet weight, and dedupe wallets across registries. | Audit2Gov test_A2_02 |
| A2-06 | Medium | RT2-01b residual: 3 colluders defeat honest R releases and win the fee on a tie | 3 aged reviewers plus 1 hunter (can be one of them) | The hunt bond, which is refunded with the bounty | A junk hunt plus 3 "fails" bumps an honest release to G, so 8/12 yes (which passes R) is defeated. With 3 passes against 3 fails the failers are canonical: honest reviewers' claimFee reverts "not canonical" and the colluders and hunter are paid (10e6 + 12.5e6). | Bump the class only when the confirmers outnumber the passers. On a tie the passers are canonical. Hunt evidence must be a proof that reproduces in the sandbox, or else the bump requires a majority of revealers. | contracts/test/audit2/Audit2Hunt.t.sol |
| A2-10 | Medium | The voter policy reads current state from one RPC | Primary RPC is compromised or lying (the case the two-RPC check exists for) | An RPC MITM | checkBatch cross-checks only the batch payload. get, rule and times come from the primary RPC alone. If the RPC reports a current disputeWindow of 2 d when the real value is 7 d, a real halving to 3.5 d decodes as ratio 1.75 and decide() auto-votes yes even with batchCheck {ok, crossChecked}. | Read every value decide() uses (get, rule, times, class) on both RPCs at the same block and require them to match, otherwise abstain. | node/test/audit2/a2-10-policy-single-rpc-state.test.js |
| A2-11 | Medium | The legacy pauser survives the governance hand-over | Escrow or registry had a pauser set before deployGovernance (normal on testnet) | Holds the old key | The old key pauses without expiry, and unpauseIfExpired reverts. An S vote can unpause, but the key re-pauses immediately. setPauser is not governable ("target not governable"), so the only way out is a G hand-over or migration. | In deployGovernance, setPauser(0) before transferOwnership, and assert pauser()==0 and admin()==0 after deploy. Or make pause() check onlySentinel and its expiry. | contracts/test/audit2/Audit2Deploy.t.sol |
| A2-09 | Low | The approval page's Origin check stops browsers, not local scripts | A local process or malware on the owner's machine | Free | A script forges Origin: http://127.0.0.1:port. It can deny a pending approval with no passphrase (final), and 5 wrong passphrases burn the lockout (15 min, doubling to 24 h). The result is DoS on approvals. It cannot approve, because the passphrase is still required. | Use a per-request nonce rendered only into the page, require the passphrase (or make the result non-final) on deny, and rate-limit tries per request. | node/test/audit2/a2-09-approval-origin.test.js |
| A2-05 | Low | A self-flag squats a release's single flag slot | Proposer of the target release | Defeated flag bond refunded | The target's own proposer opens a flag and honest flags revert "flag open". The squat flag is defeated and its bond refunded, so the squatter keeps its slot for free. If it passes instead, the proposer recovers half its bond plus half the passers' deposits as "flagger". | Allow concurrent flags (or one per flagger), and forfeit the bond of a defeated flag whose flagger is the target's proposer. | Audit2Gov test_A2_05 |
| A2-08 | Low | Unsettled ended proposals inflate bonds | Anyone leaves defeated proposals unsettled | 0 | openCount counts ended-but-unsettled proposals, so an honest proposer paid 150e6 instead of 50e6. Squatters can grief by never settling. | Base the bond on proposals that are live (voteEnd > now), or settle lazily inside propose. | Audit2Gov test_A2_08 |
| A2-15 | Low | Keeper draw ordering (residual) | Counterparty offline for 256 blocks or more | About 8.5 min per reroll | assignVerifier can be rerolled up to maxVerifierAttempts times, so the chance of a friendly verifier rises from q to 1-(1-q)^k. Otherwise the job splits. | Run independent keepers (assignVerifier is already permissionless). Optionally only allow a reroll after a third party misses a window. | analysis |
| A2-16 | Low | RT4-01 residual: peer-id squatting and optional proof | Victim's peerId is not bound by an Ed25519 proof | Gas | The buyer rejects an offer whose wallet doesn't match walletForPeer, so a squatter can't steal payment, but it can DoS the victim's listing. Gasless or relayed providers have no meta-tx bindPeer, so they can't evict a squatter. Buyers don't rank peerProven first. | Add bindPeerWithSig (relayable), rank peerProven above unproven, and in time require proof. | analysis (binding semantics are in existing tests) |
| A2-18 | Low | Sandbox resource limits | Attacker tree | Free | prlimit --as applies per process, with no CPU-core cap, no disk quota on the workDir, and an unbounded tmpfs /tmp. A tree can fill disk or RAM on the reviewer's machine. | Use a cgroup (systemd-run --scope -p MemoryMax, CPUQuota), a sized tmpfs, and a quota on the workDir. | analysis + A2-07 test (the workDir write) |
| A2-12 | Info | StakeSnapshot is limited to 8 registries and has no removal | Over time | none | Each upgrade, and each flagged set, permanently uses a slot. After 7 upgrades addSet reverts, and the Governor's snapshot can't be replaced short of a full hand-over. | Fixed by removeRegistry (A2-04). | analysis |
| A2-13 | Info | Ed25519 small-order keys | Attacker chooses its own key | none | A key with y=1, or the non-canonical y=p+1, verifies any message when R=[s]B. That only lets the attacker "prove" a peerId nobody else owns. Real keys match OpenSSL in all 168 differential cases, and s+L, off-curve points and every mutation are rejected. | Reject small-order or non-canonical A (and R). | node/test/audit2/a2-ed25519-diff.test.js |
| A2-14 | Info | Governance accounting edge cases | — | — | Voter minimums can be met with dust aged stake (Sybil). Tally counters are uint8 and revert at 256 reviewers. One reviewer deposit backs unlimited concurrent attestations. Fees stay stuck when nobody reviews. handOver checks CEIL_* and PAUSE_MAX but not PAUSE_COOLDOWN, the steps, or the rules of the next registry. | Weight the minimums by stake, use uint16 counters, lock the deposit per open attestation, add a fee sweep to the tip wallet, and compare the full rule set at handOver. | analysis |
| A2-17 | Info | Deploy ordering | Partial or failed deploy | — | deployGovernance doesn't assert admin()==0 afterwards, so a partial run leaves the admin bootstraps (ReleaseRegistry is the worst, together with A2-04) with the deployer. Stake that existed before setSnapshot is invisible until it is re-recorded (addStake(0)). | Add post-deploy assertions to the script, and have the deploy re-record existing stakers. | analysis + Audit2Deploy setUp |

There are no Critical findings: no direct theft of escrowed funds without a governance precondition. A2-07 is the most urgent fix, because its exposure grows once the hunter/reviewer driver is wired to tools that return forge output to an agent.

## Residuals requested

- **RT2-01b**: still exploitable; see A2-06. The tie rule makes it profitable rather than only griefing.
- **RT4-02**: the remedy path is still slowable or blockable through A2-01 (the G slot squat), A2-03 (SWING) and A2-02 (an unreachable G quorum). Each one alone can stall the remedy path.
- **RT4-01**: partly fixed (the Ed25519 verifier is correct for real keys). The remaining residual is A2-16.
- **Keeper draw ordering**: A2-15, Low.

## Scenarios checked and handled correctly

- **RT1-14 gas**: the Timelock enforces a per-action gas floor (ACTION_GAS 3M) and the Governor checks 63/64, so a low-gas execute cannot mark a proposal executed with an action that failed.
- **×2/÷2 limits**: the step is checked at propose time *and* re-checked against the current value at execute time, so parallel proposals cannot compound.
- **Pause and halt**: the pause cooldown, the halt cooldown, and the 72 h halt with no unhalt all behave as designed. A sentinel replacement does not reset the cooldowns.
- **Two-step handOver**: completion re-checks isUsable and the ceilings. Overwriting a pending hand-over is allowed and safe.
- **slashSink**: fixed at construction; JobEscrowV2 inherits the logic unchanged.
- **Sequencer hold (2 d)**: fuzz (Audit2Escrow) plus reverting and gas-burning feeds. Windows never extend past deadline + MAX_SEQ_HOLD, and a window is always open before it ends.
- **Escrow invariants**: the existing LaneCInvariant and LaunchInvariants (money conservation including the sequencer grace and appeals) pass at e9e4679.
- **Per-job terms snapshot**: parameter changes don't affect open jobs.
- **Hunt commit-reveal**: front-running and duplicate proofs are rejected.
- **proveMismatch**: uses the canonical hash.
- **Canary**: tied to the guardian.
- **Quorum snapshot**: min(total(snap-age), total(snap)) blocks last-minute stake inflation (apart from A2-02's cap mismatch).
- **Ballots**: EIP-712, nonce, low-s.
- **Bootstrap**: one-time and requires admin.
- **Timelock**: target allowlist; non-governable targets are rejected.
- **Ed25519 PeerKeyVerifier**: 24 keys × 7 variants against node:crypto with 0 mismatches. s+L, off-curve points and other mutations are rejected.
- **Bond scaling**: correct apart from A2-08.
- **Approval page**: approval always requires the passphrase (no bypass found), plus the Host check and CSP.
- **Two-RPC batch check**: the payload is cross-checked correctly; the gap is the state reads (A2-10).
- **Sandbox config parser**: the foundry.toml line whitelister is safe on its own, but moot because of .env (A2-07).
- **Dashboard**: GET-only, Host allowlist, CSP, textContent rendering.
- **libp2p**: StrictSign, 4 MB message cap, topic allowlist, 15 s timeouts.
- **Buyer and peer binding**: an offer whose wallet doesn't match the chain is rejected (no payment redirection).
- **feedGate**: behaves correctly.

## Running the PoCs

    export PATH=$HOME/.foundry/bin:$PATH
    cd contracts && forge test --match-path 'test/audit2/*'     # 12 tests (Gov 6, Residual 2, Escrow 2, Deploy 1, Hunt 1)
    cd node && node --test test/audit2/*.test.js                # 5 tests (needs bwrap, forge, anvil)

## Commits (branch audit-2, not pushed)

- 8299afa: A2-07 sandbox PoC
- 51c27d3: A2-01a/01b/02/03/05/08
- 4ba2171: A2-09, A2-10, Ed25519 differential
- 5e21f76: A2-04, A2-03b
- bb52367: escrow sequencer-hold fuzz (handled)
- d621448: A2-11 legacy pauser
- cd04968: A2-06 RT2-01b
