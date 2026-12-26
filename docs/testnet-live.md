# Base Sepolia live test

**Current deployment: hardened contracts (after the security audit, commit 936911b).** Config: [`networks/base-sepolia/chain.json`](../networks/base-sepolia/chain.json) (point `COD_CHAIN_FILE` at it).

Run: `BUYER_USDC=0.5 scripts/testnet-live.sh live` on 2026-12-02 at about 7:14 PM (America/Chicago). Result: **TESTNET FLOW PASSED (live, 22 checks)**. The same flow passed first on an anvil fork of Base Sepolia (21 checks).

Real chain (84532), real Circle test USDC, real `cod-node deploy --testnet --tip-bps 200 --verifier-stake 0.5 --verifier-min-age 0`, libp2p starter/relay + provider + buyer MCP + fresh agent. AI backend is the in-process mock LM Studio (no GPU on the box). Everything is localhost libp2p.

Deploy parameters: tip 2% (floor 0.5%, cap 10%) to Darren's wallet; `registry.slasher` and `reputation.writer` set (once) to the escrow; verifier deposit 0.005 test USDC with no minimum age; disputable jobs need a provider deposit of 0.005 test USDC (or the verifier fee, if larger) (testnet values so the ~1 USDC test wallets can verify; the contract defaults are 5 USDC and 1 day).

## Addresses (current)

Redeployed 2026-12-03 10:44 CST (block 66971931): the registry counts live verifiers per capability and the escrow refuses a challenge when no third-party verifier exists (exact over the first 256 pool slots, by count beyond; `verifierAvailable` view for buyers); an empty verifier draw is re-drawn and then withdrawn (provider paid, bond back) instead of a 50/50 split (outside audit #9). Everything from the 09:45 set stays: launch limits (50 USDC per job and per session hold, 10,000 USDC total in escrow, 100 USDC stake per wallet), pause/pauser, disputes need a provider deposit of 0.005 test USDC or the verifier fee if larger, verifier-stake floor 0.005 USDC. Test wallets VA and P1 are staked 0.005 test USDC each on this set, P2 is registered unstaked. The 09:45 set (registry 0x2a36…6C4a), the 08:07 set (0xaBb6…adB4), the 01:23 set (0xa65D…c279) and the 2026-12-02 set (0x2bB7…B861) are deprecated, see `networks/base-sepolia/chain.json`. Historical sections below refer to the contracts live at the time.

| Role | Address |
|---|---|
| Registry | [0xDFfcE49fBFA9EdA323ef4B5a9f048edb4AbF6af2](https://sepolia.basescan.org/address/0xDFfcE49fBFA9EdA323ef4B5a9f048edb4AbF6af2) |
| Reputation | [0xb7017aD3b180B8f8a8135Ff4AD483F1d1bD9c1F3](https://sepolia.basescan.org/address/0xb7017aD3b180B8f8a8135Ff4AD483F1d1bD9c1F3) |
| Escrow | [0xE86779cC6c5Da41976d1F6c571B45eF7c98c5045](https://sepolia.basescan.org/address/0xE86779cC6c5Da41976d1F6c571B45eF7c98c5045) |
| QualityRatings | [0x7099b5B6D6D54b3b21F990Cba9d8AA682938A345](https://sepolia.basescan.org/address/0x7099b5B6D6D54b3b21F990Cba9d8AA682938A345) |
| Circle test USDC | [0x036CbD53842c5426634e7929541eC2318f3dCF7e](https://sepolia.basescan.org/address/0x036CbD53842c5426634e7929541eC2318f3dCF7e) |
| Deployer / gas relayer | [0x538A02240095aB5DD28e8C4001B545aa57226C89](https://sepolia.basescan.org/address/0x538A02240095aB5DD28e8C4001B545aa57226C89) |
| Provider | [0xd7D4a44B5ff2937689CfBfB24A224Fbf9bDe9126](https://sepolia.basescan.org/address/0xd7D4a44B5ff2937689CfBfB24A224Fbf9bDe9126) |
| Buyer | [0xdeE577E732e171E68c07d17315Af7B6076c395fD](https://sepolia.basescan.org/address/0xdeE577E732e171E68c07d17315Af7B6076c395fD) |
| Fresh agent (start_earning) | [0x2C64Dcfc4EAc786DB81c1D7162Bd0B1279729f3B](https://sepolia.basescan.org/address/0x2C64Dcfc4EAc786DB81c1D7162Bd0B1279729f3B) |
| Tip recipient (Darren) | [0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3](https://sepolia.basescan.org/address/0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3) |

## Deprecated: do not use

The first deployment (before the audit) has known free-compute and fund-theft bugs. Nodes must not point at it.

| Role | Address |
|---|---|
| Registry (old, vulnerable) | 0x2470d035A16DC3dA886D95DEc71e6a8c1772333d |
| Reputation (old, vulnerable) | 0x66c34F2C3284643245F79e88c4874c141d9cd504 |
| Escrow (old, vulnerable) | 0x0c8D1953f67FAA68B12FD5eE04B2928eC40175f7 |

## Transactions

| Step | Tx |
|---|---|
| deploy registry | [0xc657da23fdb29c22…](https://sepolia.basescan.org/tx/0xc657da23fdb29c226949e69a94dbaa791440ca98043617e86d704665b69456fb) |
| deploy reputation | [0x8962777fb2fe80c0…](https://sepolia.basescan.org/tx/0x8962777fb2fe80c02071b007b659defb8750902b04851811c16fd544af06f332) |
| deploy escrow | [0xeea2498be0bcb030…](https://sepolia.basescan.org/tx/0xeea2498be0bcb030d34a17da218c4c36d1e7614513f8364ce6d476ab2e7aad80) |
| CPU job: createJobWithSig (relayed) | [0xebc7675d9718e12c…](https://sepolia.basescan.org/tx/0xebc7675d9718e12c56663d98c2fdfa73e1327e02bc1a065d243c1dacf258da40) |
| CPU job: commitResultWithSig (provider, relayed) | [0x4841336b85fe6c35…](https://sepolia.basescan.org/tx/0x4841336b85fe6c35f40a8105ebb1019537a0597437d1d20b60f41d863e8accc2) |
| CPU job: releaseWithSig (relayed) | [0xb99608654b835a24…](https://sepolia.basescan.org/tx/0xb99608654b835a246d022a74165f5ca7997d77da9a1af5b8848db0ade812efcb) |
| LLM job: createJobWithSig (relayed) | [0x51868a5fdbf167e2…](https://sepolia.basescan.org/tx/0x51868a5fdbf167e2db31f1e5df9ea609611e7813667ed61549a50ef9f2747fc0) |
| LLM job: commitResultWithSig (provider, relayed) | [0x2e49c48e151481cf…](https://sepolia.basescan.org/tx/0x2e49c48e151481cf65ac9ccdc9f6dc63db950742039755ee1c5e8733df6bf52f) |
| LLM job: releaseWithSig (relayed) | [0x0ee4de17137e70a4…](https://sepolia.basescan.org/tx/0x0ee4de17137e70a4cffabb12ee47bcf1cd3db0c0f4be775635f72c01d17c10d2) |
| fresh-agent job 1: create | [0x11b6e6a372df2dfb…](https://sepolia.basescan.org/tx/0x11b6e6a372df2dfb43d48f91003e08d569847eda8a8289f2434feb3c9e6372cc) |
| fresh-agent job 1: commit | [0x2974409ba1777387…](https://sepolia.basescan.org/tx/0x2974409ba17773878f2961374aa860349a3e45f242a578362ca94a72d2a1e2b8) |
| fresh-agent job 1: release | [0x2185d3be1402f01f…](https://sepolia.basescan.org/tx/0x2185d3be1402f01fe194ecd835f096ce133e5fcc67424e49bbc4d4acc57d00a5) |
| fresh-agent job 2: create | [0x4e375fb2bf913fd2…](https://sepolia.basescan.org/tx/0x4e375fb2bf913fd24873a44cc1cb82f082a665bd9eea0f07f8bb1ca8171c75f7) |
| fresh-agent job 2: commit | [0x66d1c130ad085e0d…](https://sepolia.basescan.org/tx/0x66d1c130ad085e0d7414563ce33616c174c5748e15996158941ed1503539b29d) |
| fresh-agent job 2: release | [0x99c86a68e66a9474…](https://sepolia.basescan.org/tx/0x99c86a68e66a94744ed332300dc46b9ab8deba1e9c2c8bd918f53498af677e2f) |
| fresh agent spends: createJobWithSig + permit (relayed) | [0x9addab1d6c7eb471…](https://sepolia.basescan.org/tx/0x9addab1d6c7eb47134f19d5f8b5ee9528db6e974af85d37694754f29692d66df) |
| fresh agent spends: release (relayed) | [0x7b398fb5e32df8d6…](https://sepolia.basescan.org/tx/0x7b398fb5e32df8d65a18c9c5a7297b3fe388e7d104399f3ba56ed4f9a5c2ba89) |

Gas: deploy 0.000046 ETH; whole run 0.000063 ETH. Relayer relayed 17 signed txs. Tips paid to Darren's wallet in this run: $5e-05 (5 jobs; the CPU job paid $0.000475 and its tip was $0.00001, 2% rounded to whole USDC units).

## Real LLM, no relayer (LM Studio test topology)

Also on 2026-12-02, about 7:22 PM (America/Chicago): two fresh wallets with a little test ETH (self-paid gas, no starter, no relayer), a provider (`start-earning`) serving a real model (qwen2.5-0.5b-instruct on llama.cpp, standing in for LM Studio), and a buyer driven through `cod-node mcp` bootstrapped to the provider over 127.0.0.1. `run_job llm_chat` was **Paid** in 5.6 s: create [0x9b6dd46d…](https://sepolia.basescan.org/tx/0x9b6dd46dad230ca3e641e88feb0a320bc2da33fdd34a80aa5fb3f478887278ed), commit [0x2cf5993e…](https://sepolia.basescan.org/tx/0x2cf5993e03a43fe30dce4d95505f539cec9166d91bb47bf030a3ed3321aba180), release [0x2d79f83e…](https://sepolia.basescan.org/tx/0x2d79f83e02dfa2feddc961306a8c455f484dab43582958f140cce8e5ade524f4); $0.000498, of which $0.00001 tip. This is the setup in [lmstudio-test.md](lmstudio-test.md).

## Known limits

* Mock AI backend in the scripted flow; localhost libp2p only. The build box can't take inbound connections and its egress only allows HTTPS through a proxy (Cloudflare quick tunnels, bore and SSH tunnels all fail), so a node on the box can't be reached from another PC. A public starter/relay node (a VPS or a port-forwarded PC) is still needed for cross-PC tests.
* The relayer is unpaid (the deployer wallet covers gas).
* The public RPC caps eth_getLogs at 200 blocks and its load balancer can lag a block; the node chunks log scans and retries empty reads.

## Funding trail

* L1 Sepolia -> Base Sepolia bridge deposit of 0.04553 ETH from the deployer (`node/scripts/testnet/bridge.mjs`): [0xa757683e…](https://sepolia.etherscan.io/tx/0xa757683e1de2978d97420876338aeff5b72b0eaa714ac0173f881121e3def12c) (L1StandardBridge 0xfd0Bf71F60660E2f608ed56e1659C450eB113120, verified against docs.base.org).
* A2AWire no-sign-in faucet: 0.0005 ETH to the deployer [0x0e9607df…](https://sepolia.basescan.org/tx/0x0e9607df16e65debe218403933a1ccdb682542b29d69d1fc5b7837e2b0ba7945); 0.05 USDC each to the provider [0xc6ac0290…](https://sepolia.basescan.org/tx/0xc6ac02903ed4e04548bd5ba6f9e5387345ec1ae1739b95646e182d7788733eda) and the buyer [0x1bbea276…](https://sepolia.basescan.org/tx/0x1bbea27631497c079c4ec212fa89b29ce1c0619dac6a9089954092c035a3f1d6) (24 h cooldown per address and asset).
* Leftover 19.048092 test USDC returned from the deployer to Darren's wallet: [0x3fc7e0b2…](https://sepolia.basescan.org/tx/0x3fc7e0b298a6d3050ef093c5e1b86b4824815e38f56bf33e6fa5a8c324fbc2dd).
