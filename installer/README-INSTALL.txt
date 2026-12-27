Compute on Demand - buy and sell AI compute from LM Studio's chat
=================================================================
BASE MAINNET: this release uses REAL USDC and REAL Base ETH. Soft-launch limits: 50 USDC per job, 50 USDC per session, 10,000 USDC total in escrow. Only hold coins you can afford to lose, and keep more coins than you plan to spend. Withdrawing / cashing out needs a tiny amount of Base ETH for gas.

What you need
  - Windows 10 or 11 (64-bit)
  - LM Studio 0.3.17 or newer, with a chat model that supports tools (Qwen 3, Qwen 2.5, Llama 3.1 instruct)
  - Node.js 22 or newer (the installer offers to install it for you)
  - Your own wallet address on Base (MetaMask, Coinbase Wallet, Rabby...) for withdrawals

Install
  1. Extract this whole zip (right-click > Extract All).
  2. In LM Studio: Developer tab > load a chat model > Start Server.
  3. Double-click Install-ComputeOnDemand.cmd.
     If Windows shows "Windows protected your PC", click "More info" > "Run anyway" (the scripts are not code-signed yet).
     The installer checks every file against MANIFEST.sha256 and stops if anything was changed; it prints the
     manifest's SHA-256, which should match the second line of the .sha256 file published with the zip.
  4. A setup page opens in your browser. It finds LM Studio by itself and picks Buy and Sell if
     LM Studio is running, otherwise Buy only. Check the summary of the defaults, enter your
     withdraw address (0x...) and click Confirm. That is all: wallets are created, LM Studio is
     connected, selling starts, and no tokens are requested automatically (you fund the wallets yourself with real USDC and Base ETH).
     Anything else (LM Studio port or token, Buy/Sell, idle-only selling, spending limits,
     start at login, an optional owner passphrase) is under "Customize / Advanced".
     You can also let your AI chat set it up: add the compute-on-demand MCP server and ask
     "set up compute-on-demand". The chat opens the same local page; you still enter the
     withdraw address yourself there, never in the chat.
  5. Restart LM Studio. In a chat, switch on the compute-on-demand tools (Program panel on the right) and try:
       "Use compute-on-demand: what's my seller status and wallet balance?"
       "Get a market_quote for llm_chat, then run_job llm_chat with 'Write a haiku about GPUs', max price $0.002."
       "Pause selling" / "Resume selling" / "How much have I earned?"

Selling runs in the background and starts by itself when you log in (tray icon: status, pause, resume,
start, stop). It waits for LM Studio, and offers whatever chat model LM Studio has loaded.

If you did not choose an owner passphrase during setup, the first owner change (changing the withdraw
address, raising spending limits or exporting a key) opens a local approval page where you create one.
Your passphrase protects your wallets: it is needed to change the payout address, raise spending limits or
export a key. Never type it into a chat; owner settings are in "Compute on Demand Setup" in the Start menu.

Files
  App:                %LOCALAPPDATA%\ComputeOnDemand\app
  Wallets & settings: %USERPROFILE%\.compute-on-demand   (kept when you uninstall, unless you choose to delete them)
  Seller log:         %USERPROFILE%\.compute-on-demand\seller\seller.log

Uninstall
  Start menu > Compute on Demand > Uninstall Compute on Demand. It removes the app, the login launcher and the
  compute-on-demand entry in LM Studio's mcp.json (your other tools stay). Wallets are kept unless you type DELETE.

Finding other people
  The public relay is built in (network.json), so nothing needs to be configured. Computers on the same home
  network find each other automatically, and computers on different networks meet through the public relay,
  so users can trade over the internet. This works only while the relay's host is online.

Funding your wallets (real money)
  Send real USDC on Base to the buyer wallet address (shown by wallet_balance) to buy jobs, and keep a
  little Base ETH in each wallet for gas. Mainnet has no free test tokens.