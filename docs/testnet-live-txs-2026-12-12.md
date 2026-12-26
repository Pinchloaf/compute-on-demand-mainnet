# Base Sepolia TESTNET live flow - contract batch (2026-12-12)

Chain 84532, real Circle test USDC 0x036CbD53842c5426634e7929541eC2318f3dCF7e. No mainnet. Generated from scripts/testnet/flow.mjs (MODE=live, USE_CHAIN, DISPUTE=1, SKIP_FRESH=1) report.json: **22/22 checks passed** (final run flow-live-20.log).

## Deployed set (deployer/owner/relayer 0x538A02240095aB5DD28e8C4001B545aa57226C89)

- registry 0xb4477bE9fFdda1d98840c42A6db7cBe358eAe92C  deploy tx [0xdc0fc8fcc8](https://sepolia.basescan.org/tx/0xdc0fc8fcc8021d69f3007b661e9dbcd670bd4e166219a374aff8e09a070a6757)
- reputation 0x315e3D96B644314B510f4d6d96b26940A2543a35  deploy tx [0x7038389e2d](https://sepolia.basescan.org/tx/0x7038389e2db2672554b036ed02d68722792d7e8ddef07eb923fae2de40dad8ad)
- escrow 0x403Fe392Dcf0A0F0578e500A15053962D6454CB4  deploy tx [0x0cda0b9ee6](https://sepolia.basescan.org/tx/0x0cda0b9ee674095080f7befac093010daec196ff31244d57a483bce6ff2f22b8)
- appeals 0x428A7f68f1b466F3981db3C612ec4E8DFb09206e  deploy tx [0x99e071b951](https://sepolia.basescan.org/tx/0x99e071b951caa64e88ff562833c4a8ac8c17d583ce8f37e5a4c0bf4e81857a4c)
- ratings 0x7002a1d518a289B92d1516aa7A8780b3e30b6d3f  deploy tx [0x09e6c68b6f](https://sepolia.basescan.org/tx/0x09e6c68b6fd9339f68df07830d0773a5c667cfcbbc4a1520525306fd11954eda)

Deploy block 70820649. Runtime sizes: JobEscrow 19,163 B, EscrowDisputes 12,791, VerdictAppeals 10,783, ProviderRegistry 14,440 (limit 24,576).

## Verifier nodes (long-running, staked 1 USDC each, CPU, verifier deposit on this set 0.5)

- verifier1 0x778B9E3a83071A2eBA78A6fEfBd260430Cd464Ff
- verifier2 0x836693143f19B17174297674B0130C5cd55c04A7
- verifier3 0xbeA1CF0B1fcE79fd8AE698c086EF97859C799Bf7
- dishonest test verifier D 0xC8BE5932d2ebf6B1e3348f52C03aaB007c37B33A (script-controlled; stake 1 USDC)

## Transactions of the final live run

- CPU job: createJobWithSig (relayed): [0x90df8dde8e03...](https://sepolia.basescan.org/tx/0x90df8dde8e03ee45dade559c16f0847e06891a1a3cce316e4f3c35c499aab426)
- CPU job: commitResultWithSig (provider, relayed): [0x6a3603400e33...](https://sepolia.basescan.org/tx/0x6a3603400e330e5f5dace91bb2c710f8e23014de4b6072427cb3e4546a405385)
- CPU job: releaseWithSig (relayed): [0x36727937338b...](https://sepolia.basescan.org/tx/0x36727937338b89a1bf93c9ea7b63056b1d7490fe47be6d9e04c968a46ff1fed5)
- LLM job: createJobWithSig (relayed): [0xd022d58d093f...](https://sepolia.basescan.org/tx/0xd022d58d093fb70c744c7314d87044e762b2c3a420107fd422c5ddcd16bd1ed9)
- LLM job: commitResultWithSig (provider, relayed): [0xcfc4f9de9324...](https://sepolia.basescan.org/tx/0xcfc4f9de932424b472d2ec704e0a37cb437195593c0b11e4646b64f8fdefcdb8)
- LLM job: releaseWithSig (relayed): [0x28762cfcf64a...](https://sepolia.basescan.org/tx/0x28762cfcf64a2033681ff1e05f421f48f493881cb76c2620b232941ea391e105)
- dispute gas ETH -> 0xf9FAFD: [0x81d2bb85d6d4...](https://sepolia.basescan.org/tx/0x81d2bb85d6d48e4f912a7644aed4e3a24a7977dcee75826a98af4c536c99f303)
- dispute gas ETH -> 0xd7D4a4: [0x7f7a09af2796...](https://sepolia.basescan.org/tx/0x7f7a09af2796cc1794970eaf48531a75ee565d636b13a371400f55831b7406b3)
- dispute buyer 1: ETH (gas) 0x5D0021: [0xaadb93245259...](https://sepolia.basescan.org/tx/0xaadb93245259121f584ad8bf2bf0afac8327e82607a8465467dfecdc84f8d0f7)
- dispute buyer 1: USDC 0x5D0021: [0x7100a50c0b3d...](https://sepolia.basescan.org/tx/0x7100a50c0b3d9918e335b7f959d086ce69a7ff61c033af48cdacae1c864fb39e)
- dispute 1: challenge job #47: [0x4536bd01fd37...](https://sepolia.basescan.org/tx/0x4536bd01fd37ed680bbed2fcb0db78b76321250e4e9de7843ee7d9994e462c10)
- dispute buyer 2: ETH (gas) 0xF0DD3c: [0x46b54baed3ef...](https://sepolia.basescan.org/tx/0x46b54baed3ef6d017ccceb6362b7bb996a9aa590c4e82120a677e855e156aa0f)
- dispute buyer 2: USDC 0xF0DD3c: [0xc48b0352a64f...](https://sepolia.basescan.org/tx/0xc48b0352a64fcd4d57c7fe0c7059f191b8c597fd24682fa83854a2374ccae47e)
- dispute 2: challenge job #48: [0x54a038e9ef49...](https://sepolia.basescan.org/tx/0x54a038e9ef49163a085e9b7d8b238e721db6a27641a25732c5e93e948fc804b1)
- dispute buyer 3: ETH (gas) 0xff52d3: [0x8b9349f71aaa...](https://sepolia.basescan.org/tx/0x8b9349f71aaa61065d7d3ef8c3218ac24201f03ad290d7b009cc77d0765dbc55)
- dispute buyer 3: USDC 0xff52d3: [0x8f4f1fe90db8...](https://sepolia.basescan.org/tx/0x8f4f1fe90db824a565c0ac7a0b5e1bea77760b4f85aaafc78ac2681c2631b861)
- dispute 3: challenge job #49: [0x80d53e71a550...](https://sepolia.basescan.org/tx/0x80d53e71a550bcfe7664358434be88ae745b519cba10663cc7f8c01ef9abc706)
- dispute buyer 4: ETH (gas) 0xe2382f: [0xfb464e509334...](https://sepolia.basescan.org/tx/0xfb464e509334d635f8635118b04c3dd632b0d6f74fca00390a3dddb814e4da44)
- dispute buyer 4: USDC 0xe2382f: [0xd437fb77b946...](https://sepolia.basescan.org/tx/0xd437fb77b9466073a469e318285b9f97580ee9626e21b1fe97c0ce1860d4fa51)
- dispute 4: challenge job #50: [0xb78e0a50d2a8...](https://sepolia.basescan.org/tx/0xb78e0a50d2a886c12f52b11df7885405bab6df5635119936f7324ce2f6aaad18)
- dispute buyer 5: ETH (gas) 0x7b82B9: [0x10c8b7e9e104...](https://sepolia.basescan.org/tx/0x10c8b7e9e1042e0182263592470484cbc1bf2fdc3fec58107f2a16bb9d3e83f0)
- dispute buyer 5: USDC 0x7b82B9: [0x445ab613e0c8...](https://sepolia.basescan.org/tx/0x445ab613e0c8c60050d56a3e7b885eee853ab7c7a716efd350463a95fac83520)
- dispute 5: challenge job #51: [0xae9d4b8e8a04...](https://sepolia.basescan.org/tx/0xae9d4b8e8a0455e89e91835a7cf699477568687c70397141c9a0e2bb96a524cd)
- dispute buyer 6: ETH (gas) 0x8Dfcd7: [0xb37454adbedf...](https://sepolia.basescan.org/tx/0xb37454adbedf207cc6886fbf3b9fbe4701f67df8196c9602b475ed647da01e4e)
- dispute buyer 6: USDC 0x8Dfcd7: [0x447ee477c6f5...](https://sepolia.basescan.org/tx/0x447ee477c6f5f484b9ff23dbd2aa62252bfdc2f01235c6b7378fbaf353ff6287)
- dispute 6: challenge job #52: [0x2ea6c8de2d71...](https://sepolia.basescan.org/tx/0x2ea6c8de2d71f457eda41d7de67d3a05eec10b923d2c5ad4baae09eb4da3ab19)
- dispute buyer 7: ETH (gas) 0x7f5AD5: [0x7d2dc6db9009...](https://sepolia.basescan.org/tx/0x7d2dc6db90091fc025e44f64be7fe2409591da44e392d3bb137fcedaf14acbd1)
- dispute buyer 7: USDC 0x7f5AD5: [0x378b284e633f...](https://sepolia.basescan.org/tx/0x378b284e633f0a68daedca718183b139bb2e6fc9669616a4394e8ba52801a368)
- dispute 7: challenge job #53: [0x50d0ed962f26...](https://sepolia.basescan.org/tx/0x50d0ed962f263ac4b5535461bbdd8be7eac82815863367596c6f1df87d97a213)
- dispute buyer 8: ETH (gas) 0xa2461C: [0xc1f77bbf8338...](https://sepolia.basescan.org/tx/0xc1f77bbf833840c2ccdd79ba1a91acf5302cbd397ca317d27bf42c71de64ebbd)
- dispute buyer 8: USDC 0xa2461C: [0x6986450d9df7...](https://sepolia.basescan.org/tx/0x6986450d9df7077e94145ebb5cd3e9214109372c5124df279b83081130903933)
- dispute 8: challenge job #54: [0xa940ed798537...](https://sepolia.basescan.org/tx/0xa940ed79853740fa00182d457530ec983a353287f81e94fb367f77c3595cd6b3)
- dispute buyer 9: ETH (gas) 0xA2EeBb: [0x1a980f6ae6fa...](https://sepolia.basescan.org/tx/0x1a980f6ae6fa00eebe1b48f22031b99cb354e1e5f1fe880c5a19a1f96ae9cbc7)
- dispute buyer 9: USDC 0xA2EeBb: [0x8d79d4f35a4d...](https://sepolia.basescan.org/tx/0x8d79d4f35a4d8b2f656ca79be3812ccea5a14b5cbb418f49d9695b3fb18d7f12)
- dispute 9: challenge job #55: [0xc4e691d8b705...](https://sepolia.basescan.org/tx/0xc4e691d8b70533c5e8fe11c2681354ff4b2ca07617ceb168e28438cbe6913e26)
- dispute 9: dishonest V1 rules the honest job #55 WRONG: [0x03ffc21bfbc8...](https://sepolia.basescan.org/tx/0x03ffc21bfbc8764d6a2981470f3cae32dec7f55a0977f74a07364635ecaff310)
- dispute 9: appeals.VerifierDrawPending: [0xdeaf54aebd5e...](https://sepolia.basescan.org/tx/0xdeaf54aebd5ef91e57a4852d3c5e817cf0dcd7a7f362ad4952841f3bf7a7e777)
- dispute 9: appeals.Appealed: [0xdeaf54aebd5e...](https://sepolia.basescan.org/tx/0xdeaf54aebd5ef91e57a4852d3c5e817cf0dcd7a7f362ad4952841f3bf7a7e777)
- dispute 9: appeals.VerifierAssigned 0x778B9E3a83071A2eBA78A6fEfBd260430Cd464Ff: [0x22d1c0837958...](https://sepolia.basescan.org/tx/0x22d1c0837958e58e3172da5eaf88dcc7bffa108c227be82dac413811ae4ef305)
- dispute 9: appeals.AppealVerdict stage 2 by 0x778B9E3a83071A2eBA78A6fEfBd260430Cd464Ff providerCorrect=true: [0x3daf982e4627...](https://sepolia.basescan.org/tx/0x3daf982e4627607a71a66adfc0695cb33e70b116cc9265476839df54aab352c4)
- dispute 9: appeals.AppealTiebreak: [0x3daf982e4627...](https://sepolia.basescan.org/tx/0x3daf982e4627607a71a66adfc0695cb33e70b116cc9265476839df54aab352c4)
- dispute 9: appeals.VerifierDrawPending: [0x3daf982e4627...](https://sepolia.basescan.org/tx/0x3daf982e4627607a71a66adfc0695cb33e70b116cc9265476839df54aab352c4)
- dispute 9: appeals.VerifierAssigned 0xbeA1CF0B1fcE79fd8AE698c086EF97859C799Bf7: [0x8084747daaa6...](https://sepolia.basescan.org/tx/0x8084747daaa6f8e67cea3045dcad32f50120c14ab4e852ef2cc5696d519fca1c)
- dispute 9: appeals.AppealVerdict stage 3 by 0xbeA1CF0B1fcE79fd8AE698c086EF97859C799Bf7 providerCorrect=true: [0xb48dce0a6b2b...](https://sepolia.basescan.org/tx/0xb48dce0a6b2b745243f30dff82117e736120fc58a8649f4663891247da574328)
- dispute 9: appeals.AppealResolved: [0xb48dce0a6b2b...](https://sepolia.basescan.org/tx/0xb48dce0a6b2b745243f30dff82117e736120fc58a8649f4663891247da574328)

## 2-of-3 appeal dispute

Job #55 (attempt 9): honest provider result; D (dishonest) drawn as first verifier and ruled it WRONG; the provider node auto-appealed (appeal bond = challenge bond); V2 0x778B9E3a83071A2eBA78A6fEfBd260430Cd464Ff and V3 0xbeA1CF0B1fcE79fd8AE698c086EF97859C799Bf7 re-ran the job and both ruled the provider correct; the false verdict was overturned and D was slashed $0.02095 (appellant made whole; remainder to the tip recipient).

Earlier live run (job #44, same set): D=V1 ruled false, auto-appeal, V2 0x8366... true, V3 0xbeA1... true -> overturned, D slashed $0.024288: appeal [0x6901b8ad...](https://sepolia.basescan.org/tx/0x6901b8ad3dfcb2f8bb4a32e1b37107ca33befeedeb82e0a8d298ea01a371fbc4), V2 vote [0x98e7dd41...](https://sepolia.basescan.org/tx/0x98e7dd41510e9b68bf36ea508ce6468b07d33478d051e430f2ee4bf87dd45be9), V3 vote [0xd3b25261...](https://sepolia.basescan.org/tx/0xd3b25261e002ed65f917287e173507c6b483a9c28aabfc6eeb0b7e36d0ded5c6)

Job #20 (earlier run): D=V1 ruled false [0xf1a03111b34e...](https://sepolia.basescan.org/tx/0xf1a03111b34e56453d511c1d9f539ccb216951730cb5e038bad50ffb181e0d17) but the provider had restarted and lost its plaintext, so it could not appeal: that is the bug fixed by encrypted persistence (see PROGRESS.md).

## Checks

- 1. chain id 84532 (Base Sepolia); mainnet guard on (cod-node refuses every chain except 31337 and 84532)
- 2. real Circle test USDC 0x036CbD53842c5426634e7929541eC2318f3dCF7e has code on this chain (name "USDC", version "2", 6 decimals)
- 3. deployer has test ETH
- 4. buyer holds 1.48528 real test USDC
- 5. registry 0xb4477bE9fFdda1d98840c42A6db7cBe358eAe92C, reputation 0x315e3D96B644314B510f4d6d96b26940A2543a35, escrow 0x403Fe392Dcf0A0F0578e500A15053962D6454CB4 deployed against the real USDC; tip 2% (floor 0.5%, cap 10%) -> 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3
- 6. registry.slasher and reputation.writer = escrow (set once); verifier deposit $0.5, min age 0s
- 7. starter node up: bootstrap + circuit-relay v2 at /ip4/127.0.0.1/tcp/32883/p2p/12D3Ko…, dashboard http://127.0.0.1:37863 (read-only, localhost), gas relayer = deployer wallet
- 8. provider 0xd7D4a44B5ff2937689CfBfB24A224Fbf9bDe9126 registered on-chain with 0 ETH in its wallet (signed registerWithSig, submitted by the relayer)
- 9. provider and buyer wallets hold no usable ETH (< 0.00005, the direct-send threshold): every on-chain action of theirs is gasless (EIP-712 + USDC permit via the relayer)
- 10. MCP server exposes 37 tools
- 11. discover_providers /cod/cpu -> provider found over libp2p DHT, verified against the on-chain registry (stake $3.492856, trusted true)
- 12. market_quote run_cpu_task: suggested $0.000475 (cheapest live ask (no fills yet); list $0.0005)
- 13. run_job run_cpu_task: bid -> provider accepted -> escrow locked $0.000475 (USDC permit signature accepted by the real USDC contract) -> result hash matches the on-chain commit and the buyer recomputed it -> released
- 14. real USDC moved: buyer -$0.0004750000000000032, provider +$0.0004649999999999377, tip wallet 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3 +$0.000010000000000509601
- 15. run_job llm_chat (mock LM Studio, exact model pinned): Paid $0.000488, provider-signed receipt names qwen2.5-7b-instruct
- 16. provider earnings_summary: earned $0.156512 from 36 jobs, tips withheld $0.001169, balance $0.570077
- 17. buyer earnings_summary: spent $0.015683, balance $1.484317
- 18. provider node auto-appealed the false verdict on job #55 (it posts the appeal bond and pays the gas in ETH)
- 19. 2-of-3: V2 0x778B9E3a83071A2eBA78A6fEfBd260430Cd464Ff and V3 0xbeA1CF0B1fcE79fd8AE698c086EF97859C799Bf7 re-ran the job and both ruled the provider correct; V1's false verdict was overturned
- 20. dishonest first verifier slashed $0.02095 (its cover): appellant gets its bond + up to cover/2, the rest goes to the tip recipient
- 21. a dispute went through the 2-of-3 appeal path
- 22. dashboard /api/state: chain Base Sepolia (testnet), 16 peers, relayer relayed 6 signed txs ({"createJobWithSig":2,"commitResultWithSig":2,"releaseWithSig":2}), tips accrued $0.001619
