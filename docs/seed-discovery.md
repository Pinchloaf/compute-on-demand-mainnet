# Seed discovery: joining the network without any one PC

A node needs one live peer to join. The network must not depend on the first node (or any address shipped with the
installer) staying online. Since `seed-list` (2026-12-06) a node with no peers tries, in order:

| # | Source | Where it comes from | Trust |
|---|--------|---------------------|-------|
| 1 | Shipped bootstrap | `network.json` / `chain.json` `bootstrap`, `node.json`, `COD_BOOTSTRAP` | whoever ships the release |
| 2 | Own cache | persisted peer store + `COD_NODE_HOME/seeds.json` (seeds learned by peer exchange or an earlier list) | verified by this node, or hints |
| 3a | On-chain | ProviderRegistry entries whose `meta` carries `seed=<multiaddr>` | the `/p2p/<id>` must equal the peer id that wallet registered; staked first |
| 3b | Signed seed list | `seedMirrors` (HTTPS) in `network.json`, signed by a key in `seedKeys` | Ed25519 signature by a shipped key |
| 4 | Public libp2p bootstrap | `bootstrap.libp2p.io` | observed address / AutoNAT only (they do not speak `/cod/*`) |

3a and 3b are fetched in parallel and merged (on-chain first), at most 2 seeds per /24 (IPv6 /48, DNS name) so one
operator minting peer ids cannot fill the list.

## Peer exchange (`/cod/seeds/1.0.0`)

Once a node is connected to any cod peer it asks it for seeds (at most once per peer per 30 min, two requests at a time;
every 5 min it also asks connected peers it has not verified yet, and re-checks a few known seeds).

The answer has two parts:

- `self`: the peer itself, **only if it is a seed candidate**: its address was confirmed dialable from the internet by
  AutoNAT v2 for at least `COD_SEED_MIN_UPTIME_MIN` (default 30) minutes, or the owner announced a public address
  (`COD_ANNOUNCE`, e.g. a VPS or a forwarded port), and it has not opted out (`COD_SEED_ADVERTISE=0`).
- `seeds`: up to 16 seeds the peer has **verified itself** in the last 24 h.

The requester only records a peer as a verified seed after reaching it directly at the advertised address (an existing
outbound connection to it, or a fresh direct dial). Third-party entries are stored as *hints*: dialed when the node needs
peers, never passed on until the node verifies them itself. So a peer cannot vouch for made-up addresses, and a node
that opted out never spreads (nobody can verify a self-advert it never makes).

Limits on the answering side: 2 requests per peer per 5 min, 6 per minute per public IP, 60 per second overall; the
request is at most 1 KiB, the answer at most 16 seeds x 4 addresses x 300 characters.

## Privacy

- Seeds are plain transport addresses: no relay circuits, no LAN (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7,
  `.local`), no loopback / link-local, anywhere, ever, on internet networks.
- LAN-only networks (`lan: true`; the installer ships `lan: false` since 2026-12-25): LAN addresses are exchanged only with a requester on a LAN
  connection (loopback only with a requester on loopback, i.e. the same machine), never with one on the internet.
- `COD_SEED_ADVERTISE=0`: never list yourself as a seed (you still use seeds). `COD_SEED_EXCHANGE=0`: no peer exchange at all.
- On-chain seeds are **opt-in** (`COD_SEED_ONCHAIN=1`) because an address on-chain is public for good. Only a public
  address the owner announced (`COD_ANNOUNCE`) is written; the provider adds `seed=<addr>/p2p/<id>` to its registry
  `meta` at registration (or updates it). Reading on-chain seeds is on by default (`COD_SEED_ONCHAIN_READ=0` turns it off).

## Publishing a signed seed list (starter operators)

```bash
# once: create the network signing key (0600 file in COD_NODE_HOME; only the PUBLIC key is printed)
cod-node seeds keygen                                   # -> { publicKey: "ed25519:..." }
# put publicKey into network.json "seedKeys" (and chain.json "seedKeys") of the next release

# on the starter (it records verified seeds in COD_NODE_HOME/seeds.json while it runs):
cod-node seeds show
cod-node seeds export --sign --out seeds.json           # itself + seeds up >= 1 h, public only, expires in 14 days
cod-node seeds verify seeds.json                        # check before uploading
# upload seeds.json to every mirror listed in network.json "seedMirrors" (any static HTTPS host)
```

Options: `--include ADDR,..` (add known-good addresses by hand), `--days N` (<= 30), `--max N`, `--min-age-min N`,
`--chain-id N`, `--key FILE` (or `COD_SEED_KEY_FILE`), `--allow-lan` (LAN-only networks only). Re-export and upload at
least weekly: lists expire (max 31 days) and nodes refuse a list older (lower `seq`) than one they have already seen.

What nodes check: signature by a key in `seedKeys`, `v: 1`, chain id (and network name when both set), not issued in
the future (10 min skew), not expired, lifetime <= 31 days, `seq` not lower than the last accepted one, size <= 64 KiB,
HTTPS (plain HTTP only for loopback or `COD_SEED_ALLOW_HTTP=1`), no redirects, each address sanitized as above.

A hijacked mirror can withhold the list or serve an old one up to the `seq` a node already saw; it cannot add, change or
reorder seeds. Losing the signing key means a new key has to ship in a release; several keys can be listed.

## Settings

| Variable | Default | Meaning |
|----------|---------|---------|
| `COD_SEED_ADVERTISE` | 1 | 0 = never advertise this node as a seed |
| `COD_SEED_EXCHANGE` | 1 | 0 = no `/cod/seeds` protocol |
| `COD_SEED_MIN_UPTIME_MIN` | 30 | minutes of confirmed reachability before advertising |
| `COD_SEED_MIRRORS` / `COD_SEED_KEYS` | from network.json / node.json / chain.json | comma-separated |
| `COD_SEED_ONCHAIN` | 0 | 1 = write `seed=` into the on-chain meta (public address from `COD_ANNOUNCE`) |
| `COD_SEED_ONCHAIN_READ` | 1 | 0 = do not read on-chain seeds |
| `COD_SEED_PER_SUBNET` | 2 | seeds per /24 in merged lists |
| `COD_SEED_ALLOW_HTTP` | 0 | 1 = allow plain-HTTP mirrors (testing) |

## Contract note

No contract change was needed: the registry already stores `peerId` + free-form `meta` (<= 256 bytes). A dedicated,
cheaper-to-scan seed field or event (e.g. `SeedUpdated(wallet, multiaddr)` with its own size cap) would be cleaner and
could be added in the audited contract batch; until then `meta` works.

## Tests

`node/test/seeds.test.js` (units), `node/test/seeds-net.test.js` (loopback: bootstrap dies, a new node joins via the signed
list, tampered mirror refused, rejoin from cache, opt-out), `node/test/seeds-ns.test.js` (network namespaces with public
addresses: AutoNAT candidates, public-only export, join via mirror after the first node dies, exchange to a second newcomer).

## testnet-auto-relay change

The join order is now: peer store, local seed cache, then the shipped bootstrap list in parallel with on-chain / signed-list seeds (bootstrap kept as a fallback seed), then public libp2p bootstrap. Discovered addresses are DNS-checked (all answers must be public) before dialing. See [relay-network.md](relay-network.md).
