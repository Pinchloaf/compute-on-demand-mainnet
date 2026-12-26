# Security review: free compute and wallet funds (December 2026)

Scope: `contracts/` (JobEscrow, ProviderRegistry, Reputation), the gas relayer (`node/src/gas.js`), the node (wallet and keystore, MCP tools, buyer and provider p2p handlers, market gossip, dashboard), and the hosting sandbox egress proxy (`worker/lib/egress-proxy.cjs`). Baseline commit: `bd91783`.

Question asked: **can anyone get compute for free, or take funds from a wallet or the escrow?**

Method: an adversarial read of every fund-moving path, then a test for each attack.
- **Contracts:** `contracts/test/Attacks.t.sol`, 24 tests.
- **Node:** `node/test/security.test.js`, 13 tests.

Every finding below has a test that **failed on the old code** (assertion messages start with `EXPLOIT:`) and passes after the fix. Raw before/after runs were saved outside the repo during the review. Slither was also run; its triage is at the end.

Short answer:
- **Before:** yes. Several paths gave a buyer the job at half price or free. One path let a stranger take another buyer's paid result. The contract owner could take provider deposits. A prompt-injected agent could disable its own spend caps.
- **After:** all of those are fixed and covered by tests. The remaining risks are listed under **Residual risks**. None lets an outsider take a wallet's funds, but the contracts **need a professional audit before mainnet**.

## Findings

Severity is the impact on a testnet-to-mainnet path: **Critical** means direct loss or free compute that is cheap to repeat.

### Critical

| # | Finding | Exploit | Fix | Test |
|---|---|---|---|---|
| C1 | **Unheld capability bit gave an automatic 50/50.** | The buyer creates a job with a `capBit` nobody holds (e.g. 200). It challenges the honest result. No verifier exists, so the contract splits 50/50 and the buyer gets the job at half price, forever. | `_createJob` requires `registry.hasCap(provider, capBit)`. `challenge` is refused when no eligible verifier exists (`"no verifier available"`). | `test_attack_unheld_capBit_forces_5050_half_price`, `test_challenge_refused_when_no_eligible_verifier` |
| C2 | **Sybil verifier.** | The buyer registers a fresh, unstaked wallet with the same capability. When it is drawn as verifier, it rules "provider wrong". The buyer gets a full refund, the provider's deposit pays the verifier fee to the buyer's own wallet, and the provider gets `disputesLost`. | A verifier pool in the registry: active, stake ≥ `verifierStake` (default 5 USDC) **held since before the challenge minus `verifierMinAge`** (default 1 day). The buyer, the provider and the previous verifier are excluded. | `test_attack_sybil_verifier_free_compute` |
| C3 | **Predictable verifier, retried atomically.** | Selection used `prevrandao` and state from the same transaction. A buyer contract calls `challenge`, checks who was drawn, and reverts until its Sybil comes up. | Commit-reveal: `challenge` only stores `seedBlock = block.number`. `assignVerifier` (anyone, from the next block) draws with `blockhash(seedBlock)` using 32 independent samples. If the hash expires (more than 256 blocks), the job resolves to the provider (outcome 4: bond back, provider paid), so a buyer gains nothing by stalling. | `test_attack_predictable_verifier_atomic_retry`, `test_unassigned_challenge_expires_to_provider` |
| C4 | **Gasless provider could never claim a hosting session.** | `claimSession` needed `msg.sender == provider`. A provider with 0 ETH (the gasless onboarding path) could not claim, so after the claim window the buyer called `closeExpired` and got the whole hold back: free hosting. | `claimSessionWithSig` (provider-signed `ClaimSession(id, cumulativeAmount)`, single use, fork-safe domain). The node claims through the GasRouter. | `test_attack_gasless_provider_cannot_claim_session_free_hosting`, `test_claimSessionWithSig_binds_provider_and_amount` |
| C5 | **Stranger takes the buyer's paid result (node).** | The provider ran any `run` request for a funded escrow addressed to it, from any peer. Anyone who saw `JobCreated` or the bid could race the buyer. The stranger got the result, the buyer paid, and the stranger got free compute. | The buyer signs `run_auth` / `host_auth` (`{jobId, peerId, wallet, escrow, chainId, ts}`). The provider checks: signer == escrow buyer, `peerId` == the libp2p sender, same escrow and chain, ts within 10 minutes. | `provider: only the job's buyer can make it run` |
| C6 | **Stranger drives someone else's sandbox (node).** | `host_exec` / `host_stop` were accepted from any peer that knew the session id. That gave free compute in a paid sandbox, data theft, or a forced stop. | A session is bound to the opener's peer id (the opener must present a `host_auth` signed by the session's buyer). Every other op requires `from === sess.peer`. | `provider: a hosting session only answers to the peer that opened it` |
| C7 | **NaN spend caps (node).** | `set_spend_caps({maxJobUsd:"abc"})`, even **without** the passphrase (lowering is free), stored `NaN`. Every `amount > NaN` is false, so all caps were off. A prompt-injected agent could then spend the whole wallet. | Caps must be finite numbers ≥ 0, else the call throws. Stored garbage falls back to the defaults. `authorizeSpend` rejects non-finite amounts. | `spend caps: a non-number cap ... cannot disable the limits` |

### High

| # | Finding | Exploit | Fix | Test |
|---|---|---|---|---|
| H1 | **Owner could re-point the slasher** and take every deposit. | `setParams(..., slasher = owner)`, then `slash(provider, stake, owner)`. | The slasher can be set once (`"slasher fixed"`). | `test_attack_owner_repoints_slasher_and_takes_stakes` |
| H2 | **Owner could re-point the reputation writer.** | Forge `disputesLost` / bond history for anyone. | The writer can be set once (`"writer fixed"`). | `test_attack_owner_repoints_reputation_writer` |
| H3 | **Verifier paid 2× for "provider wrong".** | The fee was the full bond when the provider lost but half the bond when the buyer lost, so a rational verifier leaned toward "wrong". | The same fee both ways: `verifierFee(bond) = bond × verifierShareBps / 10000`. | `test_attack_verifier_paid_more_to_rule_provider_wrong` |
| H4 | **Parallel jobs raced past the daily cap (node).** | `authorizeSpend` and `recordSpend` were separated by an on-chain transaction, so N parallel `run_job` calls each passed a $1 cap. | `reserveSpend()` reserves in memory before the escrow lock and commits or cancels after it. | `spend caps: two parallel run_job calls cannot both pass` |
| H5 | **Provider quote set the amount locked (node).** | The buyer checked the caps against `q.priceUsd` but locked `q.priceUnits` (and used `q.deadlineSec`) from the provider. A quote of $0.01 could lock $5 for 30 days. | The amount is `units(priceUsd)` (price validated as finite and positive). The deadline is clamped to 2–60 minutes. The `JobCreated` event is checked against the request. Direct host quotes are recomputed. | `spend caps: a provider quote cannot lock more than the price that was checked` |
| H6 | **Commit-but-withhold (node).** | The provider commits a hash on-chain and never sends the bytes. The buyer returned `Funded` ("refund after deadline"), but the job was `Committed`, so the provider finalized and got paid for nothing. | On a delivery failure the buyer reads the on-chain status. If it is `Committed`, the buyer challenges. | `buyer: provider commits on-chain but never hands over the result` |
| H7 | **One escrow, many runs (node).** | Parallel `run` requests, or id aliases (`"01"`, `"0x1"`), started N executions for one payment. | Canonical decimal ids, plus an in-flight set checked and set with no `await` in between. A delivered or ended session is never re-run or reopened. | `provider: one escrow = one run` |
| H8 | **Relayer gas drain.** | `permit` was sent (a paid transaction) before the main call was simulated, so doomed requests burned gas. 1-unit jobs were relayed. Limits were per peer id only, and peer ids are free. | Permits are accepted only with `registerWithSig`, for exactly the stake, after an off-chain EIP-712 check of the registration signature and `permit.staticCall`. Jobs under 100 units ($0.0001) are refused. Limits per peer, per wallet, global (30/min, 600/h), and a daily ETH budget (0.02). | `relayer: never pays gas for a permit ...`, `relayer: ... per-wallet and a global budget` |
| H9 | **Agents trusted the relayer's logs.** | The `JobCreated` / `SessionOpened` ids were parsed from logs the relayer returned, so a malicious relayer could hand back fake ids and events. | Receipts are read from the agent's own RPC. `status == 1` and `to ==` the expected contract are required. | `gas router: tx results come from the chain` |
| H10 | **Fake fills steered market prices.** | Anyone could gossip signed "fills" at 1e-6 of list. Medians feed `market_quote` and the onboarding auto-asks, so new providers would ask almost nothing. | `MarketBook({verifyFill})`: a fill counts only if an escrow with that buyer, provider and amount exists. The spec hash and reference price are recomputed from the fill's args. One fill per escrow. Used by buyer, provider, onboarding and starter. | `market: fills that do not match an on-chain escrow are ignored` |
| H11 | **`export_key` returned the raw private key to the agent.** | The key went into the LLM context, transcripts and logs. Prompt injection or a log leak meant the wallet was lost. | The MCP tool writes the key to an owner-only (0600, `wx`) file under the node home and returns only the path. The CLI (`cod-node wallet export`, a human at a terminal) is unchanged. | `mcp export_key: ... 0600 file` |
| H12 | **Sandbox egress to loopback or LAN via IPv6 spellings.** | The proxy compared strings: `0:0:0:0:0:0:0:1`, `::ffff:7f00:1`, `::127.0.0.1`, 6to4 `2002:7f00:1::`, Teredo, `fec0::` all passed, both as a CONNECT target and as a DNS answer (rebinding). That reaches the provider's own services (LM Studio, ComfyUI, routers, the cloud metadata endpoint). | IPv6 is parsed to 16 bytes. Embedded IPv4 (mapped, compatible, SIIT, 6to4) is unwrapped. NAT64, Teredo, ULA, link- and site-local, multicast, documentation, discard and 2001::/23 are blocked. Only 2000::/3 counts as public. The byte budget is now enforced mid-connection. | `egress proxy: every IPv6/IPv4 spelling ... is blocked` |

### Medium / Low

| # | Finding | Fix | Test |
|---|---|---|---|
| M1 | **Reputation griefing:** anyone could open escrows to a provider and refund them, adding `failed`+1 each time. | A refund no longer counts as a failure (the provider never agreed to the job). A silent verifier now gets `failed`+1. | `test_attack_reputation_griefing_via_unaccepted_jobs` |
| M2 | `verifierTimeout` could be called while a draw was pending. | It requires an assigned verifier. | `test_verifier_timeout_not_spammable_while_assignment_pending` |
| M3 | Self-dealing (buyer == provider) jobs and sessions inflated reputation and fills for free (apart from the tip). | Refused on-chain (`"self-dealing"`). | `test_attack_self_dealing_job_and_session` |
| L1 | The tip rounded down to 0 on tiny jobs. The floor is meant to be 0.5 %. | `tipOf` rounds up, everywhere (jobs, splits, sessions, withdraw). Bounds unchanged: 50 / 200 / 1000 bps to `0x9050…75b3`. | `test_attack_tip_rounds_to_zero_on_tiny_jobs`, `test_tip_bounds_unchanged` |
| L2 | The immutable EIP-712 domain allowed replay on a chain fork. | The domain is recomputed when `chainid` changes (escrow and registry). | `test_attack_cross_chain_replay_after_fork` |
| L3 | The uint128 stake and bond casts could truncate silently. | Explicit bounds checks. | |

### Checked and found sound (tests pass before and after)

- **Reentrancy:** every external entry point, tested with a hook token: `test_reentrancy_blocked_everywhere`.
- **Signature replay** across functions, ids, nonces and contracts: `test_signature_replay_matrix`.
- **Relayer** cannot change any signed field or replay a registration: `test_registerWithSig_relayer_cannot_change_fields_or_replay`.
- **Permit front-running** does not block a gasless job: `test_permit_frontrun_does_not_block_gasless_job`.
- **Sessions:** over-claim, stale voucher and double claim are refused: `test_session_overclaim_stale_and_double_claim`.
- **Jobs:** double release, refund-after-commit, finalize-before-window and commit-after-deadline are refused.
- **Escrow solvency** fuzz: the balance always covers what is owed (`testFuzz_escrow_solvent`).
- **Verifier steering** by staking after a challenge is impossible (`test_attack_verifier_steering_after_challenge`).
- **Dashboard:** binds 127.0.0.1, GET-only, Host-header check, CSP, `textContent` rendering. No change needed.
- **Withdraw:** only to the owner payout address, and changing it needs the owner passphrase. Hosting autonomy: only the local owner or agent (MCP `enable_hosting` under the owner's autonomy grant). No p2p message or job content can turn hosting on.

## What changed in behaviour

- A challenge is now two steps: `challenge` (bond, seed block), then `assignVerifier` (anyone, next block). The node does both, and providers also call `assignVerifier` for their own challenged jobs in `settle()`.
- A challenge is refused when no eligible verifier exists. Previously that case auto-split 50/50.
- Verifiers need a deposit of at least `verifierStake` (default 5 USDC) held for `verifierMinAge` (default 1 day). The owner sets these with `setVerifierParams` (age ≤ 30 days). The provider deposit itself stays **optional** (`minStake` 0). The demo uses 0.5 USDC and no minimum age.
- `deployAll({verifierStakeUsdc, verifierMinAgeSec})` and `cod-node deploy --verifier-stake --verifier-min-age` set them.
- The verifier fee is half the bond whichever side loses. A losing provider pays that fee (not the full bond) from its deposit.
- Refunds no longer reduce provider reputation.
- Buyers sign `run_auth` / `host_auth`. Providers running the old code ignore the field. Providers running the new code refuse old buyers. **Update all nodes together.**
- Relayer: new ops `claimSessionWithSig` and `assignVerifier`; budgets as above.

## Live Base Sepolia deployment: outdated

The contracts in `docs/testnet-live.md` (Escrow `0x0c8D…75f7`, Registry `0x2470…333d`, Reputation `0x66c3…d504`) are the **old, vulnerable code**. The new node code expects the new ABI (`assignVerifier`, `claimSessionWithSig`, the 8-field `challenges()` getter). Plain jobs still work against the old deployment, but disputes and gasless hosting claims do not.

To bring testnet up to date, redeploy with `scripts/testnet-live.sh` (the deployer had about 0.0459 test ETH, and a full deploy is well under that on Base Sepolia). Then update `chain.json` on every node. This review did not redeploy and did not move any testnet funds.

## Residual risks and recommendations

1. **Verifier collusion and capital-bounded Sybils.** One random verifier decides. An attacker holding many 1-day-old staked verifiers wins disputes in proportion to its share of the pool. Wrong verdicts are not slashed. *Recommend:* a 2-of-3 or 3-of-5 verifier quorum with slashing of the dissenting minority, a larger `verifierStake` on mainnet, and per-model verifier eligibility.
2. **Randomness.** `blockhash(seedBlock)` on an L2 is chosen by the sequencer. *Recommend:* Chainlink VRF or an equivalent for mainnet.
3. **Owner powers.** The owner can still set the arbiter, set windows (which affect live jobs) and set bond, minStake and verifier params, which could grief by making challenges impossible or very expensive. The owner cannot move escrowed funds or stakes. *Recommend:* a Safe multisig plus a timelock as owner; snapshot the windows per job.
4. **Buyer Sybils.** A fresh buyer wallet resets the bond doubling and cooldown. *Recommend:* a buyer-side deposit or reputation weighting for challenges.
5. **Wash trading** can still inflate reputation and fills between two wallets of one party. It costs the 2 % tip plus gas; self-dealing within one wallet is blocked. Fill verification proves the escrow exists, not that the parties are independent.
6. **Result judging is heuristic** for LLM and image output (similarity thresholds). False positives and negatives on real models are expected.
7. **State in memory.** Provider results (needed for reveal) and buyer vouchers are lost on restart. A restarted provider cannot reveal, so it loses a dispute. *Recommend:* persist to the node home.
8. **No-show providers** are not penalized in reputation (the price of fixing M1). *Recommend:* an on-chain provider "accept" signature, so only accepted jobs count.
9. **Local agent trust.** An agent on the same OS user can edit policy and ask files. The owner passphrase passes through the LLM context when the owner types it into a tool call. *Recommend:* run the worker as a separate OS user, and confirm passphrase-gated actions out of band.
10. **Sandbox.** Container escape remains the main hosting risk (use gVisor or Kata). Disk usage on `/work` is unlimited unless `storageOpt` is supported by the storage driver.
11. **Gossip asks** are not checked against the registry in `MarketBook` (fills are). A spoofed best ask only changes the displayed best ask. Onboarding uses medians of verified fills.
12. **Not reviewed in depth:** the legacy hub (`hub/`, v0.1, not recommended), Windows DPAPI key protection (untested on Windows).
13. **Before mainnet: a professional audit** of the three contracts and the relayer, plus a bug bounty. These fixes were made in one pass and add new code (the verifier pool, commit-reveal draw, gasless claim) that deserves independent review.

## Slither (0.11, after the fixes)

73 results, all triaged:
- **weak-prng** on `_draw`: known and documented (residual 2).
- **reentrancy-no-eth / benign / events:** all entry points are `nonReentrant`, the token is USDC, and the hook-token reentrancy test passes.
- **divide-before-multiply** in `bondFor`: rounding below 1 unit. Accepted.
- **calls-loop:** bounded loops (256 pool entries in `challenge`, 32 + 64 in `assignVerifier`) over the trusted registry.
- **incorrect-equality** on a bit test, **uninitialized-local** (`extra`, intentionally 0), **unused-return** on tuple getters, missing events on admin setters, naming: informational.

## Test counts

| Suite | Before (bd91783) | After |
|---|---|---|
| forge (`contracts/`) | 18 | 42 (18 + 24 attack tests; 16 of them failed on the old code) |
| node (`cd node && npm test`, incl. the 79-step e2e demo) | 7 | 20 (7 + 13 security tests; all 13 failed on the old code) |
| root (`npm test`) | 22 | 22 |
