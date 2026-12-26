# RED TEAM REPORT 1 — compute-on-demand governance-g1 (attacker's view)

**Attacked:** branch governance-g1 @ dbe32d0 plus the gov worktree's uncommitted contracts/src/gov/Governor.sol and ReviewerBook.sol (and GovHunter.t.sol). Base diff sha256: 73780ce5cc78800e4275ed40eb0bf59e69314426a40ac56fd2614ee70c87b49b.
**Branch / PoCs:** redteam-1 in /workspace/cod-work/redteam/wt. The snapshot commit 5444067 holds the attacked working-tree files. The branch has not been pushed. Nothing in src/ was changed; only the tests were added.
**Where everything ran:** local forge and anvil (chain 31337) with throwaway accounts. Nothing went to Base Sepolia or mainnet, and no test ETH was spent. The gas grief (RT1-14) had already been seen live by the builder.
**How to run:**
- cd contracts && forge test --match-path 'test/redteam/*' --no-match-contract RedTeamGasTest
- forge test --isolate --match-contract RedTeamGasTest
- cd node && node --test test/redteam/*.test.js (needs forge build and anvil)

**Every PoC asserts that the attack works.** So a correct fix makes its test FAIL, and each one can be turned into a regression test.

Mainnet floor times used for costs: review R 5 d, vote R 5 d, vote F 5 d, T2 7 d, T3 14 d, flag window 30 d, raise interval 7 d.

## 1. Every attack tried

| # | Cat | Attack | Result | PoC |
|---|---|---|---|---|
| RT1-01 | 2/3 | proveMismatch on the other endorse action of a 2-action release batch, which has empty initHashes, slashes every honest passer. The caller gets 50%. | **BROKEN** | RedTeam1.t.sol |
| RT1-02 | 2/4 | The node reviewer's buildHash is keccak(concat(hashes)), but proveMismatch compares keccak(abi.encode(bytes32[])). They never match, so every honest node reviewer can be slashed. | **BROKEN** | RedTeam1.t.sol |
| RT1-03 | 2 | A reviewer's deposit can be withdrawn right after commit, because lockedUntil is only set in reveal and reveal doesn't check the deposit. Passers have 0 at stake. | **BROKEN** | RedTeam1.t.sol |
| RT1-04 | 2 | Review-slot squat: one recycled 10 USDC deposit and 16 dust-stake wallets (stake 1 micro-USDC, minStake 0) fill MAX_REVIEWS. No honest fail, evidence, Challenged state or hunt confirmation is possible. | **BROKEN** | RedTeam1.t.sol |
| RT1-05 | 2 | Hunt slots: 8 junk hunts fill MAX_HUNTS. A real proofHash can be front-run, because it isn't bound to the hunter, so the bounty is stolen. | **BROKEN** | RedTeam1.t.sol |
| RT1-06 | 2 | Open-slot squat: 2 aged verifiers hold both R slots, and 1 holds the G slot. The bond is refunded (self-vote turnout ≥1%, no reviews, so !allFailed). | partial (liveness) | RedTeam1.t.sol |
| RT1-07 | 2/3 | MAX_JOB lowered to 1 is class S at tier 0. A raise is x2 per RAISE_INTERVAL, so recovery takes 26 raises (≥182 d). | partial (market DoS) | RedTeam1.t.sol |
| RT1-08 | 2/3 | TIP_RECIPIENT and SENTINEL are class S (5 wallets, 10%, >50%). Tips are redirected to the attacker. | partial / chain → RT3-02 | RedTeam1.t.sol |
| RT1-09 | 2 | The sentinel calls pause() again before the 72 h end (no cooldown), and halt() again at expiry. The pause lasts forever with no vote, which breaks the GT-14 / RT-08a promise. | **BROKEN** | RedTeam1.t.sol |
| RT1-10 | 2 | Raising any governance time is class S with no step limit. One S vote sets REVIEW_G, VOTE_G and T3 to 90 d. Undoing it is class G, needs ≥270 d per vote, and can only halve each time. | partial (governance brick) | RedTeam1.t.sol |
| RT1-11 | 2 | Quorum denominator inflation: totalAt counts fresh, zero-power stake. 3,000 USDC parked before a proposal defeats a 6-wallet, 100% yes S vote. | partial (refundable capital) | RedTeam1.t.sol |
| RT1-12 | 2 | Last-second fake evidence: one dust reviewer (deposit already withdrawn) reveals a fail with an arbitrary evidenceHash at voteEnd-1. The proposal needs the next class, and there is no swing extension. | **BROKEN** (free griefing) | RedTeam1.t.sol |
| RT1-13 | 2 | Flag slots: 5 flags against decoys fill the 5 F slots, so a malicious executed proposal can't be flagged. | **BROKEN** | RedTeam1.t.sol (RedTeam1FlagTest) |
| RT1-14a | 2 | A low-gas execute (300k) forces the standard release into Failed: +7 d T2. | partial (delay) | RedTeamGas.t.sol |
| RT1-14b/c | 2 | The same against a single setting or a 12-action settings batch. | blocked (the catch branch costs more than the inner call) | RedTeamGas.t.sol |
| RT1-14d | 2 | A heavy batch (8 endorsements): two low-gas executes make it Expired for good. | **BROKEN** (heavy batches only) | RedTeamGas.t.sol |
| RT1-15 | 4 | No owner passphrase means "if_set" approval is one click. The agent gets the URL; with any HTTP tool it can GET the form token and POST approve. There's no Origin header and the Host is correct. | **BROKEN** (no-passphrase installs) | redteam1.test.js |
| RT1-16 | 4 | Adopter: the manifest (hosts and install scripts) comes from the mirror and isn't hashed. A lying mirror drops the lines, so the manifest gate never fires. | **BROKEN** (layer bypass) | redteam1.test.js |
| RT1-17 | 4/3 | The default policy auto-votes YES on halving disputeWindow, verifyWindow and appealWindow (ratio 0.5). 7 auto votes take the appeal window from 7 d to 1 h. | partial | redteam1.test.js |
| RT2-01 | 2 | Fake hunt: the attacker posts a junk proofHash, and 2 dust reviewers "confirm" it. An honest release becomes Challenged (needs class G), loses an 8/12 vote, and the attacker collects bond/4 + fee/2 + hunt bond. | **BROKEN** (profitable theft) | RedTeam2.t.sol |
| RT2-02 | 2 | The ReviewerBook canaryKey (the guardian) has no expiry and survives renounce(). It can cancel any honest proposal in Review, Voting or Succeeded and slash its passers (postCanary has no time check). | **BROKEN** (GD3 invariant) | RedTeam2.t.sol |
| RT2-03 | 3 | SEQUENCER_FEED accepts any address (class G). A feed with startedAt in the future holds finalize, refund and closeExpired forever. | partial (G) | RedTeam2.t.sol |
| RT2-04 | 1 | Drain destination, trigger and token selector kept in IMMUTABLES. forge's deployedBytecode has zeros there, so selectors, opcodes, hardcoded addresses, token sites and storage all PASS. It really drains on anvil. | **BROKEN** (reviewer layers 3-7) | redteam2.test.js + fixtures/Vaults.sol |
| RT3-01 | 3 | Draw grinding: peek at drawVerifier (a view). If the draw isn't the colluder, let the seed expire (257 blocks); C-05 re-seeds for free. A colluder is drawn within the verify window against an offline counterparty. | partial | RedTeam3.t.sol |
| RT3-02 | 3 | With tipRecipient captured (RT1-08), a colluding V1 + V3 uphold a false verdict and the honest V2's whole cover goes to the attacker. H1's "no windfall" assumes the tip wallet is the protocol. | **BROKEN** (chain with RT1-08) | RedTeam3.t.sol |
| RT3-03 | 4 | Voting reads Proposed events over one RPC and never checks them against batchOf. A lying RPC shows an auto-yes tipBps change while the real batch is TIP_RECIPIENT = attacker, and the node auto-votes YES. | partial | redteam3.test.js |
| RT3-04 | 2/4 | reviewSettings hard-codes family 0, while reviewOk needs ≥2 families. Honest nodes alone can't pass a settings review, and the family label is an unverifiable self-claim. | **BROKEN** (layer gives no assurance plus liveness) | redteam3.test.js |
| RT4-01 | 3/4 | peerId squatting: register() needs no proof of the libp2p key. Public peer ids are pre-registered at stake 0, the owner is locked out, and verifyPeer maps the honest node to the attacker's wallet. Worst during a V2 re-registration. | **BROKEN** (identity DoS) | RedTeam4.t.sol |
| RT4-02 | 2 | Any wired registry can StakeSnapshot.record anything. It can mint aged power or zero a victim with more than 64 checkpoints in the window. A class R contract set therefore buys class G power. | partial (needs an R vote) | RedTeam4.t.sol |
| RT5-01 | 2/3 | handOver(next) only checks that next has code. One G vote gives an arbitrary contract raw ownership: it can set itself as arbiter, remove the caps beyond the ParamRegistry ceilings, and freeze the escrow. Stake theft via the slasher was blocked ("slasher fixed"). | partial (G) | RedTeam5.t.sol |
| CHAIN A | 5 | A malicious release (RT2-04) passes the squatted review (RT1-04) and the hunt squat (RT1-05) to the vote. After it executes, the F slots (RT1-13) and R slots (RT1-06) are squatted, so it can be neither flagged nor revoked. The set deploys and is usable. | **BROKEN** chain | RedTeamChainA.t.sol |
| — | 2 | Flash stake or a fresh wallet voting or proposing (stake age, PROPOSER_AGE, snap = now-1) | blocked (L: stake age) | existing RT plus read |
| — | 2 | Ballot replay or malleability (EIP-712 domain plus per-voter nonce, low-s) | blocked | read |
| — | 2 | Proposal id squatting (id = hash(chainid, gov, cls, batch, sender, nonce)) | blocked | read |
| — | 2 | Timelock generic call or out-of-allowlist selector, out-of-bounds or over-step params | blocked (allowlist, bounds in bytecode) | read plus existing |
| — | 2 | Slashing all stake after handOver (setParams slasher) | blocked ("slasher fixed") | RedTeam5 v1 attempt |
| — | 2 | Late-swing endless extension | blocked (max 3) | read |
| — | 3 | Pool reorder via prune between seed and draw | blocked (canPrune / pendingDraws) | read |
| — | 4 | Approval page DNS rebinding, CSRF from a web page, framing, "null" Origin | blocked (Host check, form token, CSP / XFO, Origin) | read |
| — | 4 | Adopter rollback, hash swap, RPC disagreement | blocked (version check, sha256, two RPCs) | read plus existing |
| — | 1 | Deploying a non-endorsed or hand-copied contract as "usable" | blocked (initcode hash plus codehash) | existing plus read |
| — | 4 | Prompt injection through proposal text | blocked (only descHash on chain; decoded fields only; taint) | read |

## 2. BROKEN and partial findings: severity, impact, cost, fix

1. **RT1-01/02 proveMismatch slashes honest reviewers — Critical.**
   - *Impact:* anyone takes 50% of the deposit of every reviewer who passed any release proposal, and the other 50% goes to tip. Honest reviewing becomes a loss.
   - *Cost:* gas only.
   - *Fix:* require that datas[actionIndex] has the endorse selector and kind 1, and define one canonical buildHash.
     - Make that buildHash per action (index committed in the attestation), or keccak(abi.encode(all kind-1 initHashes in order)).
     - Make reviewer.js produce exactly that value.
     - Add a test that an honest node attestation can't be proven mismatched.
2. **RT1-03 reviewer deposit not at risk — High.**
   - *Fix:* set lockedUntil in commit(), not only in reveal.
   - Require deposit ≥ minDeposit at reveal, and slash or burn the deposit of committed-but-unrevealed reviewers.
3. **RT1-04 review-slot squat — High.**
   - *Cost:* 1 deposit (returned), 16 dust registrations and gas.
   - *Fix:* require reviewers to be aged verifiers with ≥ verifierStake (as canPropose does), and stop the proposer's own wallets from reviewing.
   - Commits beyond 16 should evict non-revealers, or there should be no hard cap (lazy tally).
   - At minimum, reserve slots so a squatter can't take all of them.
4. **RT2-01 fake hunt confirmation — High (profitable).**
   - *Profit:* bond/4 + fee/2 per honest R proposal (≈137.5 USDC on mainnet bonds), or 250+ USDC for G, and the honest proposal is defeated.
   - *Fix:* hunt confirmation needs reviewers who are aged verifiers and independent of the hunter.
   - The proposer's bond penalty should apply only if a flag or a later vote confirms the bug.
   - Confirmed hunts should extend the vote and require the class bump, not decide the money.
5. **RT2-04 immutable-hidden drain — High.**
   - *Fix:* scan the runtime produced by actually deploying the endorsed initcode (anvil fork plus getCode), not the artifact's deployedBytecode.
   - Treat every immutable or constructor-set address and bytes4 as privileged surface.
   - Flag low-level calls whose selector or target is not a compile-time constant.
   - Show the proposer's spec diff (allowedAddresses, tokenCalls, allowOpcodes, sharesStorage:false) on the approval page; today it shows only "N init code hashes".
6. **CHAIN A — High.**
   - The release vote is the only real gate, and nothing after it works against a squatter.
   - *Loss:* the caps (50 USDC per job, 10k USDC escrow per set) times the users who migrate.
   - The remaining stops are the guardian veto (year 1 only) and users not migrating.
   - *Fix:* fixes 3, 7 and 8, plus reserving flag and revoke capacity (see 7).
7. **RT1-13 / RT1-06 slot squatting — Medium-High.**
   - *Fix:* flags against a target should not count against a global cap, or let any wallet co-sign an existing flag.
   - Allow a flag even when 5 are open if it targets a release.
   - Let revoke proposals (class R) bypass the open-count cap.
   - Charge the full bond, not a refund, for junk proposals that the proposer self-defeats.
8. **RT1-08 + RT3-02 tip-recipient capture — High.**
   - *Impact:* an S-class majority (5 wallets, 10%, >50%) redirects every tip and every slashed cover (H1 windfall) to itself.
   - *Fix:* TIP_RECIPIENT and SENTINEL should be class G, and slashed covers should go to a fixed immutable sink.
9. **RT1-07 / RT1-10 asymmetric steps — High (liveness).**
   - *Fix:* make lowering K_CAP at most /2 per vote, and lowering a cap below the current per-job cap class R with a delay.
   - Raising a governance time should be at most x2 per vote, and raising REVIEW_G, VOTE_G, T3 and GRACE should be class G.
10. **RT1-09 sentinel forever pause — Medium.**
    - *Fix:* require block.timestamp ≥ pausedAt + PAUSE_MAX + cooldown before a new pause() (same for halt).
    - Or limit to N pauses per 30 days without a vote.
11. **RT2-02 canary key — High (centralization).**
    - *Fix:* the canaryKey should expire with guardianExpiresAt and be cleared on renounce.
    - postCanary must come before the proposal (store the commit time and require commitTime < proposal snap).
12. **RT1-15 agent self-approval — High, on installs without a passphrase.**
    - *Fix:* never hand the approval URL with a usable no-passphrase flow to the agent. Require a passphrase or OS-level user presence (Windows Hello / UAC prompt) for "if_set".
    - Or bind the form to a cookie set only by a launch from the tray app.
    - Refuse POSTs without an Origin header.
13. **RT1-16 adopter manifest — Medium.**
    - *Fix:* hash the manifest into artifactHash (sha256(manifest) on chain, artifact hash inside the manifest), as ReleaseRegistry's comment already says.
14. **RT3-04 families — Medium.**
    - *Fix:* derive the family from the toolsHash or toolchain id, and have the node set it per its actual pipeline.
    - For settings, drop the 2-family rule, or compute it from distinct toolsHash values.
15. **RT1-12 last-second evidence — Medium.**
    - *Fix:* a reveal with an evidence fail late in the vote extends voting (like late swing).
    - Evidence fails count only from aged-verifier reviewers with a locked deposit.
16. **RT3-03 single-RPC voting — Medium.**
    - *Fix:* before any vote (auto or page), check keccak(abi.encode(targets, datas)) == governor.batchOf(id) on a second RPC, as the adopter does.
17. **RT1-17 auto-yes on halving safety windows — Medium.**
    - *Fix:* auto-yes only for increases of safety windows; decreases go to "ask".
18. **RT3-01 draw grinding — Medium.**
    - *Fix:* on seed expiry, re-seed from a later block and count it as an attempt (max attempts), or split 50/50 after the first expiry.
    - Node keepers should draw other parties' pending draws too.
19. **RT1-11 quorum inflation — Medium.**
    - *Fix:* the denominator should be the aged, capped power (Σ weightAt over the stake age), or a checkpointed "aged total".
20. **RT1-05 hunts — Medium.**
    - *Fix:* bind proofHash to the hunter (keccak(hunter, proof)) and use commit-reveal for hunts. MAX_HUNTS should be per hunter, or evict unconfirmed hunts.
21. **RT2-03 / RT5-01 G blast radius — High (needs a G capture).**
    - *Fix:* handOver(next) should require releases.isUsable(next) and a ParamRegistry-type code check.
    - The escrow should bound the sequencer hold (max hold per day; startedAt ≤ block.timestamp) so a feed can't freeze funds forever.
22. **RT4-02 registry record — Medium.**
    - *Fix:* power from registries added after set 0 should be bounded (cap the per-registry total), aged from addSet, and records should reject more than k checkpoints per block or wallet from one registry.
23. **RT1-14 low-gas execute — Low-Medium.**
    - *Fix:* require gasleft() ≥ the sum of ACTION_GAS × n + margin before the try.
    - Or give the catch branch no state change when the inner call ran out of gas (check gasleft after the catch).
24. **RT4-01 peerId squatting — Low-Medium.**
    - *Fix:* register with a libp2p signature over (wallet, chainId, registry) using the peer key.

## 3. Which layers carried the weight

- **Strongest:**
  - Bytecode constants: wallet minimums, support and quorum, the 100 USDC power cap, and stake age.
  - The Timelock allowlist with no generic call.
  - ParamRegistry hard bounds and steps.
  - The fixed slasher.
  - The initcode-hash-only deploy.
  - The per-job and escrow caps, which bound every money finding against migrated users.
- **Where only one layer stands:**
  - **Malicious release:** after RT1-04 and RT2-04 the only gate is humans voting yes on a page that shows no spec. The flag and revoke layers can be squatted (Chain A).
  - **Reviewer accountability:** none today (RT1-03).
  - **S-class settings:** the vote alone. TIP_RECIPIENT, SENTINEL, MAX_JOB lowering and time raises are all S.
  - **Year 1:** the guardian veto is the only post-vote stop for a queued malicious batch.
  - **handOver:** the G vote alone.

## 4. Honest assessment

There are still ways in. Today anyone can steal reviewer deposits (RT1-01) and honest proposers' bonds (RT2-01) without any vote. A low-turnout S majority can redirect money (RT1-08 + RT3-02) or freeze the market for months (RT1-07, RT1-10). A backdoored contract set can be endorsed and kept from being flagged or revoked (Chain A), with losses bounded by the launch caps.

Nothing found lets an attacker take stake without a G vote, bypass the timelock or bounds, or deploy non-endorsed code.

**Left untested:**
- Live-chain behaviour on Base Sepolia (nothing ran there; all on anvil).
- The real release reviewer pipeline, which isn't implemented. Running proposal-supplied forge projects must forbid ffi, network and keys, or it is RCE on reviewers.
- libp2p gossip and DHT injection.
- Windows installer and LM Studio side.
- Deploy-script bootstrap front-running on a real deploy.
- Dashboard.
- Deeper escrow invariant fuzzing beyond the existing C-12 suite.

By the stop rule I am not done: every round (1–5) produced new findings, so a re-run after fixes is needed. The remaining categories to push next time are p2p, the reviewer runner sandbox, and live-chain timing.
