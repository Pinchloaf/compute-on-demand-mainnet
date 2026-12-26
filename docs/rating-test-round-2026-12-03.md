# Buyer quality ratings: design and test round (2026-12-03 UTC)

Run on Base Sepolia (testnet) from the tr2 simulated multi-network harness, 2026-12-02 23:36–23:42 CST (2026-12-03 05:36–05:42 UTC).
Commits: 9334613 (contract), 0cd9eab (Windows test fixes), e55d12d (node side + result size), 6e27ccc (diversity default), plus this doc/chain.json commit.

## What was built

- **Who can rate:** only the buyer of a job, only when the job is `Paid` (released or finalized), once per job, within the rate window (30 days by default). Ratings are 1–5 stars plus an optional note, stored on-chain as a hash.
- **Weighting:** each rating is weighted by the amount paid, up to `maxWeightPerJob`. The weight is then scaled by the buyer's *diversity*: (1 + d)/3, where d is the number of other staked providers (stake ≥ `diversityMinStake`) the buyer has rated, capped at 2. Each buyer's total weight per provider is capped at `maxWeightPerBuyer`.
- **Separate from reputation:** `QualityRatings` is a new standalone contract. It reads `JobEscrow.jobs()` and `ProviderRegistry`. Registry, Reputation and Escrow are unchanged and were not redeployed. The existing reputation (fulfilment/verification) score is untouched; quality is a second, independent signal.
- **Score:** `score(provider)` returns (weight, weightedStars, ratings, raters, ignored). Clients blend this with a Bayesian prior of 3.5★ worth one max-weight job, so a provider with one rating can't jump to 5★ or 1★.
- **Ranking:** effective price = ask × rankFactor, where rankFactor = 1 + (5 − stars)/4, ranging from 1× at 5★ to 2× at 1★. A low score never blocks a provider: it only has to be cheaper to win.
- **Buyer preferences** (MCP `quality_prefs`, stored in `<home>/quality.json`):
  - `min_stars` is soft by default: providers below the minimum are used only when nobody meeting it accepted. Unrated providers count as meeting it.
  - `strict: true` drops providers below the minimum instead.
  - The personal `block` / `unblock` list (wallets or peerIds) is a hard per-buyer block.
- **Where it shows up:**
  - MCP `rate_job {job_id, stars, note}`.
  - `discover_providers` shows each provider's quality and blocked flag.
  - `market_stats` includes `quality {prefs, params, providers[...]}`.
  - The `run_job` market output shows effective price, quality, meetsMin and any dropped providers.
  - Starter dashboard: a quality column in the peers table, and a "Quality ratings (buyers)" card with 24 h count, counted vs ignored, and average stars.
- **Gasless:** `rateWithSig` (EIP-712 "CodQualityRatings" v1) goes through the existing relayer, so buyers with 0 ETH can rate.

## Why on-chain, not signed gossip

- **Paid-only and once-per-job are enforced atomically and globally.** The contract reads the escrow's own job record (buyer, status, amount) in the same call. A gossip scheme would need every node to re-verify every rating against the escrow, dedupe it, and agree on which of two conflicting ratings came first.
- **Every node sees the same score.** Gossip has no persistence, so late joiners would need a history-sync protocol. It is also exposed to withholding and eclipse attacks: a provider's friends could simply not forward bad ratings.
- **Cost is small.** One tx per rating, about 0.000002 ETH on Base, and gasless for the buyer via the relayer. A standalone contract meant no redeploy of escrow/registry, so existing jobs and stakes are kept, and older chain.json files without `ratings` keep working (quality turns off).

## Abuse defenses (and what remains)

| Attack | Defense | Residual risk |
|---|---|---|
| Rating a job that was never paid (Open/Committed/Refunded/Slashed) | contract requires `status == Paid` and `msg.sender/signer == job.buyer` | none found |
| Rating twice / rating someone else's job | `ratingOf[jobId]` set once; buyer check | none found |
| Dust jobs to farm ratings | `minRatedAmount` (0.01 USDC default) | — |
| Sybil buyers paying themselves to boost | every rating costs a real escrowed payment + 2% tip + gas. A fresh wallet gets 1/3 weight until it has rated other *staked* providers. Weight per (provider, buyer) is capped. The Bayesian prior damps small samples. | Costly but not impossible: a rich attacker with many wallets that also rate staked providers can still buy weight. Raising `diversityMinStake` or the prior raises the price. |
| Competitor providers buying cheap jobs to downrate | a rater that is an active registered provider gets weight 0 (recorded as `ignored`). Fresh-wallet competitors get the same 1/3 weight + caps as above. | A competitor can use a non-provider wallet, or deactivate before rating; that is then the sybil case (costly, small weight). |
| Farming diversity with sham providers | diversity only counts providers with stake ≥ `diversityMinStake` (1 USDC default) | **Testnet deploy uses 0** because no testnet provider is staked, so diversity is farmable on testnet. |

## Testnet deployment

- QualityRatings `0x7910aACfE6E375529f62781f66797a6Cc12721A3`, deploy tx `0x7af067682893dd846410ab49c1904ad7c33108f49295c02ed26a5c6d32fa44fb` (in `networks/base-sepolia/chain.json`).
- Testnet params: minRated 0.0002, maxPerJob 0.0006, maxPerBuyer 0.0015 USDC, diversityMinStake 0, window 7 days. These are scaled to the tiny testnet job prices; the defaults are 0.01 / 5 / 20 / 1 USDC and a 30-day window.
- New CLI: `cod deploy-ratings [--testnet] [--min-rated --max-per-job --max-per-buyer --diversity-stake --window-days]`.

## Test round (tr2 namespaces)

Setup:
- **P1** is the honest provider (ask 1.0× reference). **P3** is the low-quality provider (ask 0.8×, cheaper); its LM Studio was patched to answer `"asdf qwer zxcv"`.
- P2 and P4 ask 3× (not competitive).
- Buyers: **B1** and **B2** (different homes/networks). **S1** is a sybil wallet in P3's network, funded by P3. **P4** is a registered competitor provider. **C1** is a fresh competitor wallet. S1, P4 and C1 have 0 ETH, so they rated gaslessly.
- The harness judged each result (junk → 1★, real answer → 5★). Request: llm_chat, max_tokens 256 (reference price 0.000602 USDC). Testnet prior: 3.5★ × 0.0006 weight.

| # | Scenario | Expected | Result | |
|---|---|---|---|---|
| R1 | Both unrated; B1 bids | cheaper P3 wins | P3 (job 44), junk → 1★, weight 0.00016 (1/3, new buyer) → P3 2.97★ | PASS |
| R3/R4 | B2, B1 bid again | P3 still cheaper after 1–2 bad ratings | P3 (45, 46) → 1★ each → P3 2.39★ | PASS |
| R5/R6 | B1, B2 direct jobs to P1 | ratings weighted 2/3 (each buyer rated one other provider) | jobs 47, 48 → 5★, weight 0.0004 each → P1 4.36★ | PASS |
| R7 | B1 bids: ranking shift | P1 wins despite higher ask | P1 (job 49): eff 0.000698 (P1) vs 0.000797 (P3) | PASS |
| R8 | B2 min 4★ (soft), P1 temporarily asks 3× so only P3 accepts | P3 still used (never a hard block), `meetsMin:false` | P3 used (job 50), meetsMin false | PASS |
| R9 | same, `strict:true` | unfilled, reason given, nothing locked | unfilled: "quality 2.07 < min 4 (strict)" | PASS |
| R10 | B1 blocklists P1 | P1 dropped as `blocklisted`, P3 used; unblock restores | job 51 to P3, dropped P1 "blocklisted"; unblocked | PASS |
| R11 | market_stats / discover show quality | scores, rankFactor, blocked flags | P1 4.5★ ×1.125, P3 1.87★ ×1.783, unrated 3.5★ ×1.375 | PASS |
| Dash | starter `/api/state` + index.html | ratings card, per-peer quality | ratings {last24h 15, counted 14, ignored 1, avg 3.69}; P1 4.47★, P3 2.36★ | PASS |
| A1 | Rate a Committed (unreleased) job (52) | refused | client `not_paid`; contract `job not paid` | PASS |
| A2 | Rate Refunded job 24 / Slashed-or-resolved job 35 | refused | client `not_paid` ("job is Refunded"); contract `job not paid` ×2 | PASS |
| A3 | B1 rates B2's job 48 | refused | client `not_buyer`; contract `not buyer` | PASS |
| A4 | Double rating job 47 | refused | client `already_rated`; contract `already rated` | PASS |
| A5 | Job 52 after release | can now be rated | 5★ weight 0.0004 | PASS |
| A6 | Sybil S1 (funded by P3) buys 2 jobs from P3, rates 5★ ×2 (gasless) | small weight, ranking unchanged | weight 0.00016 each (1/3); P3 1.87 → 2.36★; next bid (R13, job 55) still went to P1 | PASS |
| A7 | Competitor P4 (active provider) buys from P1, rates 1★ (gasless) | counted 0 | job 56: weight 0, `counted:false`, ignored 1; P1 unchanged 4.65★ | PASS |
| A8 | Fresh competitor C1 buys from P1, rates 1★ | small 1/3 weight, ranking unchanged | job 57: weight 0.0002; P1 4.65 → 4.39★; next bid (R14, job 58) still P1 | PASS |
| F | forge `Ratings.t.sol` (7 tests: weights, caps, diversity, window, dust, competitor, rateWithSig replay) | pass | 49/49 forge | PASS |
| U | node `npm test` on box | pass | 51/51 (and 7 pass / 4 skipped with Foundry hidden) | PASS |

All 15 jobs (44–58) ended `Paid`; nothing is left open. The leftover USDC in S1, C1 and P4 was swept back to P3/P2.

Spend (test USDC, moved between test wallets): 7 × 0.000482 to P3 + 8 × 0.000602 to P1 ≈ 0.0082, of which about 0.00016 was the 2% tip. ETH: the QualityRatings deploy from the deployer, plus about 12 direct rating txs by B1/B2 (each about 0.000002 ETH). The gasless ratings were paid by the relayer.

Selected tx hashes:
- Ratings: R1 `0x75151de0…2cfa43`, R5 `0xa6a6292a…09c4d`, R7 `0xbeb32084…8f47e`, sybil `0x23a96f8e…fcf7` / `0x53d19cb6…409`, P4 competitor (ignored) `0xfae3bead…42b1`, C1 `0x48b475dd…4489`.
- Release of job 52: `0xe311fe49…fb6c`.
- The full list is in the harness log (`tr2/rating-results.md`).

## Also in these commits

- **Result size limit:** `maxResultBytes` is per buyer (`COD_MAX_RESULT_BYTES`, node.json `maxResultBytes`, or run_job `max_result_mb`). The default was raised from 12 MB to 256 MiB, now that chunked delivery exists. An oversized result is refused *before* download (`result_too_large`); the job stays Committed and can be fetched with a bigger limit via `job_fetch`. hub/pricing.json (legacy HTTP hub) still says 12 MB.
- **Windows tests:**
  - os.tmpdir() instead of /tmp (mcp, p2p-net).
  - The 0600 key-file mode check is skipped on win32.
  - Foundry/anvil tests skip with a reason when anvil(.exe) isn't found (FOUNDRY_BIN, ~/.foundry/bin, PATH), instead of hanging on ENOENT.

## Open items

- Testnet `diversityMinStake` is 0 (nobody is staked), so diversity is farmable on testnet; mainnet default is 1 USDC.
- Sybil boosting is made costly (real payments + tip + gas + 1/3 weight + per-buyer cap + prior), not impossible.
- A competitor can rate from a non-provider wallet, or deactivate first; that gets the same small weight as any fresh wallet.
- Notes are stored only as a hash on-chain; there is no text-review distribution yet.
- From earlier rounds: verifier fee event mismatch, starter RSS growth under fuzz, DCUtR not upgrading relayed connections.
