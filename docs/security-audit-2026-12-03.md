# Security review — 2026-12-03 (app, agent wallet, LLM/MCP prompts, contracts)

> **Not a substitute for a professional audit.** This is an internal review done by Grok Bot with
> code reading, targeted exploit tests, Slither and forge fuzzing. It finds bugs; it cannot prove
> their absence. Before mainnet funds of any size, get an independent audit of the contracts and
> of the wallet/MCP trust model.

It follows `docs/security-audit.md` (C1–C7, H1–H12, M1–M3, L1–L3, all fixed). Every fix below has
a test that fails on the old code (`EXPLOIT:` messages) and its own commit. Base: `1d13588`.

## Findings

| # | Sev | Area | Finding | Status | Commit |
|---|---|---|---|---|---|
| A1 | High | Node / disputes | A provider kept committed results only in memory. After a restart it could not reveal evidence, so every open dispute was lost ("availability" verdict, seen live in the tr2 round), and committed jobs were never finalized. | Fixed: results saved 0600 (tmp+rename) before the commit, reloaded at start (8-day TTL); reveal/fetch read them back | 8009e3e |
| A2 | High (dep) | Node deps | `ws` < 8.23.1 through ethers 6.17 (GHSA-37g9-w4hg-h9qr, DoS). | Fixed: `overrides.ws ^8.23.1`; `npm audit` clean (node and root) | 200a2c4 |
| A3 | Medium | Disputes | A verifier restart lost its pending draws (only new blocks were scanned) and the buyer sent evidence only once. | Fixed: start-up scan reaches one verify window back (max 50k blocks); the buyer re-sends evidence (at most once a minute) while `challenge_status` is pending | 8009e3e |
| W1 | Medium | Wallet | Daily spend cap bypass: `job_status`/`challenge_status` re-reads of a resolved job and the batch settler called `recordRefund` again each time, and a provider-reported session refund was trusted, winding today's spend back to 0. | Fixed: refunds are keyed (`dispute:`/`refund:`/`session:` + id) and count once; session refunds capped at hold − claimed | 6770555 |
| P1 | Medium | LLM / MCP | Prompt injection: job results, provider names/offers, remote error text and container output flow into the buying agent's context with nothing marking them as peer-written. | Fixed: outputs of peer-data tools carry `_untrusted`, the server `instructions` forbid acting on instructions in them and list the owner-only tools; offer names stripped of control/bidi characters, max 64 chars | 3cbae18 |
| W2 | Medium | Wallet | No limit on owner-passphrase guesses: an injected agent could brute-force the passphrase through `export_key` / `set_payout_address` calls. Also `policy()` dropped unknown fields, so any spend wiped such state. | Fixed: 5 wrong passphrases in 15 min lock owner actions for 15 min (persisted); `policy()` keeps all fields. `export_key` over MCP **kept by decision** (see below) | 3cbae18 |
| P2 | Medium | MCP text | `challenge_job` said "you get the price back"; against an unstaked provider the verifier fee comes out of the escrowed price (a small job's price can go entirely to the verifier). | Fixed: description states it | 3cbae18 |
| W3 | Medium | Wallet (Windows) | Modes 0600/0700 are ignored on Windows. A node home on a data drive (G:\) inherits "Authenticated Users: Modify": keystore, unlock file, exported keys, libp2p key, results readable by any local account. | Fixed: `acl.js` runs `icacls /inheritance:r` granting only the user + SYSTEM on node home, wallet home, peer-key dir and exports (best effort; real-icacls test runs on win32 only) | 8f87c29 |
| J1 | Medium | Judging | Trigram cosine ignores length: a 22% truncation (0.52) and self-repetition (0.99) passed as correct LLM answers. | Fixed: text must be 0.25×–4× the verifier's length when that is ≥ 80 chars | 14b52c5 |
| C1 | Medium | Contracts | Verifier draw manipulation: Registry `_sync` swap-removed leavers. After the seed block is public, a pool member could deactivate/unstake before `assignVerifier`, moving the last verifier into its own slot and shrinking the pool, changing which wallet sits at the sampled indices. | Fixed: stable slots (leaving = tombstone, re-join reuses the slot with a fresh clock); `prune()` compacts only when the escrow has no pending draw or the newest seed is > 256 blocks old. Forge exploit + rejoin + fuzz tests. **Testnet redeployed** | 5d1920d, c74f0d7 |
| D1 | Medium | Contracts / disputes | Against an unstaked provider the verifier fee came out of the escrowed price: on small jobs the buyer won a dispute and still lost the price, and the verifier was underpaid. | Fixed by decision: **disputes need a provider deposit** (see below). Escrow marks a job disputable only if the provider's stake covers `disputeStakeFor`; `challenge` refuses other jobs. Node: disputable by default; buyers skip, providers decline. **Testnet redeployed** | 6dc92c8, fb2f615, c7f09f9 |
| D2 | Medium | Contracts / owner | `setVerifierParams` had no lower bound: stake 0 opens the verifier pool to free Sybils. | Fixed: hard floor `MIN_VERIFIER_STAKE` = 0.005 USDC | 6dc92c8 |
| L1 | Low | p2p | Handler errors were returned to remote peers verbatim (up to 500 chars): RPC URLs with API keys, local paths/user names. | Fixed: URLs, paths, key-sized hex scrubbed, max 300 chars | 7f1d262 |
| L2 | Low | Relayer | Daily gas budget (0.02 ETH) is in memory and resets on restart; the global rate limit lets one busy peer set slow others (DoS, not theft). staticCall-before-send and the op whitelist hold. | Documented | — |
| L3 | Low | Node | Result/batch stores and the gossip offer map grow without bound (memory only, ids are validated, no path traversal). | Documented | — |
| L4 | Low | Buyer | Default max price follows gossip offers; bounded by the wallet caps. | Documented | — |
| L5 | Low | Contracts | peerId is first-come in the registry (squatting a peer id blocks its owner from registering it; peers are authenticated by libp2p, so no impersonation). | Documented | — |
| L6 | Low | Contracts | Reputation can be farmed by wash trading (self-dealing jobs pay only the tip). QualityRatings rates only `Paid` jobs, so resolved disputes are never rated. | Documented (known, prior audit) | — |
| L7 | Low | Contracts | USDC blacklist: a blacklisted provider/verifier/tipRecipient makes payouts revert; `tipRecipient` is changeable, a blacklisted provider's own jobs stay stuck until refund paths apply. | Documented | — |
| L8 | Low | Contracts | Randomness is the blockhash of the challenge block (L2 sequencer can bias it); frozen `poolN`, 32 independent samples. | Documented (known) | — |
| I1 | Info | Dashboard | Binds 127.0.0.1, GET-only, Host-header check (DNS rebinding), CSP, `textContent` rendering: no CSRF/XSS found. | Sound | — |
| I2 | Info | Worker | Job-type whitelist, exact-match placeholders, loopback-only backend URLs, `llm_chat` has no tools: LM Studio config/API key/files not reachable from a job. | Sound | — |
| I3 | Info | Signatures | EIP-712 domains recompute on chain-id change; `sigNonces` per signer; commit/release/verdict single-use by status; permit wrapped in try/catch; low-s enforced. Cross-chain/contract replay tests pass. | Sound | — |
| I4 | Info | Tip | `tipOf` rounds up, bounds 50–1000 bps, snapshotted per job/session; no path pays a provider without the tip. | Sound | — |
| I5 | Info | Slither | 280 results, 22 detectors. Reviewed: reentrancy-* (all entry points `nonReentrant`, callees are the trusted token/registry/reputation), weak-prng (by design, L8), divide-before-multiply in `bondFor` (intentional: base then multiplier), strict equality on bit tests, timestamp use. No new issue. Raw output in `cod-work/tr2/slither-2026-12-03.txt` (box). | Triaged | — |

Tests: forge 53/53 (pool exploit/rejoin/fuzz, deposit rule, both floors; escrow solvency fuzz covers disputable and non-disputable jobs); node 73 pass / 1 skipped (Windows-only ACL test); root 26/26; decentralized demo 81 checks.

## Decisions (Darren, 2026-12-03)

### 1. `export_key` over MCP: kept

`export_key` stays available to the agent over MCP, gated as it is now: it needs the owner passphrase,
and 5 wrong passphrases in 15 minutes lock **all** owner actions (export_key, set_payout_address,
raising caps) for 15 minutes; the counter is persisted in `wallet-policy.json` and is not reset by
other policy writes. The key is written to an owner-only file under the node home (`exports/`, 0600
on POSIX, user + SYSTEM ACL on Windows) and is never returned in the tool output. The residual risk
(the passphrase passes through the LLM context when the owner types it into a tool call) is accepted.

### 2. Disputes need a provider deposit

Before: `_providerLoses` took the verifier fee (50% of the bond; bond = max(10% of price, 0.01 USDC))
from the provider's stake, and from the escrowed price when there was none. For a 0.001 USDC job the
buyer won and still lost the price; the verifier got 0.001 instead of 0.005.

Now (`JobEscrow`):
- `disputeStakeFor(buyer, amount)` = max(`providerDisputeStake`, verifier fee of the buyer's current bond).
- At `createJob`, `disputable[id] = registry.stakeOf(provider) >= disputeStakeFor(...)`, emitted as
  `JobDisputable(id, disputable, providerStake, required)`.
- `challenge` reverts `provider has no deposit: job not disputable` for other jobs.
- Jobs to providers without a deposit **still work**: pay on release/finalize, refund on no-commit.
  They just can never be challenged (no recourse for a bad or withheld result), which is why the
  node does not hire them unless asked to.
- `providerDisputeStake`: default 1 USDC, owner-settable with `setProviderDisputeStake`, floor
  0.005 USDC (`MIN_PROVIDER_DISPUTE_STAKE`). Testnet: 0.005.
- The fallback "fee from escrow" path stays only for the rare case where the deposit shrank after the
  job was created (another slash, or a higher bond multiplier at challenge time). Unstaking does not
  dodge it: slashes also take unbonding stake.
- One deposit backs all of a provider's open jobs (it is not reserved per job). A provider with many
  simultaneous losing disputes can run out; the repeat-offender rule and reputation are the backstop.

Node:
- `run_job` / `run_batch` take `disputable` (default **true**; `COD_DISPUTABLE_DEFAULT=0` flips the
  default). Disputable bids carry `disputable: true`; the buyer drops accepts from providers whose
  on-chain stake is below `disputeStakeFor`, and also checks a directly chosen peer.
- Providers decline disputable bids they cannot back (and log once per 10 min how to stake);
  hosting sessions are unaffected (vouchers, no verifier).
- `challenge_job` on a non-disputable job returns `not_disputable` before any bond is reserved.
- Results include `disputable` from the `JobDisputable` event.

**Behaviour change:** a provider with no deposit (or below the requirement) gets no jobs from default
buyers. To keep earning from them it must stake: `cod-node worker --stake USD` or
`start-earning --stake USD` (testnet: ≥ 0.005 test USDC; mainnet default 1 USDC, more for big jobs
since the requirement grows with the bond).

### 3. Verifier deposit floor

`ProviderRegistry.MIN_VERIFIER_STAKE = 5000` (0.005 USDC); `setVerifierParams` reverts
`verifier stake floor` below it. Why this value: stake 0 makes pool membership free (unbounded
Sybils), and any non-zero floor forces a locked, slashable deposit per Sybil; 0.005 is the smallest
value already in use (testnet) and equals the verifier fee of the minimum bond, so a verifier always
has at least one fee's worth at stake. The mainnet default stays 5 USDC; the floor only limits how low
the owner can go.

## Owner powers (Registry, Escrow, Reputation)

Ownership is two-step (`transferOwnership` + `acceptOwnership`). On mainnet the owner will be a 2-of-3 Safe (`docs/multisig.md`).

| Function | Bounds | Effect / risk |
|---|---|---|
| `JobEscrow.setTip(recipient, bps)` | 50–1000 bps, recipient ≠ 0 | Snapshotted per job/session: never retroactive. |
| `JobEscrow.setWindows(dispute, verify, claim, cooldown)` | dispute 5 min–7 d, verify 5 min–7 d, claim 1 h–7 d, cooldown ≤ 7 d | **Dispute window is retroactive** (read at challenge/finalize time against `committedAt`): shortening it can close open windows. Verify deadlines are fixed at assignment. |
| `JobEscrow.setChallengeParams(bondBps, bondMin, shareBps, attempts, repeat)` | bondBps ≤ 50%, share ≤ 100%, attempts 1–5 | `bondMin` is unbounded: a huge value prices every buyer out of challenging. |
| `JobEscrow.setArbiter(a)` | none | The arbiter can rule on **any** challenged job and collects the verifier share. Setting it to the owner = owner decides disputes. Default 0 (off). |
| `ProviderRegistry.setParams(minStake, unbonding, slasher)` | unbonding 1–60 d; slasher set once | Raising `minStake` deactivates every provider below it (no new jobs). |
| `ProviderRegistry.setVerifierParams(stake, minAge)` | minAge ≤ 30 d; stake ≥ 0.005 USDC (floor) | Low values make sybil verifiers cheap; members are re-evaluated lazily (`syncVerifier`). |
| `JobEscrow.setProviderDisputeStake(s)` | s ≥ 0.005 USDC (floor) | Raising it makes new jobs to smaller-deposit providers non-disputable; existing jobs keep their snapshot. |
| `Reputation.setWriter(w)` | set once | Fixed to the escrow. |
| `JobEscrow.setLimits(maxJob, maxSessionHold, maxEscrowBalance)` | all > 0, balance ≥ each | Launch caps (50 / 50 / 10,000 USDC). Gate only new jobs and sessions; payouts, refunds and bonds are never limited. Lowering them can't trap funds. |
| `ProviderRegistry.setMaxStake(m)` | ≥ verifier stake and ≥ minStake | Cap per wallet (100 USDC) on register/addStake; existing stakes are untouched. |
| `JobEscrow/ProviderRegistry.setPauser(p)`, `setPaused(b)` | the pauser can only pause | Pause blocks new jobs/sessions (escrow) and register/addStake (registry). Release, refund, disputes, unstake, withdraw and slash keep working. Only the owner unpauses. |

Nobody (owner included) can move escrowed funds or stakes except through the job/slash rules above.

## Residual risks (unchanged or partly mitigated)

- **Escrow cap griefing.** `maxEscrowBalance` counts the escrow's USDC balance, so anyone can transfer
  USDC straight to the escrow to use up the room (it costs them that USDC, which is lost to them). Fix: the
  Safe raises the cap. Accepted for launch.
- **Not professionally audited.** The launch caps bound the loss from an unknown contract bug to what's in
  escrow (≤ 10,000 USDC) plus stakes (≤ 100 USDC per wallet).

- **Agent trust on the owner's machine.** The owner passphrase still passes through the LLM's
  context when the owner types it into a tool call, and any process running as the same user can
  edit `wallet-policy.json` / read the keystore unlock. The lockout and the untrusted labels raise
  the bar; they do not make a compromised agent safe. Recommended: run the node as a separate OS
  user and confirm owner actions out of band (dashboard button / OS prompt). `export_key` over MCP
  stays enabled by decision (above).
- Verifier collusion/sybils (bounded by the verifier deposit and minimum age), L2 blockhash
  randomness, heuristic judging (thresholds below), buyer sybils, no-show providers, sandbox escape,
  gossip asks not checked against the registry, DPAPI only tested on the PC.
- Judging thresholds: text cosine ≥ 0.5 (≥ 0.3 when temperature > 0), length 0.25×–4×; images
  dHash ≤ 10/64 and colour ≤ 24. A provider running a different model of similar quality can pass
  (false negative) unless the job pins `model` (checked against the result's model field, which the
  provider reports itself).

## Testnet redeploys (Base Sepolia only; mainnet untouched)

1. 2026-12-03 01:23 CST (block 66803526), for C1: registry `0xa65D215f99498fe16B9912E699BCEdad906Fc279`,
   escrow `0x013bb9a8595F2fB77A6CC1c64F3b4797aC3091b2`. **Deprecated.**
2. 2026-12-03 08:07 CST (block 66924715, 0.00062 ETH), for D1/D2 (**deprecated** by set 3):
   registry `0xaBb63e68767651d1666604Ab33E77Edc179eAdB4`, reputation
   `0x922D4c44e8F86A6f015ab270bAE2d6C2e1be7b6b`, escrow `0x798Ba9110FE7B01A300B90451f9E7711FB52dFda`,
   ratings `0x2CdEeD018125165Ef4A7E9CeDe6577A118FAF0eA`. Verifier deposit 0.005 / age 0, provider
   dispute deposit 0.005. Verifier VA and test provider P1 staked 0.005 each; P2 registered without one.
   VA's stakes on both older registries are unbonding (7 days).

Live sanity check (08:08–08:12 CST): buyer B1 → staked P1 job #1 `JobDisputable(true, 5000, 5000)`,
→ unstaked P2 job #2 `JobDisputable(false, 0, 5000)`; after both committed, a simulated `challenge`
on #2 reverts `provider has no deposit: job not disputable`, on P1's job #3 it simulates fine (not
sent, no bond spent). All three jobs released. The node's `canDispute` against the live chain says
P1 yes, P2 no. `networks/base-sepolia/chain.json` lists the older sets as deprecated.

3. 2026-12-03 09:45 CST (block 66954191, 0.00025 ETH), launch limits and pause (**deprecated** by set 4):
   registry `0x2a36ac98dAd82d43AF3b2f3751958Ce558206C4a`, reputation `0x3bc8Ee5771269CC31577Db0B47987693a5885a9d`, escrow `0xF0aE6fb1eeB86d9b6Fa19Cf74ccD7DD03d5d30b4`, ratings `0xBb1961916d1A1ee7b3C6c8353490874C973fCB1a`.
   Same testnet values plus the default limits 50/50/10,000/100 USDC. VA and P1 re-staked 0.005 each and
   requested unstake on set 2; P2 registered without a deposit.
   Live sanity check (09:47–09:49 CST): a 50.000001 USDC job is refused ("above launch limit"); B1 → P1
   job #1 disputable and released; B1 → P2 job #2 not disputable, released; the owner paused (a new job is
   refused "paused") and unpaused. The node's `canDispute` says P1 yes, P2 no.

4. 2026-12-03 10:44 CST (block 66971931, 0.00059 ETH), outside audit #9 (**current**): registry
   `0xDFfcE49fBFA9EdA323ef4B5a9f048edb4AbF6af2`, reputation `0xb7017aD3b180B8f8a8135Ff4AD483F1d1bD9c1F3`,
   escrow `0xE86779cC6c5Da41976d1F6c571B45eF7c98c5045`, ratings `0x7099b5B6D6D54b3b21F990Cba9d8AA682938A345`.
   Same testnet values and limits as set 3. Set 3 is **deprecated**. VA got 0.005 test USDC from P3 and P1
   0.004355 from B1 (their set-3 stakes are unbonding for 7 days); both re-staked 0.005 and requested unstake
   on set 3; P2 registered without a deposit.
   Live sanity check (10:47–10:49 CST): `verifierCount(LLM bit) = 2`, `verifierAvailable(LLM, B1, P1) = true`
   (VA can verify), `verifierAvailable(bit 1, B1, VA) = false` (VA is the only one with that bit); a
   50.000001 USDC job is refused ("above launch limit"); B1 → P1 job #1 disputable and released; B1 → P2
   job #2 not disputable (left open; its 0.0001 test USDC refunds to B1 after the deadline); the owner paused
   (a new job is refused "paused") and unpaused.

## Outside audit (2026-12-03)

An outside report listed 11 findings plus a stale-build issue. Each one was checked against `b15e735`
(the commit current when the report arrived). Every numbered finding was **real at b15e735**: the
regression test named for it fails on b15e735's code and passes now. Commits: `878db92` (#1 #2 #11),
`98c9094` (#3), `07d4f93` (#4 #5 #10), `679d40b` (#6), `5cc0ab0` (#7 #8), `87a61b9` (#9), `6bbe144`
(testnet set 4).

| # | Finding | Status | Change | Tests |
|---|---|---|---|---|
| 1 | Hub billing: a non-boolean `spend_enabled` re-enabled spending without the passphrase | **Fixed** | `setCaps` accepts only `true`/`false` (400 otherwise); caps must be finite non-negative numbers; the stored value is the same boolean that was authorized | `test/hub.test.cjs` "audit #1: a non-boolean spend_enabled …" |
| 2 | Hub parsed the URL before its error handler: `//[` crashed the process | **Fixed** | URL parsed inside the handler (400 "Bad request target"), handler promise caught, `clientError` handler, process guards (log, keep running); same for the node dashboard | `test/hub.test.cjs` "audit #2: a malformed request target (//[) gets 400 and the hub process keeps running" (real hub process, raw socket) |
| 3 | Decentralized jobs ignored max concurrency, daily job count, active hours and idle-only | **Fixed** | Shared `AdmissionGate` (`worker/lib/admission.cjs`): pause, hours, daily jobs / GPU minutes (persisted, counted together with the hub daemon), max concurrent, idle-only; atomic slot reservation; bids are not accepted while the gate is closed; dispute re-runs are gated too | `node/test/audit-outside.test.js` "audit #3: decentralized jobs respect maxConcurrentJobs …", "audit #3: … daily job count, active hours, pause and idle-only", "audit #3: the gate reserves atomically …" |
| 4 | Hosting capacity race (parallel starts all passed the limit check) | **Fixed** | The session is reserved (pending entry) before any `await`; released when the start fails | `test/hosting.test.cjs` "audit #4: concurrent hosting starts can't exceed …", "audit #4: a failed start releases its reservation" |
| 5 | `/work` volume had no size quota | **Fixed (partial: live Docker untested)** | `COD_HOSTING_DISK=loop` (default): sparse ext4 image, loop-mounted volume, size checked with `df` inside the container, session refused if not enforced; `tmpfs` mode counts the disk toward RAM | `test/hosting.test.cjs` "audit #5: /work is a size-capped loop-mounted ext4 volume …", "audit #5: refuses the session when the quota can't be enforced …", "audit #5: tmpfs mode caps /work in RAM …" (fake `docker` binary: the box has no Docker, and Docker on Darren's PC was not touched) |
| 6 | Relayer paid the permit before simulating the registration, and never counted it in the daily gas budget | **Fixed** | Everything `registerWithSig` checks is validated first (signature, nonce, expiry, paused, peerId/meta, peer owner, stake bounds, USDC balance, permit `staticCall`); the estimated cost of every tx is reserved before sending; permits, reverted and lost txs are all charged | `node/test/audit-outside.test.js` "audit #6: a correctly signed but doomed registration never makes the relayer pay for a permit", "audit #6: permits and failed txs are charged …", "audit #6: cost is reserved before sending …" |
| 7 | Bids, fills and book snapshots broadcast the full job args (prompts) | **Fixed** | Bids carry only the priced public parameters (`price`: size, steps, max_tokens, input length, model, …); providers price from those and sign them back in the accept; the prompt / messages / files go only to the chosen provider in the run request; fills carry the provider-signed accept, never args; books drop arg-carrying bids and fills | `node/test/audit-outside.test.js` "audit #7: bids, fills and book snapshots never carry the job's prompt / args" |
| 8 | Fill verification: dedupe on the raw id (1/01/001), refunded escrows accepted, sender's reference price trusted | **Fixed (partial)** | Canonical escrow key (`j<id>` / `s<id>`), refunded / empty escrows rejected, reference price recomputed from the provider-signed price params (accept signature, wallet, bid id and amount must match the escrow). Still open: a fill verified while its escrow was Funded is not re-checked if it is refunded later, and a buyer trading with its own provider wallet can still create real (paid, tipped) fills | `node/test/audit-outside.test.js` "audit #8: fill verification: canonical escrow ids, no refunded escrows, reference price from the provider-signed accept" |
| 9 | Disputes: buyer didn't check that a verifier exists; contract assumed one beyond 256 pool slots; an empty draw split 50/50 without a verdict | **Fixed (contract; testnet set 4 above)** | Registry `verifierCount(bit)` / `inPoolFor`; escrow `verifierAvailable(capBit, buyer, provider)`, exact over 256 slots and by count beyond (minus the parties and the members seen in the scan); an empty draw is re-drawn, then withdrawn (provider paid, bond back), never split; the buyer only counts a provider as disputable when a third-party verifier exists. The demo now hires the sole image provider with `disputable: false` | forge `test_audit9_large_pool_without_a_capable_verifier_refuses_the_challenge`, `test_audit9_verifier_beyond_256_counts_and_empty_draw_is_withdrawn_not_split`, `test_audit9_verifier_count_tracks_the_pool`; `node/test/audit-outside.test.js` "audit #9: a buyer only treats a provider as disputable if …" |
| 10 | Hosting containers survived a worker crash (`sleep infinity`, in-memory deadlines, no reconcile) | **Fixed (partial: live Docker untested)** | `sleep <lease + 120 s>` with a `cod.expires` label and `--stop-timeout 5`; leases persisted in `hosting-leases.json`; `reconcile()` at start adopts valid leases and wipes expired, unknown and orphan-volume ones | `test/hosting.test.cjs` "audit #10: containers expire on their own, leases persist, and a restarted worker adopts or wipes leftovers" |
| 11 | `run_job` with `wait_sec: 0`: a later failure was an unhandled rejection (process crash) | **Fixed** | `waitFor` always attaches a rejection handler; `mcp` / `start-earning` log unhandled rejections instead of exiting | `node/test/audit-outside.test.js` "audit #11: run_job with wait_sec 0 … does not crash the process" |
| — | Stale `contracts/artifacts` build used for ABI/bytecode | **Already fixed** in `b15e735` (a build whose ABI differs from `node/abi` is ignored; deploying needs a fresh `forge build`) | — | `node/test/units.test.js` "committed ABIs (node/abi) match the forge build, so a fresh clone runs without Foundry" |

Notes:
* #3: the hub daemon and the decentralized node each enforce concurrency in their own process; only the
  daily counters are shared (via `admission-state.json`), so running both at once can run one job per
  process at the same time.
* #7: the public price params are bounded and validated (`priceRef`); a field that is not public is
  refused, so nothing private can be smuggled in a bid. Updated nodes ignore older peers' bids and fills
  that carry `args`, so all nodes on a network should update together.
* #9: members still inside `verifierMinAge` count toward the beyond-256 estimate; if that lets a challenge
  through with nobody drawable, the outcome is neutral (re-draw, then withdrawn) rather than a 50/50 split.

## External review: contract proofs of concept (2026-12-03)

Darren received five proof-of-concept Foundry tests. They are kept verbatim in
`docs/audits/2026-12-03-AuditPoC.t.sol`, outside `contracts/test` because one of them no longer compiles
against the fixed `createJobWithSig`. Each PoC passes while its weakness is present.

| # | Finding | Before (745809c) | After | Fix | Regression tests (`contracts/test/AuditRegression.t.sol`) |
|---|---|---|---|---|---|
| F-1 | The dispute deposit was checked only at `createJob`. A provider could unstake during a 30-day job, so the buyer paid the verifier fee out of its own escrow | PoC **passes** (live) | PoC fails | The registry gets `locked` and `freeStake`. Each disputable job locks its deposit in the registry until the job ends, through every ending path (`_end`). `requestUnstake` can't go below the locked amount. A job is disputable only if **free** stake covers the deposit, so one deposit can't back several jobs. A losing provider's fee comes from its locked deposit. Only a fee above it, which happens when the buyer's own bond multiplier grew, comes from the buyer's bond, never from the escrowed amount. The repeat-offender slash takes only free stake | `test_fix_F1_deposit_locked_until_job_ends`, `test_fix_F1_one_deposit_is_not_reused_across_jobs` |
| F-2 | Verifier availability was checked only at challenge time. A provider that controlled the verifiers switched them off after committing, then collected | PoC **passes** | PoC fails | Hire-time snapshot: a job is disputable only if `minDisputeVerifiers` third-party verifiers (default **2**) are eligible when it is created. If none can judge at challenge time, or every draw comes up empty, the **buyer is refunded** (amount plus bond) and the provider is neither paid nor slashed. This is resolution `5` (`no_verifier_refund`). The old behavior was "withdrawn, provider paid" | `test_fix_F2_verifiers_switched_off_after_commit_refund_buyer`, `test_fix_F2_verifiers_leave_before_the_draw_refund_buyer`, `test_fix_F2_single_verifier_job_is_not_disputable`; updated `test_audit9_verifier_beyond_256_counts_and_empty_draw_refunds_buyer` |
| F-3 | A false verdict was never slashed: a buyer-controlled verifier could rule against an honest provider for free | PoC **passes** | PoC fails | **Verifier cover plus appeal.** A verifier must have free stake of at least the job's cover (amount + 2 × challenge bond) to be drawn, and that cover is locked when it is drawn. The verdict settles the job immediately, but for `appealWindow` (default 1 h) the losing side can appeal in the new **`VerdictAppeals`** contract by posting the challenge bond again. A second verifier is drawn the same way (never the first verifier or either party), and its verdict is final. If it overturns the first, the first verifier's cover is **slashed to the appellant**. If it upholds, the appellant's bond pays the second verifier's fee and the rest goes to the first verifier. When nobody is drawn or nobody answers, the appeal lapses and the bond is returned. After the window, anyone calls `release(id)` to unlock the cover. A verifier that times out gets its cover back. In the test, lying costs the buyer + verifier coalition 1 USDC; an honest verdict would have earned it 1 USDC | `test_fix_F3_sole_underfunded_sybil_cannot_judge`, `test_fix_F3_false_verdict_overturned_on_appeal_slashes_cover`, `test_fix_F3_upheld_appeal_costs_the_appellant`, `test_fix_F3_appeal_window_and_release`, `test_fix_F3_timeout_unlocks_cover` |
| F-5 | A session's `claimWindow` was read at claim time, so the owner shortening it let a buyer reclaim an earned hold | PoC **passes** | PoC fails | Windows are snapshotted when a job or session is created: `terms(id)` (dispute, verify and appeal windows) and `sessionClaimWindow(id)`. `setWindows` affects only new jobs and sessions | `test_fix_F5_claim_window_snapshotted_per_session`, `test_fix_F5_job_windows_snapshotted` |
| F-6 | All signed buyer requests shared one sequential nonce with no cancel. A withheld request blocked every later one | PoC **passes** | PoC fails (with one change: the new `nonce` argument) | **Unordered nonces**: `createJobWithSig` / `openSessionWithSig` take a `nonce` (any unused value; the node uses a random 128-bit one), tracked in `nonceUsed(buyer, nonce)`. `cancelNonce(n)` and gasless `cancelNonceWithSig(buyer, n, sig)` (EIP-712 `CancelNonce(address buyer,uint256 nonce)`) void a request. The relayer relays `cancelNonceWithSig` | `test_fix_F6_withheld_request_blocks_nothing_and_can_be_cancelled` |

How "before" and "after" were measured: on 745809c, all 5 PoCs pass unmodified. On the fixed code the
PoC file was run with one change, `uint256(1)` added as the nonce argument in F-6. All 5 fail, both with
`AttackTest`'s setting of 1 verifier and with the production default of 2. F-1's PoC now stops early,
at "job should start disputable", because its 5 USDC verifier can't cover a 50 USDC job. The deposit lock
itself is covered by the regression test.

### What changed

* **ABI changes**
  * `createJobWithSig(..., capBit, nonce, expiry, ...)`
  * `openSessionWithSig(..., specHash, nonce, expiry, ...)`
  * `sigNonces` was removed from the escrow.
  * New in the escrow: `terms`, `verdicts`, `sessionClaimWindow`, `nonceUsed`, `cancelNonce`, `cancelNonceWithSig`, `appealWindow`, `minDisputeVerifiers`, `setDisputeParams(appealWindow, minVerifiers)` (bounds 5 min to 7 days, 1 to 5).
  * New in the registry: `locked`, `freeStake`, `lock`, `unlock`, `hasVerifiers`, `drawVerifier`, `appeals`, `setAppeals` (set once).
  * `canPrune` now also waits for pending appeal draws.
  * `DRAW_SAMPLES` moved into the registry.
* **Contract size**
  * JobEscrow is 24,376 bytes, against the 24,576-byte EIP-170 limit.
  * To make room, the verifier search and draw moved into the registry, the appeal process went into its own contract, and repeated transfer and tip code was factored out.
  * There are only about 200 bytes left for future escrow changes.
* **Deploys**
  * `deployAll` deploys `VerdictAppeals` and calls `registry.setAppeals`. Without that call, a verifier's cover would stay locked after its verdict.
  * `deployAll` takes `disputeVerifiers` and `appealWindowSec`; the CLI has `--dispute-verifiers`.
  * The demo uses `disputeVerifiers: 1` because it has only two LLM providers.
  * The mainnet fork dry run registers two verifiers with 20 USDC each and checks the appeals wiring and the cover lock.
* **Node changes**
  * Random-nonce gasless jobs and `GasRelay.cancelNonce`.
  * Providers and buyers judge disputability by free stake.
  * `RESOLUTION` adds `4 withdrawn` and `5 no_verifier_refund`.
  * Job status reads the per-job dispute window.
  * The node can't file appeals yet. They are contract-level only: call `VerdictAppeals.appeal` directly, after approving the bond to that contract.

### Residual risks

* **One verifier.** With `minDisputeVerifiers = 1`, the demo or an owner change, a verdict may have no second verifier to appeal to. The default of 2 prevents this at hire time, but if verifiers leave later, the appeal simply can't be filed and the verdict stands.
* **The appeal verdict is final.** A colluding second verifier could overturn an honest first verdict and take its cover. The appellant needs the random second draw, from a frozen candidate set, to land on its own sybil.
* **Settled money stays settled.** An overturned verdict doesn't claw anything back; the first verifier's cover is the only compensation. The cover (amount + 2 × the bond at hire) is larger than a false verdict can win, unless the buyer's bond multiplier grows between hire and challenge. That only happens if the buyer loses other challenges first, which costs it bonds.
* **Buyer-side F-2 mirror.** A buyer that controls every eligible verifier for a capability can deactivate them and get a refund for an honest job. This needs at least 2 aged, staked verifiers with enough cover, and it is symmetric to the attack that was fixed. In the same way, if every verifier's free stake is locked by other disputes at challenge time, the job is refunded.
* **Beyond 256 pool slots,** availability is estimated from per-capability counts. That ignores `verifierMinAge` and free stake, the same caveat as outside-audit #9. An empty draw now refunds the buyer.
* **Gas.** Hire-time availability scans the pool until it finds `minDisputeVerifiers` matches. That is cheap when verifiers are plentiful and up to 256 slots when they are scarce.
* **Testnet set 5 is stale.** The contracts and ABI changed, so it can't be used with this code. It needs a Base Sepolia redeploy of all contracts plus `VerdictAppeals`, and testnet verifiers need stake above each job's cover. The 0.005 USDC testnet verifier deposits only cover tiny jobs.

## Remaining decisions / steps for Darren

1. There is no mainnet deployment yet. Mainnet launch prep (caps, pause, Safe, fork dry run) is in `docs/launch-checklist.md`.
2. Run `npm install` in `node/` on each machine so the `ws` override takes effect.
3. Providers you run need a deposit to get default (disputable) jobs.
