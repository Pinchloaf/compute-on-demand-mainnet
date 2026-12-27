# Base mainnet deploy plan

Status (2026-12-26): **not deployed**. The Core + Governance dry run and broadcast rehearsal passed on a local Base
mainnet fork (commit 9d30dc7). Nothing has been broadcast and no mainnet funds have been spent.

There is no earlier Compute on Demand deployment on Base mainnet: the repo has no `networks/base/` yet, so **there is
no old mainnet set to deprecate**.

This replaces the 2026-12-03 plan (core contracts owned by the Safe, Safe accept-ownership step). Darren chose on
2026-12-26 to launch mainnet with **Core + Governance**, matching Base Sepolia.

## What gets deployed

| Contract | Owner / role | Notes |
|---|---|---|
| ProviderRegistry | ParamRegistry | provider/verifier deposits, slashing |
| Reputation | ParamRegistry | writer = escrow (set once) |
| JobEscrow | ParamRegistry | jobs, sessions, disputes, tip |
| PeerKeyVerifier | ParamRegistry | peer key binding |
| QualityRatings | none | permissionless ratings |
| VerdictAppeals | ParamRegistry | appeals |
| Governor, Timelock, ParamRegistry | governance | proposals, timelocks, parameter changes |
| ReleaseRegistry | Timelock | endorsed node releases (nodes ask the owner before adopting) |
| ReviewerBook, StakeSnapshot | governance | reviewer deposits, stake snapshots |

- **ParamRegistry owns the core contracts.** The deployer owns them only until governance adopts the set in the same
  run, then keeps no role.
- **The 2-of-3 Safe is the veto-only guardian for 12 months and the launch-guard arbiter.** It does not own the
  contracts, so there is **no Safe accept-ownership transaction**.
- The sentinel (pause / release halt) defaults to the Safe unless `--sentinel` names a hot wallet.
- **`--tip <address>` is required** (dry run and broadcast): the mainnet tip / slash recipient. It is written into
  `JobEscrow.tipRecipient()`, `JobEscrow.slashSink()`, `Governor.tip()` and `ReviewerBook.tip()`, and recorded as
  `tipRecipient` in `networks/base/chain.json`. Post-deploy verification checks all four on-chain slots equal it and
  that it is not the Base Sepolia testnet tip wallet `0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3`. For launch, `--tip`
  is the 2-of-3 Safe `0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB`.
- The real Base sequencer uptime feed is used (`0xBCF85224fc0756B9Fa45aA7892530B47e10b6433`).
- USDC: native Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.

### Launch parameters (D4 soft-launch caps, `LAUNCH` in `node/scripts/mainnet-deploy.mjs`)

| Parameter | Value |
|---|---|
| Tip | 2% (200 bps) |
| Max job amount | **50 USDC** |
| Max session hold | **50 USDC** |
| Max total USDC in escrow | **10,000 USDC** |
| Max provider/verifier stake per wallet | **100 USDC** |
| Provider dispute deposit | 1 USDC (or the verifier fee if larger) |
| Verifier deposit / min age | 5 USDC / 1 day |

Governance (mainnet profile): bonds 50 / 500 / 1,000 USDC, fees 2 / 25 USDC, reviewer minimum deposit 10 USDC.

Disputes draw **3 verifiers**; each needs free stake of about 2 x job + 2 x bond (about 22 USDC for a 10 USDC job).
Plan for 3 aged, funded verifiers before disputes can be tested live.

Limits only gate new money. Payouts, refunds, disputes, unstaking and withdrawals are never blocked by limits or pause.

## Fork dry run (rerun before broadcasting)

```
cd node
node scripts/mainnet-deploy.mjs --fork --safe 0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB --tip 0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB --sentinel 0x1a591198eCe451Dfaf23CF775AE45d60dA1862AE --deployer 0xcBb2B09a3d360953Dd6E37B302771e9D55C583A2 --out /tmp/cod-mainnet-dryrun.json
```

It starts `anvil --fork-url https://mainnet.base.org --chain-id 8453` locally, deploys Core + Governance with the launch
parameters, hands the core set to ParamRegistry, verifies the wiring and runs a smoke test against real Base USDC
(balances written into the fork only). It only reads from mainnet.

Result on 2026-12-26 (9d30dc7): **65/65 checks passed**, including a 10 USDC release, a 3-verifier dispute with the
22 USDC cover lock, appeal eligibility, launch-cap refusal and sentinel pause.

## Broadcast rehearsal on a fork

```
cd node && node scripts/mainnet-broadcast-rehearsal.mjs
```

Runs the real `--broadcast` code path against a local fork with a real Safe v1.4.1 (2-of-3). Result on 2026-12-26:
**30/30 passed** (49/49 post-deploy checks and `safe.mjs verify` OK). Deploy gas was about **0.00057 ETH**.

## Broadcast (only after Darren's explicit go)

Prerequisites:
- the 2-of-3 Safe exists on Base (`docs/multisig.md`)
- a **fresh deployer key** funded with **0.005 ETH** on Base (or 0.008-0.01 ETH is still plenty), used only for this
- `forge build` artifacts are current (`cd contracts && forge build && cd ../node && npm run abi`)
- the dry run and rehearsal were rerun the same day and passed

```
cd node
export COD_DEPLOYER_KEY=0x…            # fresh deploy-only key; don't put it in a file or in shell history
export COD_MAINNET_CONFIRM=deploy-base-mainnet
export COD_ALLOW_MAINNET=8453
node scripts/mainnet-deploy.mjs --broadcast --rpc https://mainnet.base.org --safe 0xSAFE --tip 0xTIP [--sentinel 0xHOT]
unset COD_DEPLOYER_KEY COD_MAINNET_CONFIRM COD_ALLOW_MAINNET
```

The script refuses unless **both** `COD_MAINNET_CONFIRM=deploy-base-mainnet` and `COD_ALLOW_MAINNET=8453` are set,
`networks/base/chain.json` does not exist yet, `--safe` is a deployed Safe with threshold >= 2, `--tip` is a valid
non-zero address other than the Base Sepolia testnet tip wallet `0x9050…75b3`, the deployer holds
enough ETH and the sequencer feed answers "up". It writes `networks/base/chain.json` and
`networks/base/mainnet-verify.json`. There is no `safe-accept-ownership.json`.

## After the broadcast

1. `cd node && node scripts/mainnet-deploy.mjs --verify` and `node scripts/safe.mjs verify --network base`: both must
   report OK (ParamRegistry owns the core set, no pending owner, Safe is guardian and arbiter, and all four tip/slash
   slots equal the `tipRecipient` recorded in `chain.json`).
2. Verify the 12 contracts on Basescan (Etherscan V2 API key).
3. Commit `networks/base/chain.json` (never the deployer key). Mainnet nodes need `COD_ALLOW_MAINNET=8453`; the
   reviewed mainnet easy-installer release sets that itself.
4. Empty the deployer (send leftover ETH back) and retire that key.
5. Build the mainnet easy installer: `node scripts/build-release.mjs --mainnet`, signed with the Ed25519 release key
   (`COD_RELEASE_SIGNING_KEY=<path to Darren's Ed25519 private key>`). Publish it from the clean mainnet GitHub repo.
6. Smoke test with real money, tiny amounts: one provider with a 1 USDC deposit and one buyer with a 0.10 USDC job.

If the broadcast stops partway, the deployed addresses are in the deployer's transaction list on Basescan. Don't simply
rerun it: check what got deployed first.
