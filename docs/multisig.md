# Multisig ownership (Safe on Base mainnet)

On mainnet the contracts are owned by a **2-of-3 Safe**, not by one key. A single stolen or lost
key can't change fees, limits, dispute windows or the arbiter, and it can't lock the owner out.

What the owner can and can't do is listed in `docs/security-audit-2026-12-03.md` under "Owner powers".
Nobody, the Safe included, can move escrowed funds or stakes outside the job and slash rules.

## 1. Create the Safe (about 10 minutes, about $0.05 of ETH on Base)

1. Open https://app.safe.global, connect signer #1's wallet and pick the **Base** network
   (chain id 8453; check this, since the Safe address is per network).
2. Choose "Create new Safe", name it (for example `cod-owner`) and add the three signer addresses below.
3. Set the threshold to **2 out of 3**.
4. Pay the creation fee from signer #1. Copy the Safe address `0x…`; this is `--safe` for the deploy.
5. Send it a test transaction: on the Safe, queue a 0 ETH transfer to itself, sign it with a second
   signer and execute it. This confirms that two signers can actually act before the Safe owns anything.

### Signers

| # | What | Where it lives |
|---|---|---|
| 1 | Darren's **hardware wallet** (Ledger/Trezor) | Day-to-day signer |
| 2 | A second wallet of Darren's on a **different device** (a second hardware wallet, or a mobile wallet) | Kept separate from #1 |
| 3 | A **backup**: a trusted person's wallet, or a key whose seed is on paper in a safe | Only used if #1 or #2 is lost |

Rules:
- Three different seeds. Never reuse the **deployer key**, the **pauser key**, a node/agent wallet
  (`~/.cod`) or the tip wallet as a signer.
- Any two signers can replace a third (Safe → Settings → Owners), so losing one key is recoverable.
  Losing two is not, so keep #3 offline and somewhere else.
- Write the three addresses and the Safe address in your password manager.

### Pauser (hot key)

A separate plain wallet (not a signer) can **only pause** new jobs, new sessions, and new provider
registrations and stakes. It cannot unpause or change anything else, and payouts, refunds, disputes,
unstaking and withdrawals keep working while paused. Keep it somewhere you can reach fast, for example
a mobile wallet with a little ETH. Only the Safe can unpause.
To replace it, the Safe calls `setPauser` on the escrow and the registry.

## 2. Deploy with the Safe as owner

`node/scripts/mainnet-deploy.mjs --broadcast --safe 0xSAFE --pauser 0xHOT` (see `docs/mainnet-deploy.md`)
deploys from a throwaway deployer key, sets the launch parameters, and calls `transferOwnership(Safe)` on
ProviderRegistry, Reputation and JobEscrow. QualityRatings has no owner.

Ownership is **two-step**: until the Safe accepts, the deployer is still the owner and the Safe is only
`pendingOwner`. The script also writes `networks/base/safe-accept-ownership.json`.

The same flow works for any network: `node src/cli.js deploy --owner 0xSAFE --pauser 0xHOT …` (testnet).

## 3. Accept ownership from the Safe (Transaction Builder)

1. app.safe.global → your Safe → **Apps → Transaction Builder**.
2. Drag in `networks/base/safe-accept-ownership.json` (3 calls: `acceptOwnership()` on Registry,
   Reputation and Escrow). Check that the three `to` addresses match `networks/base/chain.json`.
3. Create the batch, sign it with signer #1, then sign and execute it with signer #2.
4. Verify:
   ```
   cd node && node scripts/safe.mjs verify --network base
   ```
   It prints `ok: true` only when `owner()` is the Safe and `pendingOwner()` is zero on all three
   contracts, and the Safe has threshold ≥ 2. After that the deployer key has no powers and can be emptied
   and discarded.

To regenerate the batch at any time: `node scripts/safe.mjs accept --network base` (rewrites
`networks/base/safe-accept-ownership.json`; `--out f.json` for another path).

## 4. Owner operations later (raise limits, tip, pause …)

Every owner change is a Safe transaction. Build the JSON for the Transaction Builder with `safe.mjs`.
It prints the target and calldata and writes the file; without `--out` it writes `networks/base/safe-<contract>-<fn>.json`:

```
cd node
node scripts/safe.mjs ops                                     # list owner functions per contract
# raise launch limits to 100 USDC/job, 100/session, 50,000 total escrow (USDC has 6 decimals)
node scripts/safe.mjs op --network base --contract escrow   --fn "setLimits(uint256,uint256,uint256)" --args 100000000,100000000,50000000000 --out limits.json
node scripts/safe.mjs op --network base --contract registry --fn "setMaxStake(uint256)" --args 500000000 --out stake.json
node scripts/safe.mjs op --network base --contract escrow   --fn "setPaused(bool)" --args false --out unpause.json
```

Load the file in the Transaction Builder, check the decoded call, then have two signers sign and execute.
Common ops:

| Goal | Contract / function |
|---|---|
| Raise or lower limits | `escrow setLimits(maxJob, maxSessionHold, maxEscrowBalance)`; `registry setMaxStake(maxPerWallet)` |
| Pause / unpause new money | `escrow setPaused(bool)`, `registry setPaused(bool)` (the pauser can pause only) |
| Change the pauser | `escrow setPauser(addr)`, `registry setPauser(addr)` |
| Tip (fee) | `escrow setTip(recipient, bps)` (50–1000 bps; not retroactive) |
| Dispute deposit / verifier deposit | `escrow setProviderDisputeStake`, `registry setVerifierParams(stake, minAge)` |
| Dispute timings | `escrow setWindows(...)`. The dispute window **is retroactive**; announce changes first |
| Move ownership to a new Safe | `transferOwnership(newSafe)` from the old Safe, then `acceptOwnership()` from the new one |

Values are in USDC base units (1 USDC = 1000000).
