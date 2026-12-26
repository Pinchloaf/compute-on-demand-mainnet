Compute on Demand - buy and sell AI compute from LM Studio's chat
=================================================================
TEST NETWORK ONLY (Base Sepolia): no real money is used.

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
     connected, selling starts, and free test tokens are requested in the background.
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
  so testers can trade over the internet. This works only while the relay's host is online.

Getting free test tokens (for the AI model)
  On Base Sepolia the LM Studio model can fund the wallets itself. Ask it, for example:
    "Use compute-on-demand: check wallet_balance, and if USDC or ETH is low call testnet_faucet."
  testnet_faucet asks a free public faucet (no sign-in, no captcha) to send 0.05 test USDC and
  0.0005 test ETH to this PC's wallet, once per coin per address per 24 hours. Use wallet "seller"
  for the seller wallet. If the faucet is rate-limited or the model needs more, a person can use
  https://faucet.circle.com/ (test USDC, choose Base Sepolia) or a Base Sepolia ETH faucet listed at
  https://docs.base.org/get-started/get-funds with the wallet address.
