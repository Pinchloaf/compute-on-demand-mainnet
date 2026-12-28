# Self-running relay network (no paid seed servers)

Every node, provider or buyer, is part of the relay network. Nothing has to be rented.

| Part | What it does | Default | Opt out / tune |
|---|---|---|---|
| UPnP port mapping (`@libp2p/upnp-nat`) | asks the home router to forward the node's TCP/UDP ports; the mapped address is then checked by AutoNAT | on (off in LAN/demo mode) | `COD_UPNP=0` |
| AutoNAT v2 (`@libp2p/autonat-v2`) | other peers dial the node back on a separate connection to confirm its public address | on | `COD_AUTONAT=0` |
| Automatic relay mode | a node whose public address is confirmed by AutoNAT, or whose owner announces one (`COD_ANNOUNCE`), turns on circuit-relay v2 server mode and logs `[relay] RELAY MODE ON (...)` | on | `COD_AUTO_RELAY=0` (or `COD_RELAY_SERVER=0`) |
| Home-PC caps for automatic relays | 32 reservations, 32 inbound hop streams, 64 relayed connections; per relayed connection 1024 MiB / 60 min | | `COD_RELAY_MAX_RESERVATIONS`, `COD_RELAY_MAX_HOP_STREAMS`, `COD_RELAY_MAX_CIRCUITS`, `COD_RELAY_DATA_MB`, `COD_RELAY_MINUTES` |
| Relay discovery | relays advertise on gossip (`/cod/relays/1`, every 5 min) and the DHT (`/cod/relay`); peers that speak the hop protocol are also candidates | on | |
| Reservations | a node behind NAT keeps 2 reservations on discovered relays (plus any configured `COD_RELAYS` / bootstrap relay), re-checks every 15 s, replaces a relay that disappears, backs off a failing relay for 60 s | 2 | `COD_RELAY_RESERVATIONS` (0-3) |
| QUIC (`@chainsafe/libp2p-quic`) | UDP transport next to every TCP listener (same port) | on | `COD_QUIC=0` |
| DCUtR | upgrades a relayed connection to a direct one where possible | on | |
| Persisted peer store | peers, their addresses (kept 7 days) and DHT records live in `COD_NODE_HOME/peerstore`; at start, and whenever a node has no peers, it dials the bootstrap list, then peers from earlier runs | on (needs a node home) | `COD_PERSIST_PEERS=0` |
| Bootstrap | `"bootstrap"` list in the network's `chain.json` (empty until the first seed exists); `node.json` / `COD_BOOTSTRAP` override it | | |
| Seed discovery | peer exchange (`/cod/seeds/1.0.0`), on-chain seeds (registry `meta`, opt-in to write) and a signed seed list from HTTPS mirrors, tried after the peer store; see [seed-discovery.md](seed-discovery.md) | on | `COD_SEED_ADVERTISE=0`, `COD_SEED_EXCHANGE=0`, `COD_SEED_MIRRORS`, `COD_SEED_KEYS` |
| Public libp2p bootstrap fallback | if nothing else answers, dial the public `bootstrap.libp2p.io` nodes; they do not run the cod DHT, so they never list cod peers, but they give the node its observed address and AutoNAT checks | on (off in LAN mode) | `COD_PUBLIC_BOOTSTRAP=0` |

Starters (`cod-node starter`) and `cod-node bootstrap --relay` stay explicit relays with the larger caps (128 reservations) and announce their public NIC address at once.

## Hole punching: what upgrades and what doesn't (tested 2026-12-03)

* **One side public, other side behind NAT: upgrades.** DCUtR has the NATed side dial the public side directly (connection reversal). Tested: a public buyer's relayed connection to a NATed provider became a direct TCP connection about 0.5 s after the first request.
* **Both sides behind NAT: stays relayed.** js-libp2p cannot hole-punch here today:
  * TCP: Node.js can't dial out from the listening port (no `SO_REUSEPORT` on outgoing sockets), so the NAT's mapping for the dial never matches the address the peer was told.
  * QUIC: `@chainsafe/libp2p-quic` 2.x dials from a separate client socket that can't accept incoming connections, and DCUtR only offers *verified* addresses (a NATed node has none). The observed QUIC address points at the client socket.
  * WebTransport has no Node.js server.
  So NAT-to-NAT jobs go through a relay, with the 1 GiB / 60 min limits and chunked, resumable results. Every node behind UPnP or a forwarded port is a potential relay, so capacity grows with the network.
* UPnP routers: the mapped address is confirmed by AutoNAT. When AutoNAT is off, the router's mapping is trusted as is. NAT-PMP-only routers are not covered by `@libp2p/upnp-nat`; forward the port by hand.

## Safety notes

* An automatic relay only forwards encrypted libp2p streams between two peers. It sees who talks to whom and how much, not the job contents. Its traffic is capped per connection and per node (see above).
* Relay adverts are signed gossip. Only public, non-circuit addresses that end in the sender's own peer id are accepted, at most 8 per advert. At most 200 relays are remembered.

## Tests

* `node/test/relaynet.test.js`: env switches, address checks, the gated relay server (on only when public; opt-out stays off).
* `node/test/relaynet-ns.test.js`: a simulated internet in unprivileged namespaces (`node/test/netsim/net.sh`): 3 public nodes, 2 home NATs. It checks that:
  * the public nodes turn relay mode on by themselves;
  * the NATed provider keeps 2 reservations;
  * a buyer behind the other NAT finds it on the DHT and reaches it through a relay;
  * after one relay is killed, the provider moves to the new relay and stays reachable;
  * a public buyer gets a direct connection through DCUtR;
  * a restarted buyer rejoins from its peer store while the only bootstrap node is down.
  It needs `unshare`/`nsenter` and iptables (`COD_NETSIM_IPTABLES=<path>`), and is skipped otherwise.

## Auto-relay hardening and self-sustaining bootstrap (testnet-auto-relay)

* **Opt out:** `--no-auto-relay` (any `cod-node` command), `COD_AUTO_RELAY=0`, or `"autoRelay": false` in `node.json`. An opted-out public host never turns on the circuit-relay v2 server.
* **Per-peer hop rate limit** on automatic relays: 30 hop requests (RESERVE / CONNECT) burst, then 30 per minute per peer (`COD_RELAY_PEER_HOP_BURST`, `COD_RELAY_PEER_HOPS_PER_MIN`; 0 disables). The existing caps stay: 32 reservations, 32 inbound hop streams, 64 relayed connections, 1024 MiB / 60 min per relayed connection.
* A host that stops being publicly reachable has relay mode withdrawn again, so NAT'd hosts do not advertise relay service.
* **Join order without the hardcoded bootstrap:** persisted peer store, then the local verified seed cache (`seeds.json`, pruned after 3 failed join dials, atomic 0600 writes), then the shipped bootstrap list **in parallel with** on-chain ProviderRegistry seeds (`meta` `seed=<multiaddr>`, peer id must match the registered one) and the signed mirror list, then public libp2p bootstrap as last resort.
* **Discovered address checks:** public addresses only outside LAN networks (loopback, link-local, RFC 1918, CGNAT / Tailscale 100.64/10 rejected); DNS names are resolved and every answer must be public; `/dnsaddr` is refused from discovered sources; the answering peer must match the `/p2p/<id>` in the address; discovered dials run at most 4 at a time (`COD_SEED_DIAL_CONCURRENCY`, max 8). On LAN-only networks (`lan: true`) on-chain LAN / loopback seeds are allowed.
* **Hub dashboard:** each node writes `COD_NODE_HOME/relay-health.json` every 30 s (`COD_RELAY_HEALTH=0` disables). The local hub serves `GET /api/v1/relay-health` (bounded, sanitized) and the **Relay & Network Health Map** page at `GET /relay-health` (inline SVG, no external resources).

Contract note: ProviderRegistry has no multiaddr field. It stores `peerId` and free-form `meta` (<= 256 bytes), so discovery uses the existing `seed=` token in `meta`. No contract change.
