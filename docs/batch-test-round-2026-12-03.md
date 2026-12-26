# Multi-job batches: design and test round (2026-12-03 CST)

Run on Base Sepolia (testnet) from the tr2 simulated multi-network harness, 00:00–00:10 CST on 2026-12-03.
Code: `node/src/batch.js` (new), `node/src/buyer.js`, `node/src/mcp.js`, `node/src/context.js`; tests in `node/test/batch.test.js` (12 tests).
Raw log: `tr2/batch-results.md` on the box (not in the repo).

## What an agent sees (MCP)

| Tool | Purpose |
|---|---|
| `run_batch` | Post many jobs with a total budget. `pieces: [{tool, args, model?, max_price_usd?, replicate?}]`, `budget_usd` (required), `max_per_piece_usd`, `concurrency` (default 3, max 8), `max_retries` (default 2, max 5), `replicate` (k, max 5), `spread` (default true), `trusted_only`, `release`, `deadline_sec`, quality prefs `min_stars` / `strict` / `block`, `label`, `wait_sec`. Returns within `wait_sec` (default 20, max 55, under LM Studio's ~60 s tool timeout) with `{batchId, status: "running", progress, budget}`. |
| `batch_result` | Poll by `batch_id`. Waits up to `wait_sec` for completion, then returns partial state: `status` (running / done / partial / failed / cancelled), `progress`, `budget` (spent / reserved / remaining / refunded), per-piece status, providers, attempts, and `results[]` in piece order (null until done). `piece=<i>` (+ `full=true`) pages one piece; no id lists batches. |
| `batch_cancel` | Cancel pieces not started; escrows already locked finish or refund as usual. |

The same arg coercion as `run_job` applies to every piece (`prompt` / `message` become `messages` for llm_chat).

## Design

- **One escrow per attempt.** A piece attempt is a normal `Buyer.runJob` (its own bid, accepts, escrow, hash check, release). The batch is a scheduler on top. `payAndRun` was split into "lock escrow" and `deliver()` (run, verify, release) so a batch can pick up a funded escrow again after a restart.
- **Budget is a hard cap.** `spent + reserved <= budget_usd` at every instant. Spent is every escrow not yet refunded (a failed piece's escrow counts until it is refunded or a won dispute returns it). Reserved is the max bid of attempts still bidding. The check and the reservation happen in one synchronous step, so concurrent pieces cannot overshoot. When what is left is less than the per-piece cap, a piece waits for other attempts to free budget; if it then bids the remainder and nobody accepts, it fails `budget_exhausted` instead of burning retries. Per-piece bid cap = `max_per_piece_usd`, else 1.5 x the market suggestion.
- **Redo.** An attempt fails when: the provider did not deliver (escrow refunded after its deadline), the result was challenged or rejected, the result is empty, or no offer came. The piece is reposted with that provider excluded (`exclude` in the bid, so the bid logic stops waiting for it), up to `max_retries` redos per piece, and only inside the remaining budget. A provider that fails twice in one batch is skipped for every piece. Refunds are a background job: after the deadline the batch calls `refund`, and `spentUsd` drops. Escrows whose result was rejected but whose challenge could not be posted stay Committed and the challenge is retried inside the dispute window.
- **Spread.** Among the offers a bid collected, the pick uses effective price x (1 + 0.25 x pieces that provider already has in this batch). The pick runs synchronously inside `runJob` (`pick` hook), so concurrent pieces see each other's choice. `spread: false` always takes the cheapest.
- **Replicate k.** A piece becomes k slots with k distinct providers (each slot has its own redo budget). Replicas are not released until the answers are in. If more than k/2 answers agree (SHA-256 of the canonical result), that answer is the piece's result, the agreeing jobs are released, and dissenters are challenged for deterministic tools (`run_cpu_task`) or left unreleased with a note (llm / image, where a verifier re-run is not conclusive). No majority: the piece fails `no_consensus` and nothing is released.
- **Durability.** The batch is a JSON file under `COD_NODE_HOME/batches/<batchId>.json`, rewritten atomically after every state change (the job id and provider peer are saved the moment the escrow is funded). On start, `Runtime.batches()` resumes every batch left running; `batch_result` also adopts one on first look. Resume rules: attempts that were only bidding locked nothing and are abandoned; a funded escrow is re-attached with `Buyer.adoptJob` + `deliver(resume)` (the provider is asked for its committed result, or `run` is re-sent if it never arrived); a Committed or Paid job is fetched and verified; finished pieces are never paid again; a consensus payout the old process did not finish is completed.
- **Per-batch quality prefs.** `min_stars` / `strict` / `block` are applied on top of the buyer's own `quality_prefs` for this batch only.

## Test round

Setup: P1 (llm 1.0x, cpu 0.9x), P3 (llm 0.8x, cpu 1.1x, the cheapest), P2 (llm and cpu set to 1.0x for the replicate tests), V and P4 priced out by the per-piece cap. Buyers B1 (home B) and B2 (home C), behind NAT with latency, relayed through S; escrows on Base Sepolia.

| # | Scenario | Expected | Result | |
|---|---|---|---|---|
| U | Unit tests with a scripted market (12): redo excludes the failing provider; challenged / empty results are redone; failed challenge is retried in the window; budget cap; spread; replicate 3 consensus + release + challenge of a dissenter; no consensus; restart resume; insufficient funds; MCP tools | pass | 12/12 | PASS |
| T1 | 10 llm pieces, concurrency 3, P3 (cheapest) refuses every job | the 3 pieces that went to P3 are redone at P1 (P3 excluded), all 10 done, results in order | 10/10 done; 3 redos (pieces 1, 3, 4: P3 then P1); P3 got 3 strikes; max locked+reserved $0.007564 of $0.009; after the deadline all 3 failed escrows (#60, #63, #64) were refunded in the background and spent fell to $0.00602 (10 x $0.000602) | PASS |
| T2 | 8 llm pieces, budget $0.0018 | cap enforced; the rest fail cleanly | 3 done ($0.001686 spent), 5 failed `budget_exhausted`; locked+reserved never above $0.0018; only 3 escrows created | PASS |
| T3 | 2 cpu pieces, replicate 3, P3 returns bogus sha256 | right answer from the majority | consensus 2/3 on both pieces, correct hashes; P3's bad results were rejected by the buyer's own validation; the challenge could not be posted (testnet verifier pool is empty), so those 2 jobs stay Committed (see open items) | PASS (dispute path not live) |
| T3b | 2 llm pieces, replicate 3, P3 returns lorem ipsum (valid format, wrong answer) | majority answer kept; agreeing jobs released; dissenter not released | consensus 2/3; P1 and P2 jobs released (Paid), P3's left Committed with a note; results = the correct text | PASS |
| T4 | 8 llm pieces; B1 agent SIGKILLed mid-batch, started again | resumes from disk | run 1: 8/8 done after restart; the escrow that the dead process had already released (#89) could not be fetched (a bug: `awaitDelivery` refused Paid jobs) so piece 2 was redone (one extra $0.000602). Fixed (see below) | PASS after fix |
| T4b | same, re-run with the fix, killed with 2 escrows in flight | in-flight escrows picked up, no double pay | #96 and #98 re-attached, no redo, 6/8 done with no extra escrow; pieces 6 and 7 failed only because B1's test wallet ran out of USDC (`transferFrom failed`); this is now a terminal `insufficient_funds` (unit-tested) instead of three retries | PASS (funding artifact) |
| E | Whole-box `npm test` | pass | 63/63 | PASS |

Bugs found by the live round and fixed in `18727a6`: (1) `Buyer.awaitDelivery` would not fetch a result for a Paid job (broke resume when the old process had released just before dying); (2) a rejected result whose challenge fails left the escrow unmanaged (was misfiled as no-delivery / refund); it is now retried inside the dispute window; (3) an unfunded wallet burned all retries; (4) the "excluded" label in events showed for pieces that had no strike.

Spend (test USDC, net, moved between test wallets): T1 $0.00602, T2 $0.001686, T3 $0.003, T3b $0.003372, T4 $0.005178, T4b $0.003372, about $0.0226 in total (the 3 failed T1 escrows, $0.001446, were refunded). Four jobs on B2 (the bogus and dissenting P3 replicas) stay Committed and finalize to P3. Leftovers were swept back to P2.

## Open items

- **Dispute bonds** (10% of the price, min 0.01 USDC) are paid inside `Buyer.challenge` and are not part of `budget_usd`; they are returned on a win.
- **Orphan escrow window:** if the buyer dies between the on-chain `createJob` and the batch saving the job id (milliseconds), that escrow is not known to the batch; it is recoverable only by `job_refund` after its deadline. A scan of `JobCreated` events on resume would close this.
- A Paid or Committed job whose provider lost the result (provider restarted) cannot be fetched on resume; the piece is redone and the first payment is lost.
- Replicas of llm / image pieces compare exact text, so only deterministic tools give a meaningful majority; dissenters of those are left unreleased for the agent to judge.
- A provider that commits late, after its attempt was given up, is paid at finalize unless disputed (the batch records `late_committed`).
- Earlier open items still apply: verifier fee event mismatch, starter RSS growth under fuzz, DCUtR not upgrading relayed connections, testnet ratings `diversityMinStake` 0.

## Dispute round (live verifier, Base Sepolia)

Date: 2026-12-03 (America/Chicago), tr2 namespaces.

### Verifier pool: what was needed, and a testnet parameter change

The pool was empty (`poolSize() = 0`): the old verifier V has its 0.5 USDC stake in the 7-day unbonding period and the test wallets together hold under 0.05 USDC (the faucet needs a captcha). So that a pool could exist without a deposit nobody on the testnet can pay:

- **The registry owner (the testnet deployer) lowered the testnet verifier deposit from 0.5 USDC to 0.005 USDC, min age 0:** `registry.setVerifierParams(5000, 0)`, tx `0x3d3290eebb0a89c72bb8856dad9eac6032c040fe0fff76fce7957b27108721c0`. This is a testnet-only owner setting; the contract defaults and mainnet values (5 USDC, 1 day) are untouched. Restore with `setVerifierParams(500000, 0)` (or the mainnet values) when a real pool is wanted.
- **New verifier wallet VA `0xe29f88bf6c3Bb3BD3707b124b326ff4CB8F6BD03`**, caps `llm_chat` + `run_cpu_task` (capsMask 10), staked 0.005 USDC, active. `poolSize() = 1`, `isVerifierFor` true for both capability bits. VA is left staked on-chain. Funding: 0.0052 USDC from P2 (tx `0x014094e2…06c6`), 0.0002 ETH gas from the deployer (tx `0x5d6ece23…de5f`). VA has to be started (`ns V`, a provider agent with its wallet) to answer draws; a pool entry with no running agent times out (re-draw, then 50/50 after `maxVerifierAttempts`).
- With one verifier in the pool it is always the one drawn (never the buyer or the provider of the job), so the "selection works" check here is: eligible set respects caps, the draw (`assignVerifier`, seed = the challenge block's hash) assigns VA, and VA delivers every verdict. A real draw among several verifiers is still untested live.

### Results

| # | Scenario | Result | Verdict tx |
|---|---|---|---|
| D0 | The 4 bogus P3 jobs left on B2 (#77, #80 cpu; #82, #85 llm lorem), still inside their window | all 4 challenged by B2, VA drawn, provider wrong, bond back | #82 `0x8fdda8af…18372`, #77 `0x6f947d4f…0d46c85`, #80 `0x20d179b6…85e46b`, #85 `0x928289e7…bc252` |
| D1 | Single llm job, P3 cheats (lorem ipsum, valid shape so the buyer's own validation passes), `challenge_job` | PASS: verifier VA drawn, evidence pushed, verdict in 7 s (trigram cosine 0.01 vs 0.3 min), buyer won, bond back | #102 `0xa95e29b6cbab71a19955e4827deaba14f8ae5660b69d1e56d4c12b9b740d7a25` |
| D2 | `run_cpu_task`, P3 returns a zero sha256 | PASS: buyer rejected the result ("cpu result mismatch"), auto-challenged, verdict provider wrong | #103 `0x6d540f4502c379c0e51031e44509b70c1fd93d1854df3dc6abe52a242fdea93f` |
| D3 | `run_batch` replicate 3 (cpu): P1, P2 right, P3 dissents | PASS: consensus 2/3 on the right hash, dissenter challenged automatically (#106), buyer won; the 2 agreeing jobs were released (Paid) | #106 `0x27a947b5ca14628e36674ebddfd569b6a3fbdf4335fd92dc3b9b8f709f095c92` |
| D4 | `run_batch`, 2 cpu pieces, P3 (made cheapest) cheats, replicate 1 | PASS: both rejected pieces challenged (the second after the first bond returned, see bug 2), both verdicts provider wrong, both pieces redone at P1 and paid | #110 `0xd145adf688425fd24e787ac392c13bdd90dcd2def1166e821116d22c8e3ca5b8`, #111 `0xbed447ca07bebc7935e54b50b3c4e6494306b43fe935492f2ba0e8bbb69fa5fb` (an earlier run, #107/#108: `0x07466978…606cd`, `0x768d2bf6…d9dff`) |
| D5 | Honest provider (P1, cpu) challenged anyway | PASS: provider correct, P1 paid 0.005441 (net amount + share of the bond, minus tip), verifier fee 0.005, B2 lost the 0.01 bond and is now `challengesLost = 1` (next bond doubles, 1 h cooldown) | #114 `0xdacae45ad15a726ce32c0bbffd502bd76288191c34c04b7b978cce7c6a27ef76` |
| R | Reputation / ratings after each verdict | PASS: see below | |
| U | Unit tests added: verifier duty retries a draw until judged; batch waits for a returning bond | PASS | |

Reputation and ratings after the verdicts (`reps`, `score`, `buyers`, `verifications`, `QualityRatings`):

- P3 (loser of 11 disputes this round, incl. the 4 old jobs): `disputesLost` 4 → 11 (counts are cumulative; each verdict +1) and `Reputation.score` fell 0.7142 → 0.2112 monotonically, one step per verdict.
- P1 after being wrongly challenged: `completed` +1, volume +0.00045, score 0.9803 → 0.9807 (a won dispute counts as a completed job).
- Buyers: B2 `challengesWon` 0 → 9, then `challengesLost` 0 → 1 after D5; B1 `challengesWon` 0 → 3. VA `verifications` 0 → 12.
- QualityRatings: **unchanged by every verdict.** A resolved job cannot be rated (`rate` reverts `job not paid`, checked for #106 and #114), so a buyer cannot rate a provider whose dispute it lost, and a provider cannot be rated down by a buyer who just got a refund. The ratings of P1 / P3 (7 each) did not move.

### Bugs found and fixed

1. **Verifier dropped a draw whose evidence had not arrived yet** (`provider.js`). `verifierDuty` saw `VerifierAssigned` immediately, but the challenging buyer pushes the evidence a few seconds later (`Buyer.challenge` draws first, then sends). With no evidence and the provider unable to `reveal` (P3 had restarted, or just slow), `verifyJob` returned null and the event was never looked at again: the job sat in `Challenged` until the verify window ended (then re-draw, then 50/50). Job #82 only got its verdict because I called `verifyJob` by hand. Fix: a `verifyPending` list; each 2 s tick retries every job the verifier was drawn for until it is judged, resolved or handed to someone else; `reveal` is retried at most every 30 s per job. After the fix, challenge → verdict takes about 7 s (D1). A verifier restart still loses the pending list and the pushed evidence (see open items).
2. **A redo could fail with `insufficient_funds` while a dispute bond was out** (`batch.js`). A piece's redo needs free USDC for its escrow, but the bond ($0.01 minimum) of the dispute just opened locks most of a small wallet. Seen in the first D4 run: piece 0's redo failed terminally, `challenge` for the other piece failed (not enough for both bonds) and was retried. Fix: when the escrow lock fails for lack of funds and the batch has settlements that are on their way back (challenge retry, dispute, refund), the slot waits for them (up to 3 × 90 s) instead of failing, without a strike or a used redo.
3. Observed, not a bug: **an unstaked provider pays the verifier from the escrowed payment**, and the fee (0.005) is bigger than a small job, so on a won dispute against an unstaked provider the buyer gets its bond back but not the job price (the price goes to the verifier). The refund is real when the provider has stake. Winning is still worth it (the provider is marked down); the price of an escrow is lost either way.

Spend: the bonds were returned, the permanent test-USDC costs are the 8 cheated or wrongly challenged job prices (about 0.0045 net, mostly to VA as verifier fee) and D5's 0.01 bond (to P1 and VA). B2 now holds 0.0025 USDC, B1 0.0107, VA 0.0095 (earned fees plus nothing of its stake).

### Still open after this round

- **Draw among several verifiers:** the pool has one verifier. Selection by seeded random draw, the "not buyer / not provider / not previous verifier" rules and the timeout re-draw (`verifierTimeout`) are covered by the Foundry tests, not live.
- A verifier agent that restarts mid-dispute loses its pending list and the buyer-pushed evidence; with no evidence and an unreachable provider it stays silent and the window runs out. A cheap fix is to rebuild the pending list from `VerifierAssigned` events of the last `verifyWindow` at start-up and have the buyer re-push evidence in `challengeOutcome` while the job is still `Challenged`.
- The 0.005 USDC deposit is a testnet owner setting; production uses the contract defaults.
- llm disputes are decided by sampled trigram similarity (cosine, 0.3 min), not by re-running the exact model; a different valid answer to an open-ended prompt could be judged "wrong" and a cheat that is merely similar could pass.
- Dispute bonds are not part of `budget_usd`; a buyer with many concurrent dissenters needs `bond × concurrent disputes` in free USDC (the second challenge waits for the first bond, see bug 2).
