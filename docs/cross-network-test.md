# Cross-network test (provider on a home PC, buyer on another network)

Goal: prove a provider behind a home router and a buyer on a different network can trade through a **public circuit relay v2**, on Base Sepolia (test USDC only).

Facts that shape the setup (checked 2026-12-03):
* The build box has no inbound at all (NATed, egress is an HTTPS proxy: only TLS/WebSocket to hostnames on port **443** works; raw TCP, port 4443, cloudflared and ssh tunnels fail). It can **dial** `/dns4/<host>/tcp/443/wss/...` (verified with the repo's libp2p stack), so a relay must offer **wss on 443**.
* Darren's PC can run `cloudflared` (quick tunnels need no account) and has outbound everything.

**Since the relay network (docs/relay-network.md), no rented relay is needed:** the first seed is Darren's PC (`xnet.mjs seed`, below). The quick tunnel is still needed for the build box, because the box can only reach HTTPS (wss on 443).

### Seed: Darren's PC as the network's first seed and relay

1. Router: forward **TCP 4001 and UDP 4001** to this PC (or enable UPnP on the router; then step 1 happens by itself). Windows Defender Firewall: allow inbound TCP+UDP 4001 for `node.exe` (accept the prompt the first time, or `New-NetFirewallRule -DisplayName "cod 4001" -Direction Inbound -Protocol TCP -LocalPort 4001 -Action Allow` and the same with `-Protocol UDP`, in an admin PowerShell).
2. Run (LM Studio server on, provider wallet with test ETH):

   ```powershell
   cd G:\AIWorkSpace\compute-on-demand
   $env:XNET_PUBLIC_IP = (Invoke-RestMethod https://api.ipify.org)
   node node\scripts\xnet.mjs seed
   ```

   Expect `[relay] RELAY MODE ON (owner announced a public address ...)`. It prints the two seed multiaddrs for `chain.json` `"bootstrap"` and a `COD_BOOTSTRAP=/dns4/<random>.trycloudflare.com/tcp/443/wss/p2p/<id>` line for the box.
3. Check from outside that port 4001 is open (for example an online open-port checker on your public IP, port 4001). Then send the printed lines; the multiaddrs go into `networks/base-sepolia/chain.json` `"bootstrap"` (a home IP can change: re-run step 2 and update it, or use a dynamic-DNS name as `/dns4/<name>/tcp/4001/p2p/<id>`).
4. Box buyer: `COD_NODE_HOME=/workspace/cod-work/xnet/buyer COD_BOOTSTRAP='<wss line>' node node/scripts/xnet-buyer.mjs` (direct to the seed through the tunnel).

Two ways to get a public relay without the seed:

| | Relay | Needs |
|---|---|---|
| **A. PC quick tunnel (today, free, no sign-up)** | starter/relay runs on Darren's PC behind a Cloudflare quick tunnel `wss://<random>.trycloudflare.com`; the provider also runs on the PC and reserves a slot on it. Buyer traffic: box -> Cloudflare -> PC relay -> PC provider (a real relayed `/p2p-circuit` connection across two networks). URL changes on every start. | cloudflared (already at `C:\Users\Pinchloaf\cloudflared\cloudflared.exe`) |
| **B. VPS relay (permanent)** | `deploy/relay/` + [relay-vps.md](relay-vps.md): Hetzner / Oracle VM, wss on 443 + TCP 4001, stable address in `chain.json`. | VM (Hetzner ~EUR 4/month; Oracle Always Free) |

## A. Run it

### 1. PC (Darren's PowerShell, leave the window open)

Prereq: the PC is on a commit that has `node\scripts\xnet.mjs` (see the bundle step in the hand-off), LM Studio server is running with a model loaded (port 1235 as in `~\.cod-provider\worker\config.json`; if it needs a key set `$env:COD_LMS_API_KEY` first), and the provider wallet has a little test ETH for gas (`node node\scripts\lmstudio-test.mjs status` shows both wallets).

```powershell
cd G:\AIWorkSpace\compute-on-demand
node node\scripts\xnet.mjs pc
```

It starts the tunnel, the relay and the provider and prints `COD_BOOTSTRAP=/dns4/<random>.trycloudflare.com/tcp/443/wss/p2p/<relay id>`. Send that one line to the buyer side. Optional: `$env:XNET_STAKE="0.01"` first, to run the provider with a dispute deposit (needs that much test USDC in the provider wallet; without it the buyer must use `disputable:false`).

### 2. Buyer (box)

```bash
cd /workspace/compute-on-demand
COD_NODE_HOME=/workspace/cod-work/xnet/buyer COD_BOOTSTRAP='<line from the PC>' node node/scripts/xnet-buyer.mjs
```

It checks the balance, waits until the provider shows up via the DHT (its address should be a `/p2p-circuit` one), then runs two paid `llm_chat` jobs (a short one and a ~400-token one) and prints the escrow/BaseScan transactions.

### What to look for
* `discover_providers` -> `addrs` contains `/p2p-circuit/` (the path is through the relay, not direct).
* `run_job` -> `status: "Paid"` for both jobs.
* Provider window: job accepted/served logs; relay window: reservation + circuit traffic.

Dry run of `xnet.mjs`/`xnet-buyer.mjs` on one machine (`xnet.mjs pc --local`, loopback, no tunnel) passed a paid job on 2026-12-03; loopback mode connects directly so it does not prove the relay path.
