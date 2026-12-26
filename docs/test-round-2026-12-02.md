# Pre-launch test round, 2026-12-02 (Base Sepolia, simulated PCs on separate networks)

Run by Grok Bot on the box for Darren. Start state: main at e832f33. All fixes are small commits on main (not pushed).

## Method (how "different PCs on different networks" was simulated)
Unprivileged user + network namespaces (`unshare -Urn`, veth + bridge), no root.
* World namespace with a public bridge `34.120.0.0/24`: starter S (relay + bootstrap + dashboard + gas relayer), public providers P3 and V.
* Three home routers (iptables-nft MASQUERADE out, **inbound NEW dropped**): RA (WAN 81.2.10.2, LAN 192.168.1.0/24: P1, F), RB (WAN 93.184.20.2, **same overlapping 192.168.1.0/24**: P2, B1), RC (WAN 62.210.30.2, LAN 10.0.0.0/24: B2, P4). So NAT'd nodes can only be reached through the relay.
* Latency/jitter/stalls: `tc netem` is not available, so a userspace delay proxy (strict FIFO, per-chunk delay) on RB (80±20 ms, 1% stalls) and RC (200±10 ms, 0.5% stalls).
* RPC: namespaces have no internet; a unix-socket forwarder to https://sepolia.base.org, paced at 20 req/s (all nodes share one IP; the public RPC allows 25/s per IP).
* Nodes use the repo's own `ProviderNode`/`Buyer`/`createCodNode` with mock LM Studio / ComfyUI backends, real Base Sepolia contracts (chain.json) and real test USDC.
* Nodes: S; providers P1 (ask 0.8, NAT A), P2 (ask 1.0, GPU+image mock, NAT B), P3 (ask 1.2, per-model ask llama 0.5, public), V (staked 0.5 USDC, verifier pool, public), P4 (cheater, gasless, no ETH, NAT C), F (fresh install, NAT A); buyers B1 (NAT B), B2 (NAT C).

## Results
| # | Test | Result | Evidence (Base Sepolia) |
|---|------|--------|-------------------------|
| 1 | NAT'd llm_chat through relay ends Paid, 2% tip | PASS (after fixes 8f4654f, f88ec6c, 19cd543) | job 17 release 0xf418629a…: 0.000412 to provider, 0.000009 to tip 0x9050…75b3 (2%, rounded up in-contract) |
| 2 | Cheapest ask wins / trusted_only / per-model ask / market_stats / discover_providers | PASS (after 3541d56) | job 22 cheapest P1 release 0x4447481c…; job 19 trusted_only → staked V 0xc3025e97…; job 20 llama → P3 at 0.5×, 0x4cdd5b52…; stats: 4 asking, byModel OK |
| 3 | No-show leaves job Funded; refund after deadline | PASS | job 24, early refund reverts "deadline not passed"; refund 0x1ede9bf5… |
| 4 | Empty-result mock: no commit, no pay | PASS | job 25: worker retried 32→2048 tokens, refused to commit; refund 0xb1051844… |
| 5 | MCP stdio: run_job small wait_sec → running; job_result later | PASS (after ce3c7c9) | job 28 running ×5 polls → Paid 0x4aa7e7a6…; job 26 run_cpu_task Paid |
| 6 | Challenge with cheating provider, verifier drawn and ruling, bond/payout | PASS | job 35: challenge 0x949c2e16…, VerifierAssigned 0x5c5afca8…, verdict WRONG + resolve 0x32296792…: buyer +0.01 (bond back), verifier paid from escrow. verifierTimeout NOT run (verifyWindow 3600 s) |
| 7 | run_cpu_task; image job | PASS (image after 2df53c7) | job 36 cpu on fresh node 0x912ba9ac…; job 31 1024 px image NAT→NAT via relay 0x03b717b0… (job 30 failed on the old 128 KiB relay limit) |
| 8 | Churn: provider drops/rejoins, relay restarts, buyers don't hang | PASS (after 87bdd10) | job 32: relay killed mid-job, result re-fetched, Paid 0xaf1c1b6e…; P1 down → job 33 filled by P2 13 s; P1 back → job 34 |
| 9 | Fresh install from clean home through start-earning | PASS (after f230682) | fresh clone + `npm ci`; refuses before consent; consent `--approve`; start-earning gasless-registers (0 ETH), ask 0.855; job 36 0x912ba9ac… |
| 10 | Security round 2 | PASS (after a12ee48, 818e0cc, e891642) | see below |
| 11 | Large result over relay (extra, requested mid-round) | PASS (after cd041b2, 513ff22) | 80 MiB over a relay limited to 16 MiB/connection: job 43 Paid, 9 resets recovered, release 0xefc36c3c… |
| – | Forge tests | PASS 42/42 | `forge test` |
| – | `npm test` | PASS (45/45 on the box) | 41+ tests |

### Security round 2 details
* Tampered / forged bid, bad specHash, expired, stale ts, wrong chainId, wrong signer: none reached any provider.
* Accept forgery against a live bid: impersonated wallet, bad specHash, price 0/-1/1e12/above max, peerId mismatch all rejected; an unregistered wallet's accept is dropped by the on-chain check. The job still went to the cheapest registered provider.
* Wrong-price lock (escrow at half the ask): provider refuses ("escrow amount below the agreed price"), buyer refunds after the deadline (0xedc14835…).
* Bid griefing: 100 signed bids from fresh wallets in 0.6 s made each provider accept 100 times (RPC call + signature + dial each). Fixed (a12ee48): per-peer/per-wallet/global token buckets + cached reputation read. After: 10 accepted, 90 rate-limited.
* Evidence spam on the verify protocol (unbounded megabyte entries for any job id): fixed (818e0cc).
* 12-minute fuzz of every `/cod/*` handler from an attacker node (junk, deep JSON, 4 MB payloads, `__proto__`, truncated, wrong types): 1919 requests, 0 crashes, all nodes alive, CPU ~3%. Finding: `null` request → TypeError text leaked (e891642). Memory: starter RSS 195→397 MB during the run (not re-measured after it settled; watch).
* run_cpu_task sandbox: task whitelist only; `eval`, object inputs, >1 MB refused; deep JSON → "invalid JSON"; `__proto__` keys cause no pollution; worst case 52 ms.

## Bugs found and fixed (commits on main since e832f33)
| Commit | Fix |
|--------|-----|
| 86d2f31 | Public-RPC rate limit (-32007 inside HTTP 200) was treated as a block-range error: getLogs shrank to 50-block windows in a tight loop. Now retried with backoff. |
| 8f4654f | AutoNAT v1 closed live connections and the Kademlia random walk pinned a peerless public node at 100% CPU. AutoNAT dropped; public NIC addresses announced; NAT'd nodes auto-reserve on bootstrap relays and recover when the relay restarts or is offline at boot. |
| f88ec6c, 3541d56, 19cd543 | NAT→NAT bids: accepts over a fresh relayed connection took >2 s and bids went "unfilled"; a faster, dearer public provider could beat the cheapest NAT'd one; requests re-dialed unreachable private addresses (2.4 s → 0.4 s). |
| ce3c7c9 | MCP `job_result` returned "Funded" mid-run (looks stuck). Now `running` + phase. |
| 34091c6 | NonceManager: reverted gas estimate burned a nonce (later txs hung); second process on the same wallet got "nonce too low" forever. New SafeNonceManager. |
| 2df53c7, cd041b2 | Relay limits were libp2p defaults (128 KiB/2 min) which cut image results after commit. Now 1 GiB / 60 min per relayed connection (`COD_RELAY_DATA_MB`, `COD_RELAY_MINUTES`). |
| 87bdd10, 513ff22 | Lost run response (relay reset, relay restart) no longer means challenge/lost job: provider answers a signed `fetch`; buyer waits for the commit while the provider says it is running, then fetches. 513ff22 fixes a `const` bug in that path found by the 80 MiB test. |
| cd041b2 | Chunked, resumable delivery: results ≤1 MiB inline, bigger ones in 1 MiB chunks with offset resume; hash checked against the on-chain commitment. (Message cap was 4 MiB: bigger results could not be delivered at all.) |
| 2df07e1, 512b7b3 | `job_status` after a dispute spun at 100% CPU (final "latest" window wider than the RPC's 200-block limit); now re-bounded, and dispute events are scanned from near the job's commit block. |
| f230682 | Fresh clone could not run: `start-earning` needed `contracts/artifacts` (Foundry). ABIs now committed in `node/abi`. |
| a12ee48 | Bid griefing (above). |
| 818e0cc | Verifier evidence spam (above). |
| e891642 | Handlers reject non-object requests cleanly. |

## DCUtR / hole punching
The `dcutr` service is enabled, but no direct upgrade happened in the namespaces (20 s after a relayed dial the connection stayed relayed): js-libp2p's TCP transport has no port reuse, so a NAT'd node dials out from a random port and its observed address is not dialable, and a NAT'd node has no public address to exchange. TCP hole punching therefore cannot work with this stack; direct paths exist only for public nodes, same-LAN peers, and nodes with a forwarded port + `COD_ANNOUNCE`. Hence the relay path was made robust instead (limits raised, chunked resumable delivery). Run time of a job does not depend on the relay: the provider keeps running and keeps the result after a reset; only delivery needs a connection, and it resumes.

## Could not be simulated
Kernel packet loss/reordering (only stalls via the proxy), real-internet NATs and real DCUtR/TCP hole punching across them, per-IP RPC limits (all nodes shared one IP, so the RPC was paced), real GPUs and model quality (mocks), Docker hosting sandbox, Windows. `verifierTimeout` (verifyWindow 3600 s) not run. The Windows start scripts were not run.

## Still open
* Buyer `validateResult` rejects results over `pricing.limits.maxResultBytes` (12 MB, shared hub/pricing.json): large outputs would be challenged until that limit is raised for the tool.
* Contract: `JobResolved.toVerifier` reports the fee, not what was actually paid when the unstaked provider's escrow is smaller (client-side numbers are off); needs a redeploy to change.
* Chunk pulls are sequential (≈0.45 MB/s through a 200 ms relay path); pipelining a few chunks would speed up large results.
* Market-path deadline is fixed at 600 s: a thinking job longer than that can be refunded to the buyer while still running.
* Starter RSS growth under 4 MB payload fuzz should be re-checked over a longer idle period.
* Provider `name` defaults to the OS hostname and is broadcast in offers.

## Spend
Deployer (0x538A…6C89) ETH 0.039862555 → 0.039256026 (−0.000606529: 0.0006 funding V and P3, ~0.0000065 relayer gas; gasless nodes used the relayer). No deployer USDC was used; test USDC moved between existing test wallets. V's 0.5 USDC stake is in unbonding (requestUnstake tx 0xf030a343…, withdrawable after 7 days). Wallet balances at the end: P1 0.00625, P2 0.01742, P3 0.00085, V 0.00354, B1 0.01576, B2 0.00578, F 0.00084 USDC; P4 0.
