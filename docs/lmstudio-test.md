# LM Studio buy test (Windows, Base Sepolia testnet)

LM Studio's chat agent buys an `llm_chat` job through `cod-node mcp`. A provider node on the same PC serves it with your LM Studio model, and the payment goes through the real escrow contracts on Base Sepolia (test USDC; 2% tip to the tip wallet).

Why both nodes are on one PC: a node can only be reached from another PC if it has a public address (a VPS, a port-forwarded router, or a public starter/relay node). The build box has none, so its nodes can't be reached from your PC. The contracts, escrow, tip and MCP flow are the same either way.

Contracts: [`networks/base-sepolia/chain.json`](../networks/base-sepolia/chain.json). Helper: `node/scripts/lmstudio-test.mjs`. Homes: `%USERPROFILE%\.cod-provider` and `%USERPROFILE%\.cod-buyer`.

## 1. Install (once)

Node.js 22+ (`winget install OpenJS.NodeJS.LTS`). Then in PowerShell:

```powershell
cd G:\AIWorkSpace\compute-on-demand\node
npm ci
cd ..
node node\scripts\lmstudio-test.mjs setup
```

## 2. Approve and create the wallets (PC owner)

```powershell
$env:COD_LMS_PAYOUT = "0xYourOwnBaseAddress"   # required: where withdrawals go (fixed when the wallets are created)
node node\scripts\lmstudio-test.mjs consent
```

Review the limits (LLM chat and CPU tasks only, one job at a time, not idle-only), type `I AGREE`, then choose an owner passphrase. It creates two encrypted wallets, one for the provider and one for LM Studio's buyer agent, and prints their addresses. Withdrawals go to the `COD_LMS_PAYOUT` address (there is no default).

For other people (and for a one-click setup), use the easy installer instead: [easy-install.md](easy-install.md).

Send both addresses to get test ETH (gas) and test USDC (the buyer's spending money). Check with `node node\scripts\lmstudio-test.mjs status`.

## 3. LM Studio

**Port and API key.** The LM Studio server port is whatever the Developer tab shows (default 1234; yours may differ, e.g. 1235), and if "Require authentication" is on you need an API token (Developer → Server settings). Tell the helper before step `setup` (re-run `setup` any time; it checks LM Studio and prints the models it sees):

```powershell
$env:COD_LMS_URL = "http://127.0.0.1:1235"      # your port
$env:COD_LMS_API_KEY = "<LM Studio API token>"   # only if authentication is on
node node\scripts\lmstudio-test.mjs setup
```

`setup` prints `lmStudioProbe`; it must say `"ok": true` and list your model, otherwise the provider has no LLM offer and bids stay unfilled.

1. Developer tab: load a chat model that supports tool use (Qwen 2.5 / Qwen 3 / Llama 3.1 instruct) and **Start Server** (port 1234).
2. Start the provider in its own PowerShell window and leave it open:

   ```powershell
   cd G:\AIWorkSpace\compute-on-demand
   node node\scripts\lmstudio-test.mjs provider
   ```

   It should print `"status": "earning"` with your LM Studio model under `/cod/llm/<model>`.
3. Print the MCP entry: `node node\scripts\lmstudio-test.mjs mcp-entry`. In LM Studio open **Program → Install → Edit mcp.json** and add the `compute-on-demand` block inside `mcpServers` (keep your other servers). Save. Turn on the `compute-on-demand` tools in the chat.

## 4. Buy

New chat, then type:

> Use the compute-on-demand tools. Call market_quote for llm_chat with the model `<your model id>`, then run_job llm_chat with that model and the message "Write a haiku about GPUs", max price $0.002. Show me the result, the price, the tip line and the transaction links.

LM Studio asks to allow each tool call; allow them. Expect `status: "Paid"` and three BaseScan transactions (create, commit, release). `earnings_summary` shows what the buyer spent; the provider window logs the job.

## Stop / clean up

Ctrl+C in the provider window. Remove the `compute-on-demand` block from mcp.json. The test wallets live in the two home folders.
