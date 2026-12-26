# Public relay / bootstrap node on a VPS (optional)

> **Optional.** The network runs itself: every node with a public address (UPnP or a forwarded port) becomes a relay automatically, see [relay-network.md](relay-network.md). A VPS is only worth it as an always-on seed with a stable address, or for networks that only allow HTTPS (wss on 443).

A permanent, public circuit-relay v2 + bootstrap node (the `cod-node starter`). Any NATed provider or buyer behind a home router reserves a slot on it and is reachable through it. It holds no keys and no funds; the chain config is read-only.

Needs: one small VM with a public IPv4 (1 vCPU / 1 GB is plenty), Ubuntu 22.04/24.04, inbound **22, 80, 443, 4001/tcp**. Outbound bandwidth is the cost driver: relayed jobs flow through it (limit per relayed connection: `COD_RELAY_DATA_MB` = 2048 MB and `COD_RELAY_MINUTES` = 180 in the installed unit).

## Option 1: Hetzner Cloud (account already registered with the bot email; billing/ID verification still pending)
1. Hetzner Cloud console -> new project -> Add server: **CX22** (about EUR 4/month), Ubuntu 24.04, location of choice, add your SSH key, paste `deploy/relay/cloud-init.yaml` into *User data*. (Hetzner's default firewall is open; if you attach one, allow 22, 80, 443, 4001/tcp.)
2. Note the IPv4.

## Option 2: Oracle Cloud Always Free (free; sign-up has not completed)
1. Create the account (credit card for verification, no charge), region with free capacity.
2. Compute -> Instances -> Create: image Ubuntu 24.04, shape **VM.Standard.A1.Flex** (1 OCPU / 6 GB) or `VM.Standard.E2.1.Micro`, assign a public IPv4, add your SSH key, paste `deploy/relay/cloud-init.yaml` into *Cloud-init script*.
3. **VCN -> Security List (default) -> add ingress rules** for TCP 80, 443, 4001 from 0.0.0.0/0 (Oracle blocks everything else by default; `install.sh` also opens the instance's iptables).

## Install (both options, from a machine that has the repo)
```bash
git archive --format=tar.gz -o cod.tgz HEAD node deploy networks     # or use /workspace/cod-work/xnet/cod.tgz
scp cod.tgz deploy/relay/install.sh ubuntu@<VM-IP>:/tmp/        # Hetzner user is root
ssh ubuntu@<VM-IP> 'sudo bash /tmp/install.sh'                  # waits for cloud-init to have finished (~2 min after first boot)
```
`install.sh` unpacks to `/opt/cod`, runs `npm ci --omit=dev --ignore-scripts`, writes `/etc/cod-relay.env`, installs the `cod-relay` systemd unit and a Caddy reverse proxy that gets a Let's Encrypt certificate for `relay.<ip-with-dashes>.sslip.io` (a free name that resolves to the IP; pass your own domain as the first argument if you have one), and prints:

```
Relay peer id: 12D3KooW...
  /ip4/<ip>/tcp/4001/p2p/12D3KooW...                       (PCs, raw TCP)
  /dns4/relay.<ip-with-dashes>.sslip.io/tcp/443/wss/p2p/12D3KooW...   (anything that only allows HTTPS, e.g. the build box)
```

## Adding it to the network config
Put both lines into the network's `chain.json` (`networks/base-sepolia/chain.json`) as

```json
"bootstrap": [
  "/ip4/<ip>/tcp/4001/p2p/<id>",
  "/dns4/relay.<ip-dashes>.sslip.io/tcp/443/wss/p2p/<id>"
]
```
Every node using that file now bootstraps from it by default (`COD_BOOTSTRAP` or `node.json` still override), and NATed providers reserve a relay slot on it automatically. Commit and ship the updated `chain.json` (testnet only: never put a mainnet relay into the testnet file).

## Operate
* `journalctl -u cod-relay -f`, `systemctl restart cod-relay`; peer key persists in `/var/lib/cod-relay/peer-key.pb` (back it up: it IS the relay's address).
* Dashboard (read-only) is bound to 127.0.0.1:8787: `ssh -L 8787:127.0.0.1:8787 ubuntu@<ip>`.
* Update: copy a new `cod.tgz`, re-run `install.sh` (it keeps the peer key and env).
* Test: run `node node/scripts/xnet-buyer.mjs` with `COD_BOOTSTRAP` set to the wss line, against a provider that bootstraps off the same relay.
