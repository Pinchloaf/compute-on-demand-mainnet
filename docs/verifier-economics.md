# Verifier economics: H1 and H2 (contract batch, 2026-12-12)

Darren's findings t245u. Repro: contracts/test/H1H2Repro.t.sol. On 788de4f (main), 4 of 6 fail: H1 x3, and H2 for the appeal verifier. On contract-batch, all 6 pass.

## Model
- A = job amount. b = challenge bond = 10% of A. f = verifier fee = half of the bond (5% of A).
- p = the attacker's share of draws among eligible verifiers: verifiers that are staked, older than verifierMinAge, hold free stake >= the cover, and are neither party.
- The attacker is a buyer. It challenges honest work and hopes its own verifier wallets get drawn.
- "Gain" is measured against honestly paying A for the job.

## Before (788de4f)
- Cover locked by the first verifier: A + 2b. Only 2 verifiers needed at hire time.
- Appeals use a single verifier that has no stake at risk, and the node never appeals.
- When the attacker is drawn: gain A + f. When an honest verifier is drawn: loss b.
- E = p(A + f) - (1 - p)b, which breaks even at **p = 8.7%** (Darren's ~9%).

## After (contract-batch with H1)
1. **Cover = 2A + 2b (2.2A).** A verifier can judge only jobs worth at most about half its free stake. A false verdict that gets caught loses the whole cover. That is more than 2x the A + f it can win.
2. **minDisputeVerifiers = 3 by default.** V1, the appeal V2 and the tiebreak V3 are all eligible when the job is hired, so the provider can always appeal. The node deploy default changes to match.
3. **2-of-3 appeals.** V2 and V3 each lock their own cover, and the verifier in the minority is slashed.
4. **No windfalls:**
   - Upheld: V2's slashed cover goes to the protocol (tip recipient), not to V1. Otherwise an attacker holding V1 and V3 would pocket an honest V2's cover.
   - Overturned: the appellant gets its bond back plus at most cover/2 (= A + b, what the false verdict cost it). The rest goes to the protocol, so appealing an honest verdict is not a lottery.
5. **The provider node auto-appeals** a guilty verdict on its own job (node change in this batch, needs ETH).

Attacker's expected gain per challenge (in units of A). The provider always appeals.

| Path | Probability | Gain |
|---|---|---|
| V1 attacker, V2 attacker (appeal fails) | p · p | A + f + b = +1.15 |
| V1 attacker, V2 honest, V3 attacker (upheld) | p · (1-p) · p | +1.15 (V2's slash goes to the protocol) |
| V1 attacker, V2 and V3 honest (overturned) | p · (1-p)² | A + f - 2.2A = -1.15 |
| V1 honest | 1 - p | -b = -0.10 |

| Design | Break-even p |
|---|---|
| main 788de4f (no effective appeal) | **8.7%** |
| batch before H1 (cover A+2b, slash paid to V1) | 18.0% |
| batch with 2x cover, slash paid to V1 | 25.5% |
| **batch with H1 as shipped** (2x cover, no windfall) | **35.2%** |

Expected gain at p = 10%: main +0.015A per challenge. Shipped: -0.16A.

### Buyer appealing an honest verdict
To win, the attacker needs both V2 and V3 (probability p²). With the compensation cap it can gain at most A + b. If V2 is honest it loses the appeal bond. If V2 is the attacker but V3 is honest, its V2 loses 2.2A.

That gives 3.4p² - 2.2p - 0.1 = 0, so **p = 69%**.

### Capital barrier (not counted above)
- Every attacker wallet must hold at least 2.2A of free stake for the whole job.
- It must also be older than verifierMinAge. Set that to at least 7 days on mainnet; testnet uses 1 h since lane C batch 1 (was 0).
- Each locked cover is capital at risk.

## With the sweep findings (SWEEP-C1/C2/C3, repeat-offender slash) taken into account
The table above assumes the draw is fair, meaning p really is the attacker's share of eligible draws. Before the sweep fix it was not:
- **C2 open:** createJob locked the provider deposit of whoever it named, even for a 1-unit job. After the seed was public, a buyer could open such jobs to every honest verifier ahead of its own wallet in the draw order, push their free stake below the cover, and then call assignVerifier itself. The draw seed also included block.number, so whoever called assignVerifier could pick the block. **One wallet in the pool was enough (effective p ≈ 1), so the attack paid at any pool share.** The PoC (an honest-first variant of the sweep PoC) passes on the pre-fix batch.
- **Repeat-offender slash to the buyer:** from a provider's second loss on, up to the job amount was slashed to the buyer. That adds about +A to every successful false verdict.

Fixed in this batch:
- The deposit is locked at commitResult (the provider's own act). Nobody else can lock a provider's or verifier's stake.
- Disputable jobs need amount >= minDisputableAmount (default 100 units = 0.0001 USDC, the relayer's minimum job, because market LLM jobs cost about 0.0004 USDC; owner-settable with an event). With deposits locked at commit, this minimum no longer protects anyone's stake; it only keeps dust jobs out of disputes.
- No block.number in the draw seed.
- The repeat-offender slash goes to the tip recipient.
- All 4 sweep PoCs now fail and are kept as regressions: contracts/test/SweepStakeLock.t.sol. The original C2 PoC still "passes" only because its particular job's fair draw is the attacker's wallet; it never needs the lock trick.

| Design | Break-even p |
|---|---|
| main, with the repeat-offender slash paid to the buyer | 4.7% |
| batch with H1, C2 open | any p (one wallet suffices) |
| batch with H1, C2 closed, repeat slash still paid to the buyer | 16.0% |
| **batch as shipped (H1 + C2 closed + repeat slash to the protocol)** | **35.2%** |

Expected gain at p = 20%: shipped -0.14A per challenge; with the repeat slash paid to the buyer it would be +0.06A.

### What is left
- A verifier's free stake still drops when it commits its own jobs (its own consent) or is drawn in another dispute (random; each draw costs that dispute's bond).
- Eligibility is still checked against live free stake, not a snapshot taken at challenge time. With third-party locks gone, the only way to move it is the attacker buying real jobs from the target, and those lock nothing until the target commits. A snapshot would be the stronger fix if a future change re-introduces locks that anyone can trigger.

## Excluding the buyer's own verifiers
- The buyer, the provider and earlier verifiers of the same dispute are never drawn (same address).
- "Same funding" is not detectable on-chain without an oracle.
- The defences against sybil wallets are economic: stake ≥ 2.2A that can be slashed, a minimum stake age, a minimum stake per wallet, and 2-of-3 with slashing.
- **Open:** a funding-graph check would have to live off-chain (hub or relayer policy) and can't bind the contract.

## H2: provider deposits and verifier stakes during jobs
- **Provider:** since F-1, the dispute deposit is locked per disputable job until the job ends. requestUnstake reverts with "stake locked by open jobs". It passes on both main and the batch.
- **First verifier:** the cover is locked from the draw through the appeal window. It passes on both.
- **Appeal verifier:** on main, V2 posted no stake and could unstake mid-appeal, so it **failed**. On the batch, V2's and V3's covers are locked from the draw until resolution, so it **passes**.
- No unbonding-period change is needed. Locks are per job, so a 30-day job cannot outlast a 7-day unbonding.


## Lane C batch 1 (fix plan 2026-12-12): C-02 launch table, D1 launch guard, C-05

Darren's decisions t252u: D1 yes (the arbiter may overturn a verdict inside the appeal window at launch), D4 yes (soft launch under per-job caps, formal dispute-contract review before the caps go up).

### D1 launch guard (VerdictAppeals.arbitrate)
- While `launchGuard` is on (it starts on), the escrow's `arbiter` (the Safe on mainnet, the deployer on testnet) can give a final ruling on a drawn verifier's verdict:
  - inside the job's appeal window when nobody has appealed;
  - at any stage of an open appeal (it acts as the deciding vote of the 2-of-3);
  - overturn only, inside the appeal window, after V2 agreed with V1 and closed the appeal. Two captured wallets drawn as V1 and V2 cannot outrun the guard. Their covers are slashed even out of unbonding stake.
- Overturn: V1's cover is slashed (and a V2 that agreed with it). The wronged side gets its appeal bond back plus cover / 2 (job amount + challenge bond). A V2 that had disagreed with V1 gets its fee. The rest goes to the protocol (tip recipient).
- Uphold during an appeal: a V2 that disagreed with V1 is slashed to the protocol. V1 gets the appellant's bond.
- Money settled by the first verdict in JobEscrow is never moved again. Slashed covers are the compensation, as in the 2-of-3.
- Every ruling emits `ArbiterRuled(id, arbiter, providerCorrect, overturned, slashed)`.
- `endLaunchGuard()` (escrow owner only) switches the guard off for good and emits `LaunchGuardEnded`. Plan: switch it off once there are at least 10 independent verifier operators.
- **Trust note:** while the guard is on, the arbiter can slash any verifier whose verdict is still appealable. That is a deliberate, temporary centralization, so monitor every `ArbiterRuled` event. The escrow-side `arbitrate` (before any verdict, while a job is Challenged) is unchanged.

### Launch table (scripts/sim/draw-sybil.mjs, units of A, provider auto-appeals with q = 0.95)
Draws are without replacement, exactly as in the contract. Break-even attacker share without the guard is **34.0%** for an infinite pool (35.2% above assumed q = 1).

| honest h | attacker k | share | EV, no guard | EV, guard (honest arbiter) | stake at risk |
|---|---|---|---|---|---|
| 3 | 2 | 40.0% | -0.039 | -0.729 | 4.4A |
| 3 | 3 | 50.0% | **+0.195** | -1.043 | 6.6A |
| 5 | 2 | 28.6% | -0.160 | -0.500 | 4.4A |
| 5 | 3 | 37.5% | -0.023 | -0.718 | 6.6A |
| 5 | 4 | 44.4% | **+0.107** | -0.915 | 8.8A |
| 10 | 4 | 28.6% | -0.104 | -0.538 | 8.8A |
| 10 | 5 | 33.3% | -0.045 | -0.649 | 11.0A |
| 25 | 5 | 16.7% | -0.162 | -0.323 | 11.0A |

- Without the guard, EV is below 0 for every honest pool of 5 or more at an attacker share of 30% or less. With the guard and an honest arbiter, EV is below 0 everywhere.
- The full table is printed by `node scripts/sim/draw-sybil.mjs`. Its tests are in node/test/lanec-contracts.test.js.

| Launch parameter | Testnet | Pilot | Mainnet |
|---|---|---|---|
| verifierMinAge | 1 h (was 0) | 1 day | >= 7 days |
| launch guard | on (arbiter = deployer) | on (arbiter = Safe) | on until >= 10 operators |
| per-job cap (maxJobAmount = maxSessionHold) | 10 USDC | 10 USDC (recommended; Darren picks) | raise only after the formal dispute-contract review (D4) |
| minDisputeVerifiers | 3 | 3, raise to 5 when the pool allows (bound now 15) | 5 |

Why a per-job cap (D4): every attacker wallet must hold 2.2A of free stake per job it judges. With a cap of 10 USDC, the most a false verdict can win is 11.5 USDC (1.15A). The cap bounds the loss from any modelling error until the dispute contracts have been formally reviewed.

### C-05: draw-seed expiry
If nobody calls assignVerifier within 256 blocks (about 8.5 min on Base), the blockhash is gone. The challenge then follows the empty-draw rule: it is re-seeded while the job's verifyWindow after the challenge is open, then split 50/50. It is never paid to the provider (outcome 4 "withdrawn" no longer happens on new sets). Appeal draws are re-seeded the same way inside verifyWindow after the appeal. Node keepers that draw for others are lane N1.

## Lane C batch 2 (fix plan 2026-12-12): C-16 sequencer feed, C-01 bribery, C-12 invariants, C-19 gas, lane G hook

**C-16, L2 sequencer outages.** The escrow reads a Chainlink L2 Sequencer Uptime Feed (`setSequencerFeed`, owner). Answer 0 means up and 1 means down. startedAt is the time of the last status change. Rules (`SEQUENCER_GRACE` = 1 h):
- A time window (commit deadline, claim window, challenge window, verifier deadline, appeal window) that closes while the sequencer is down, or within 1 h after it comes back, stays open until 1 h after it comes back. Outages up to 1 h are fully covered.
- Expiry actions (finalize, refund by the buyer, closeExpired, verifierTimeout, appeal lapse or release) revert with "sequencer grace" while the sequencer is down and during the 1 h after it comes back.
- If the feed is unset, reverts, or reports startedAt 0, nothing is held (fail-open, so a broken feed cannot freeze money).
- Base mainnet feed: 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433 (checked against docs.chain.link/data-feeds/l2-sequencer-feeds on 2026-12-12). **Base Sepolia has no feed, so testnet uses MockSequencerFeed** (`deploy.mjs --sequencer-feed mock`, the default). Use `--sequencer-feed <addr>` with the address above for mainnet.

**C-01, bribing the first verifier.** Money settled by the first verdict does not move again, so a buyer who bribes keeps the winnings even if the verdict is later overturned. The cost falls on the verifier: a bribed V1 loses its cover when caught, so it needs a bribe larger than P(caught) times cover. LaneCBribery.t.sol shows that a bribed V1 loses more than any bribe up to the job amount. A panel bribe (V1 plus an agreeing V2) beats the 2-of-3 appeal, but the D1 guard can still overturn and slash both. `node scripts/sim/draw-sybil.mjs` prints the bribe table.

**C-12, money invariants.** LaneCInvariant.t.sol runs random lifecycles (6 buyers, full flows plus single actions) and checks after every call that escrow balance = money owed (open jobs plus credits), appeals balance = open bonds plus credits, registry balance = stakes, and that total USDC is conserved. The default profile does 64 runs × 120 depth. `FOUNDRY_PROFILE=deep forge test --match-contract LaneCInvariantTest` does about 100k calls; it found 0 counterexamples. The failed-transfer credit branches are covered by other tests, not by the random walk.

**C-19, registry iteration gas.** Gas for pools of 50 / 200 / 500 / 1000: drawVerifier 0.88M / 3.17M / 4.18M / 4.35M; hasVerifiers 0.88M / 3.50M / 4.48M / 4.48M; verifierAvailable about 68k. All are under 10M because sampling is bounded (32 samples, at most 256 slots scanned). Above 256 slots, hasVerifiers is optimistic by design. Worst-case createJob is about 4.5M gas.

**Lane G hook (docs/governance-design.md 2.2).** ProviderRegistry has a one-time `setSnapshot(addr)` (owner). After that it calls `IStakeSnapshot.record(wallet, newStake)` from register, addStake, requestUnstake, withdrawStake and slash, and requestUnstake reverts with "stake vote-locked" while `voteLocked(wallet)` is true. A failing record never blocks a slash: the slash emits SnapshotRecordFailed instead. Any other stake change reverts, so voting power never skips a checkpoint. Snapshot unset = no change in behaviour.
