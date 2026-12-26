# Easy installer (Windows, Base Sepolia testnet)

Goal: a non-developer goes from a downloaded zip to buying and selling compute by chatting in LM Studio.
User steps: extract the zip, double-click `Install-ComputeOnDemand.cmd`, enter a withdraw address on a one-screen page in the browser and click Confirm, restart LM Studio.
User-facing text: [`installer/README-INSTALL.txt`](../installer/README-INSTALL.txt) (ships in the zip).

## What the user sees

1. **Installer window** (`Install-ComputeOnDemand.cmd` -> `installer/windows/install.ps1`, per user, no admin). It checks for Node.js 22+ and offers `winget install OpenJS.NodeJS.LTS` (that MSI may show a UAC prompt). It copies the app to `%LOCALAPPDATA%\ComputeOnDemand\app`, adds Start-menu entries (Setup, Uninstall) and opens the setup page.
2. **Setup page** (one screen): `node node/src/easy/cli.js setup` serves `node/src/easy/ui/wizard.html` on `127.0.0.1:<random port>`. It uses a per-run token, checks Host, refuses cross-site and missing `Origin` on POST, accepts JSON only and sends no CORS headers. Payout addresses and passphrases in the URL are refused.
   - On load it probes LM Studio on 127.0.0.1:1234 and :1235. Default mode is **Both** if LM Studio responds, otherwise **Buy only**.
   - It shows a summary of the defaults Confirm applies: detected LM Studio and mode, buyer caps $1/day, $0.05/job, $1 allowance, selling `llm_chat` + `run_cpu_task`, at most 1 job at a time.
   - One empty required field, *Withdraw address (0x...)*, and one **Confirm** button. The address is never prefilled and is never taken from the URL or from an agent. Same checks as before: valid address, not the zero address, not the network tip wallet; fixed once the wallets exist.
   - **Customize / Advanced** (collapsed): LM Studio URL and API token, Buy/Sell, idle-only selling, buyer caps (bounded by 50/5/50), start at login, and an optional owner passphrase (8+ characters, twice).
   - Confirm (`POST /api/confirm`) saves LM Studio, mode and payout, records consent (with the limits and a consent timestamp; without a passphrase hash when none was chosen), creates the wallets, writes LM Studio's `mcp.json`, enables start-at-login when selling on Windows, starts the seller, and requests free test tokens in the background (Base Sepolia only).
   - Re-opening Setup on a configured PC can change mode or the LM Studio URL; the locked withdraw address is not changed there (Owner settings only).
   - **Deferred owner passphrase**: if none was chosen, the first later owner-only action (changing the withdraw address, raising caps, exporting the key, ...) opens the local approval page, where the owner creates and confirms a new passphrase (stored in the wallet policies and the selling consent) and then approves. While no passphrase exists, that page's link is not given to the agent; the page is opened locally.

   **Agent-driven setup (MCP).** The LM Studio MCP server offers `setup_status` (configured, lmStudioDetected, mode, hasWallets, payoutSet, mcpConnected, funded, ownerPassphraseSet, missing), `setup_begin` (no arguments; starts or reuses the local setup page, opens the browser, and returns only a status message, never the URL or token; if the browser cannot be opened it points to Start menu > Compute on Demand Setup) and `setup_wait` (waits up to `wait_sec`, default 60, max 120). These work before setup.

   **Agent self-funding (Base Sepolia only).** The LM Studio MCP server tells the model in its instructions how to get test funds, and on Base Sepolia it offers the `testnet_faucet` tool.
   The model calls `wallet_balance`, then `testnet_faucet` (`asset`: `both`, `usdc` or `eth`; `wallet`: `buyer`, or `seller` for this PC's seller wallet).
   The tool sends only that wallet's public address to the free public A2AWire agent faucet (`POST https://a2awire.com/agents/faucet/invoke`, no sign-in, no captcha, no API key).
   It receives 0.05 test USDC (Circle's Base Sepolia USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`) and 0.0005 test ETH, once per coin per address per 24 h.
   The USDC request must include `"asset":"usdc"`; without it that faucet sends ETH. The tool does this.
   Low-balance `wallet_balance` results and "insufficient USDC" / gas errors also point the model at `testnet_faucet`.
   If the faucet is rate-limited or down, the model gives the owner the address and the human faucets: <https://faucet.circle.com/> (test USDC, choose Base Sepolia, CAPTCHA) and the Base Sepolia ETH faucets listed at <https://docs.base.org/get-started/get-funds>.
   The Coinbase Developer Platform faucet (ETH and USDC) needs a CDP account, and its API needs a CDP API key. Alchemy and QuickNode need a CAPTCHA and a mainnet balance or history.
   The tool and the instructions are absent on any chain other than Base Sepolia (84532).
3. **LM Studio chat**: one MCP server (`cli.js mcp`) gives the model the buyer tools and the seller controls.

## Pieces

| File | Role |
|---|---|
| `node/src/easy/paths.js` | data layout (`COD_EASY_HOME`, default `%USERPROFILE%\.compute-on-demand`: `seller\`, `seller\worker\`, `buyer\`, `settings.json`), `network.json` (testnet only; mainnet refused even with `COD_ALLOW_MAINNET`), seller/buyer environments |
| `node/src/easy/setup.js` | wizard steps as plain functions (order enforced, inputs validated before anything is written) |
| `node/src/easy/wizard.js`, `ui/wizard.html` | local web page + JSON API |
| `node/src/easy/lmstudio.js` | LM Studio detection |
| `node/src/easy/mcpjson.js` | `mcp.json` add/update/remove: backup first, merge, idempotent, JSONC tolerated, invalid JSON left alone, uninstall restores a prior entry or deletes a file it created |
| `node/src/easy/seller.js` | background seller: one per data folder (pid lock), next free port, waits ≤120 s for LM Studio, then starts earning; re-probes every 30 s and re-announces on model change; exits on Stop |
| `node/src/easy/seller-control.js` | status / start / stop / pause / resume / enable / price / earnings (chat, tray, CLI) |
| `node/src/easy/mcp-combined.js` | buyer tools + `seller_*` tools; no tool takes the owner passphrase |
| `installer/windows/*` | install, uninstall, start-at-login (`autostart.ps1` + `seller-hidden.vbs` restart loop), tray |
| `scripts/build-release.mjs` | the shareable zip |
| `network.json` | bootstrap / relays / seed mirrors + signing keys / LAN mode / seller port |

**MCP tools in LM Studio.** Buyer tools as before, minus `wallet_create`, `set_payout_address`, `export_key`, `enable_hosting`/`disable_hosting`/`hosting_status`, `start_earning`, `worker_start` and `set_ask`. `set_spend_caps` can only lower caps. On top of those: `seller_status`, `seller_start`, `seller_stop`, `seller_pause`, `seller_resume`, `seller_set_price` (owner floor up to 10x; allowed job types only), `seller_earnings` and `seller_withdraw` (to the payout address only). Changing limits, the floor, the payout address or raising caps happens in the setup page with the passphrase, never in chat.

**Network.** The seller listens on `0.0.0.0:<sellerPort>` (default 4001, or the next free port) in LAN mode with mDNS. The buyer only dials out from a loopback listener. Its bootstrap list is `network.json` **plus** this PC's own seller, never instead of it. Since 2026-12-25 the shipped `network.json` already lists the public relay, reached over WebSocket (wss) through Tailscale Funnel on port 8443, in `bootstrap` and `relays`, with `"lan": false`. So installed PCs on different networks can trade over the internet while that relay's host is online, and PCs on the same LAN still find each other by mDNS. To use a different public relay, put its multiaddr (ending in `/p2p/<id>`) in `network.json` `bootstrap` + `relays` and keep `"lan": false`. So that new installs still find the network when every listed address is offline, also fill `seedMirrors` (HTTPS URLs of a signed seed list) and `seedKeys` (the public key from `cod-node seeds keygen`); see [seed-discovery.md](seed-discovery.md).

**Late LM Studio fix (provider.js).** The on-chain capability mask was fixed at registration. A provider that started before LM Studio announced llm offers that every escrow refused with `provider lacks capability`. `ProviderNode.widenCapsOnChain()` now adds new capability bits: `updatePeer` with ETH, or `registerWithSig` (stake 0) through the relayer when gasless. It runs at most once a minute and never narrows the mask automatically. No contract change.

## Build the zip

```bash
node scripts/build-release.mjs            # -> release/compute-on-demand-<version>-win-x64.zip (+ .sha256)
```

It includes only git-tracked files from an allow-list. `node_modules` comes from the lockfile via `npm ci --omit=dev --ignore-scripts --os=win32 --cpu=x64`, so the user downloads nothing from npm and needs no build tools. The only native package is the optional win32 QUIC prebuilt, and nodes fall back to TCP without it. A secret scan refuses wallets, consent, settings, keys and PEM/private-key content.

## Tests

`node/test/easy-install.test.js` covers `mcp.json`, detection against a mock LM Studio, the wizard API including Host/Origin/token checks, order, I AGREE, passphrase and payout rules, the combined tools, seller controls, the re-probe, the pid lock, the capability widening and the installer/zip rules. Set `COD_PWSH=/path/to/pwsh` to also parse the PowerShell scripts.

`node/test/easy-install-e2e.test.js` runs on anvil. The seller starts before LM Studio, re-probes, widens its capabilities and sells. LM Studio's single MCP entry buys `llm_chat`, then pauses, resumes, prices, reads earnings and stops the seller.
