# Mainnet launch checklist

Order: **prep → deploy → soft launch (low caps, invite only) → raise caps → advertise.**
Details: `docs/mainnet-deploy.md` (deploy), `docs/multisig.md` (Safe), `docs/launch-readiness.md` (status).

Updated 2026-12-26 for the Core + Governance launch (9d30dc7). Darren decided: **personal launch, no LLC and no lawyer**
for the soft launch; Core + Governance on mainnet; Ed25519 manifest signing key held by Darren; owner approves updates on
the local page; Z640 as the initial relay; separate testnet and clean mainnet GitHub repositories.

## 0. Decide (Darren)
- [x] Contract setup: **Core + Governance**, matching Base Sepolia.
- [x] Personal launch (no LLC, no lawyer) for the soft launch.
- [x] Release signing: free **Ed25519** manifest key held by Darren.
- [x] Updates: **ReleaseAdopter** asks the owner on the local setup page before applying an update.
- [x] GitHub: two separate repositories (testnet, clean mainnet).
- [ ] Professional contract audit: optional for the soft launch under low caps, recommended **before** raising caps.
- [ ] Launch parameters OK: 2% tip; 50 USDC/job and per session; 10,000 USDC total escrow; 100 USDC stake per wallet;
      provider dispute deposit 1 USDC; verifier deposit 5 USDC after 1 day.

## 1. Prep
- [ ] Create the **2-of-3 Safe on Base** (`docs/multisig.md`). It becomes the veto-only guardian (12 months) and the
      launch-guard arbiter; it does not own the contracts. Do a test transaction with 2 signers.
- [ ] Optional: choose a **sentinel** hot wallet (pause / release halt). Default is the Safe.
- [ ] Check the **tip wallet** (`TIP_ADDRESS` in `node/src/chain.js`) is yours and backed up.
- [ ] Create a **fresh deployer key** and fund it with **0.005 ETH** on Base.
- [ ] Get an **Etherscan API key** (covers Basescan through API V2).
- [ ] Create Darren's **Ed25519 release signing key** outside the repo:
      `node scripts/security/release-signing.mjs keygen --ed25519 --private-out <path outside the repo>`, and pin the
      printed `ed25519:...` public key in `installer/windows/install.ps1` (`$CodReleasePubKey`).
- [ ] Same day: `node scripts/mainnet-deploy.mjs --fork` and `node scripts/mainnet-broadcast-rehearsal.mjs` pass.

## 2. Deploy (only after Darren's explicit go)
- [ ] `COD_DEPLOYER_KEY=… COD_MAINNET_CONFIRM=deploy-base-mainnet COD_ALLOW_MAINNET=8453 node scripts/mainnet-deploy.mjs --broadcast --rpc https://mainnet.base.org --safe 0xSAFE`
- [ ] No Safe accept-ownership step: ParamRegistry owns the core contracts.
- [ ] `node scripts/mainnet-deploy.mjs --verify` and `node scripts/safe.mjs verify --network base` report OK.
- [ ] Verify the 12 contracts on Basescan.
- [ ] Commit `networks/base/chain.json`. Send the deployer's leftover ETH back and retire that key.

## 3. Release for users
- [ ] Create the clean mainnet GitHub repository and put the reviewed mainnet code there (separate from the testnet repo).
- [ ] Build: `COD_RELEASE_SIGNING_KEY=<Ed25519 key> node scripts/build-release.mjs --mainnet`. Check the zip says
      Base mainnet / real USDC and has no testnet, faucet or "no real money" wording.
- [ ] Initial relay: the Z640 workstation wss relay listed in `network.json`.

## 4. Smoke test with real money (about 30 minutes)
- [ ] Provider: stake 1 USDC, serve one model.
- [ ] Buyer (~2 USDC): 0.10 USDC job → release. Check provider and tip amounts on Basescan.
- [ ] Seed **3 verifiers** (each needs about 2 x job + 2 x bond free stake, about 22 USDC for a 10 USDC job; 5 USDC each
      is enough for jobs up to about 2 USDC) and run one dispute on a tiny job.
- [ ] Pause with the sentinel, check new jobs are refused, unpause.

## 5. Soft launch (2–4 weeks, invite only)
- [ ] Keep the caps as deployed. Invite 5–20 known people. Tell them cashing out needs a tiny amount of Base ETH for gas.
- [ ] Watch daily: escrow balance vs. the 10,000 cap, disputes, slashes, failed jobs, provider uptime, gas use.
- [ ] Incident plan: **pause first** (sentinel), then investigate. Payouts, refunds and withdrawals keep working while paused.
- [ ] Updates: endorse a release through governance only after review; nodes ask their owner before applying it.

## 6. Raise the caps
- [ ] Only after the soft-launch exit criteria (and ideally an outside audit), through governance (ParamRegistry), in
      steps of about 2–5×.

## 7. Advertise
- [ ] Landing page / README: what it is, how to earn, how agents buy, fees (2%), risks, contract addresses, Safe address.
- [ ] Earnings claims must be honest and typical (FTC).
