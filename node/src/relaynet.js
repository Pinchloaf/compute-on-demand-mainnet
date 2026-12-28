// Self-running relay network: every node (provider or buyer) can be a relay. No paid seed servers.
//  - UPnP port mapping (opt out: COD_UPNP=0)
//  - AutoNAT v2: a node whose address other peers confirm as publicly dialable (or whose owner announces a public
//    address with COD_ANNOUNCE) turns on circuit-relay v2 server mode with home-PC caps (opt out: COD_AUTO_RELAY=0)
//  - relays advertise themselves (DHT key /cod/relay + gossip /cod/relays/1); NATed nodes keep 2-3 reservations
//    (COD_RELAY_RESERVATIONS, default 2) on discovered relays and fail over automatically (circuit-relay transport)
//  - persisted peer store (COD_NODE_HOME/peerstore) + rejoin from previously seen peers when bootstrap is down;
//    public libp2p bootstrap nodes as a last-resort fallback (COD_PUBLIC_BOOTSTRAP=0 to disable)
import fs from "node:fs";
import path from "node:path";
import { circuitRelayServer, RELAY_V2_HOP_CODEC } from "@libp2p/circuit-relay-v2";
import { multiaddr } from "@multiformats/multiaddr";
import { peerIdFromString } from "@libp2p/peer-id";

const num = (v, d) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
export const RELAY_GOSSIP_TOPIC = "/cod/relays/1";
export const RELAY_DHT_KEY = "/cod/relay";
/** Public libp2p (IPFS) bootstrap nodes: last-resort fallback only. They do not speak /cod/kad, so they never list cod
 *  peers; they give a node its observed address and AutoNAT v2 checks until a cod peer shows up. */
export const PUBLIC_LIBP2P_BOOTSTRAP = [
  "/dnsaddr/bootstrap.libp2p.io/p2p/QmNnooDu7bfjPFoTZYxMNLWUQJyrVwtbZg5gBMjTezGAJN",
  "/dnsaddr/bootstrap.libp2p.io/p2p/QmQCU2EcMqAqQPR2i9bChDtGNJchTbq5TbXJJ16u19uLTa",
  "/dnsaddr/bootstrap.libp2p.io/p2p/QmbLHAnMoJPWSCR5Zhtx6BHJX9KiKNN6tpvbUcqanj75Nb",
  "/dnsaddr/bootstrap.libp2p.io/p2p/QmcZf59bWwK5XFi76CZX8cbJ4BhTzzA3gU1ZjYZcYW3dwt",
];

/** Settings from env (each overridable in createCodNode options). */
export function relayNetConfig(env = process.env) {
  return {
    upnp: env.COD_UPNP !== "0",
    autonat: env.COD_AUTONAT !== "0",
    autoRelayServer: env.COD_AUTO_RELAY !== "0" && env.COD_RELAY_SERVER !== "0",
    quic: env.COD_QUIC !== "0",
    reservations: Math.max(0, Math.min(3, num(env.COD_RELAY_RESERVATIONS, 2))),
    persistPeers: env.COD_PERSIST_PEERS !== "0",
    publicBootstrap: env.COD_PUBLIC_BOOTSTRAP !== "0",
    // caps for an automatic (home PC) relay; an explicit starter / --relay node keeps 128
    maxReservations: num(env.COD_RELAY_MAX_RESERVATIONS, 32),
    maxHopStreams: num(env.COD_RELAY_MAX_HOP_STREAMS, 32),
    maxRelayedConns: num(env.COD_RELAY_MAX_CIRCUITS, 64),
    // per-peer hop (RESERVE / CONNECT) rate limit on an automatic relay: burst, then refill per minute
    peerHopBurst: num(env.COD_RELAY_PEER_HOP_BURST, 30),
    peerHopsPerMin: num(env.COD_RELAY_PEER_HOPS_PER_MIN, 30),
  };
}

const PRIV4 = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;
/** A dialable-from-the-internet address: public IPv4/IPv6 or DNS name, not a relay circuit. */
/**
 * Host group of a multiaddr for relay diversity (R2-2): IPv4 /24, IPv6 /48, or the DNS name. One machine can mint any number
 * of peer ids, so "distinct peer id" is not "distinct relay".
 */
export function hostGroup(ma) {
  const m = /^\/(ip4|ip6|dns4|dns6|dns)\/([^/]+)/.exec(String(ma));
  if (!m) return String(ma);
  if (m[1] === "ip4") return "4:" + m[2].split(".").slice(0, 3).join(".");
  if (m[1] === "ip6") {
    const [head, tail = ""] = m[2].toLowerCase().split("::");
    const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
    const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    return "6:" + full.slice(0, 3).map((x) => parseInt(x || "0", 16)).join(":");
  }
  return "d:" + m[2].toLowerCase();
}
/** Exact host of a multiaddr (IP or DNS name). */
export function hostOf(ma) {
  const m = /^\/(?:ip4|ip6|dns4|dns6|dns)\/([^/]+)/.exec(String(ma));
  return m ? m[1].toLowerCase() : String(ma);
}
/**
 * Order relay candidates for reservation (R2-2): shuffled, never two on the same host (or a host we already hold a reservation
 * on), and candidates from a fresh /24 (/48, DNS name) first; same-subnet relays only fill slots nobody else can.
 */
export function diverseCandidates(cands, usedAddrs = [], rand = Math.random) {
  const list = [...cands];
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  const hosts = new Set(usedAddrs.map(hostOf)), groups = new Set(usedAddrs.map(hostGroup)), first = [], later = [];
  for (const [pid, addrs] of list) {
    const hs = [...new Set(addrs.map(hostOf))];
    if (!hs.length || hs.some((h) => hosts.has(h))) continue;
    hs.forEach((h) => hosts.add(h));
    const gs = [...new Set(addrs.map(hostGroup))];
    if (gs.some((g) => groups.has(g))) later.push([pid, addrs]);
    else { gs.forEach((g) => groups.add(g)); first.push([pid, addrs]); }
  }
  return [...first, ...later];
}

export function isPublicAddr(ma) {
  const s = String(ma);
  if (s.includes("/p2p-circuit")) return false;
  let m = /^\/ip4\/([\d.]+)\//.exec(s);
  if (m) return !PRIV4.test(m[1]);
  m = /^\/ip6\/([0-9a-f:]+)\//i.exec(s);
  if (m) return !/^(::1?$|fe8|fe9|fea|feb|fc|fd|ff)/i.test(m[1]);
  return /^\/dns(4|6|addr)?\//.test(s) && !/^\/dns\d?\/localhost\//.test(s);
}

/**
 * Per-peer token bucket for relay hop requests (RESERVE / CONNECT) on an automatic relay: one peer (or one machine
 * behind one peer id) cannot hammer the relay with hop streams. Bounded key count, oldest key evicted.
 */
export class HopRateLimiter {
  constructor({ burst = 30, perMinute = 30, maxKeys = 5000, now = () => Date.now() } = {}) {
    Object.assign(this, { burst: Math.max(1, burst), perMs: 60e3 / Math.max(1, perMinute), maxKeys, now, b: new Map(), denied: 0 });
  }
  take(key) {
    const t = this.now();
    let e = this.b.get(key);
    if (e) { e.tokens = Math.min(this.burst, e.tokens + (t - e.t) / this.perMs); e.t = t; this.b.delete(key); }
    else e = { tokens: this.burst, t };
    this.b.set(key, e);
    while (this.b.size > this.maxKeys) this.b.delete(this.b.keys().next().value);
    if (e.tokens < 1) { this.denied++; return false; }
    e.tokens -= 1;
    return true;
  }
}

/** Components view whose registrar wraps the relay hop handler with a per-peer rate limit (other protocols untouched). */
function rateLimitedComponents(components, limiter) {
  const registrar = components.registrar;
  const wrapped = {
    handle: (protocol, handler, opts) => registrar.handle(protocol, protocol === RELAY_V2_HOP_CODEC
      ? (stream, connection) => {
          if (!limiter.take(connection.remotePeer.toString())) { try { stream.abort(new Error("relay hop rate limit")); } catch {} return; }
          return handler(stream, connection);
        }
      : handler, opts),
  };
  for (const k of ["unhandle", "getProtocols", "get"]) if (typeof registrar[k] === "function") wrapped[k] = registrar[k].bind(registrar);
  return new Proxy(components, { get: (t, p) => (p === "registrar" ? wrapped : Reflect.get(t, p, t)) });
}

/**
 * circuit-relay v2 server that is only switched on when the node is confirmed public. libp2p starts services at
 * boot; this wrapper's start() does nothing until enable(). disable() withdraws the hop protocol again.
 * `hopLimiter` (optional HopRateLimiter): per-peer limit on hop requests.
 */
export function gatedRelayServer(init, { hopLimiter = null } = {}) {
  const make = circuitRelayServer(init);
  return (components) => {
    const inner = make(hopLimiter ? rateLimitedComponents(components, hopLimiter) : components);
    let on = false;
    return {
      inner,
      [Symbol.toStringTag]: "@cod/gated-relay-server",
      get reservations() { return inner.reservationStore?.reservations; },
      get enabled() { return on; },
      async start() {},
      async stop() { if (on) { on = false; await inner.stop(); } },
      async enable() {
        if (on) return false;
        on = true;
        await inner.start();
        return true;
      },
      async disable() {
        if (!on) return false;
        on = false;
        inner.reservationStore?.clear?.();
        await components.registrar.unhandle(RELAY_V2_HOP_CODEC);
        inner.started = false;
        return true;
      },
      addEventListener: (...a) => inner.addEventListener(...a),
      removeEventListener: (...a) => inner.removeEventListener(...a),
    };
  };
}

/** Runtime side of the relay network, attached to a CodNode. */
export class RelayNet {
  constructor(cod, cfg, { log = (m) => console.error(m), explicitRelay = false, announce = [] } = {}) {
    this.cod = cod;
    this.node = cod.node;
    this.cfg = cfg;
    this.log = log;
    this.explicitRelay = explicitRelay; // starter / --relay / COD_RELAY_SERVER=1: always on, not managed here
    this.ownerAnnouncedPublic = announce.some(isPublicAddr);
    this.reachable = new Set(); // public addrs AutoNAT confirmed
    this.relayOn = explicitRelay;
    this.timers = [];
    this.relaysSeen = new Map(); // peerId -> { addrs, t }
  }
  get gated() { return this.node.services.relay?.enable ? this.node.services.relay : null; }
  start() {
    const an = this.node.services.autonat;
    if (an) {
      an.addEventListener("address:reachable", (e) => { const a = e.detail.addr.toString(); if (isPublicAddr(a)) { this.reachable.add(a); this.evaluate(`AutoNAT confirmed ${a}`); } });
      an.addEventListener("address:unreachable", (e) => { const a = e.detail.addr.toString(); if (this.reachable.delete(a)) this.evaluate(`AutoNAT: ${a} no longer reachable`); });
    }
    if (this.ownerAnnouncedPublic) this.evaluate("owner announced a public address (COD_ANNOUNCE)");
    // relay adverts on gossip: remember relays, dial them when we are short of reservations
    this.cod.subscribe(RELAY_GOSSIP_TOPIC, (m, from) => this.onAdvert(m, from));
    this.every(5 * 60e3, () => this.advertise(), 20e3);
    this.every(num(process.env.COD_RELAY_TOPUP_MS, 15e3), () => this.topUpReservations(), 3e3);
    this.every(60e3, () => this.evaluate("periodic check"), 60e3);
    return this;
  }
  every(ms, fn, first = ms) {
    const t0 = setTimeout(() => { fn().catch?.(() => {}); const t = setInterval(() => Promise.resolve(fn()).catch(() => {}), ms); t.unref?.(); this.timers.push(t); }, first);
    t0.unref?.();
    this.timers.push(t0);
  }
  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } }
  publicAddrs() { return this.cod.addrs().filter(isPublicAddr); }
  async evaluate(why) {
    const g = this.gated;
    if (!g) return;
    const isPublic = this.ownerAnnouncedPublic || this.reachable.size > 0;
    if (isPublic && !g.enabled && this.cfg.autoRelayServer) {
      await g.enable();
      this.relayOn = true;
      this.log(`[relay] RELAY MODE ON (${why}). This node now relays for peers behind NAT: up to ${this.cfg.maxReservations} reservations, ${this.cfg.maxRelayedConns} relayed connections, ${Number(this.cfg.dataLimitMb)} MiB / ${this.cfg.durationMin} min per relayed connection. Reachable at: ${this.publicAddrs().join(" ") || "(confirming)"}. Opt out: COD_AUTO_RELAY=0`);
      await this.advertise();
    } else if (!isPublic && g.enabled) {
      await g.disable();
      this.relayOn = false;
      this.log(`[relay] relay mode OFF (${why}).`);
    }
  }
  async advertise() {
    if (!this.relayOn) return;
    const addrs = this.publicAddrs();
    if (!addrs.length) return;
    await this.cod.publish(RELAY_GOSSIP_TOPIC, { v: 1, addrs, t: Date.now() }).catch(() => {});
    await this.cod.provide([RELAY_DHT_KEY]).catch(() => {});
  }
  onAdvert(m, from) {
    if (!from || !m || !Array.isArray(m.addrs) || from === this.cod.peerId) return;
    const addrs = m.addrs.slice(0, 8).map(String).filter((a) => a.length < 300 && isPublicAddr(a) && a.endsWith(`/p2p/${from}`));
    if (!addrs.length) return;
    // At most 2 advertised relays per host, so one machine minting peer ids cannot flush the table (R2-2).
    const h = hostOf(addrs[0]);
    if (!this.relaysSeen.has(from) && [...this.relaysSeen.values()].filter((v) => hostOf(v.addrs[0]) === h).length >= 2) return;
    this.relaysSeen.set(from, { addrs, t: Date.now() });
    if (this.relaysSeen.size > 200) this.relaysSeen.delete(this.relaysSeen.keys().next().value);
    if (this.reservationCount() < (this.cod.discoveredRelaySlots ?? 0)) this.topUpReservations().catch(() => {});
  }
  /** Relays we currently hold a reservation on (peer ids from our /p2p-circuit addresses). */
  reservedOn() {
    return new Set(this.cod.addrs().filter((a) => a.includes("/p2p-circuit")).map((a) => a.split("/p2p-circuit")[0].split("/p2p/").pop()));
  }
  reservationCount() {
    return this.reservedOn().size;
  }
  /** Dial a relay so identify runs (protocols, observed address) and remember its addresses. */
  async dialRelay(pid, addrs) {
    const id = peerIdFromString(pid);
    await this.node.peerStore.merge(id, { multiaddrs: addrs.map((a) => multiaddr(String(a).replace(new RegExp(`/p2p/${pid}$`), ""))) }).catch(() => {});
    if (!this.node.getConnections(id).length) await this.node.dial(id, { signal: AbortSignal.timeout(10000) });
  }
  /** Candidate relays: gossip adverts, DHT providers of /cod/relay, and known peers that speak the hop protocol. */
  async candidates() {
    const c = new Map();
    for (const [pid, v] of this.relaysSeen) c.set(pid, v.addrs);
    // R3-2: DHT provider records are peer-written like gossip adverts: public addresses only (were dialed as given, so a
    // record could point NATed nodes at LAN hosts).
    for (const p of await this.cod.findProviders(RELAY_DHT_KEY, { timeoutMs: 6000, max: 10 }).catch(() => [])) {
      const addrs = (p.addrs || []).map(String).filter((a) => a.length < 300 && isPublicAddr(a)).slice(0, 8);
      if (!c.has(p.peerId) && addrs.length) c.set(p.peerId, addrs);
    }
    try {
      for (const p of await this.node.peerStore.all()) {
        const pid = p.id.toString();
        if (c.has(pid) || !p.protocols.includes(RELAY_V2_HOP_CODEC)) continue;
        const addrs = p.addresses.map((a) => a.multiaddr.toString()).filter(isPublicAddr);
        if (addrs.length) c.set(pid, addrs);
      }
    } catch {}
    c.delete(this.cod.peerId);
    return c;
  }
  /** Keep cfg.reservations (2-3) reservations; a relay that dies drops its reservation and is replaced on the next pass. */
  async topUpReservations() {
    const want = this.cod.discoveredRelaySlots ?? this.cfg.reservations;
    if (this.relayOn || !want || this.busy) return;
    const have = this.reservedOn();
    if (have.size >= want) return;
    const tm = this.node.components?.transportManager;
    if (!tm) return;
    this.busy = true;
    this.failed ||= new Map();
    try {
      const used = this.cod.addrs().filter((a) => a.includes("/p2p-circuit"));
      for (const [pid, addrs] of diverseCandidates(await this.candidates(), used)) {
        if (this.reservedOn().size >= want) break;
        if (have.has(pid) || (this.failed.get(pid) || 0) > Date.now()) continue;
        let notYet = false;
        try {
          await this.dialRelay(pid, addrs);
          const proto = (await this.node.peerStore.get(peerIdFromString(pid)).catch(() => null))?.protocols || [];
          if (!proto.includes(RELAY_V2_HOP_CODEC)) { notYet = true; throw new Error("not a relay (yet)"); }
          const base = addrs.map(String).find((a) => isPublicAddr(a)) || addrs[0];
          const circuit = `${base.includes("/p2p/") ? base : `${base}/p2p/${pid}`}/p2p-circuit`;
          await Promise.race([tm.listen([multiaddr(circuit)]), new Promise((_, rej) => setTimeout(() => rej(new Error("reservation timeout")), 15000))]);
          this.failed.delete(pid);
          this.log(`[relay] reserved a slot on relay ${pid.slice(-8)} (${this.reservationCount()}/${want})`);
        } catch {
          // Back off this relay for a minute. A relay that just hasn't turned its hop service on yet (AutoNAT still confirming,
          // or our cached identify is stale) gets a short back-off instead: under CPU load a 60 s lockout made a NATed provider
          // miss its second reservation for over a minute (relaynet-ns "provider holds 2 reservations" flaked on a loaded host).
          this.failed.set(pid, Date.now() + (notYet ? num(process.env.COD_RELAY_NOTYET_BACKOFF_MS, 8e3) : 60e3));
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

/**
 * Persistent datastore for the peer store: COD_NODE_HOME/peerstore. DHT state (/dht/...: provider records other peers ask us
 * to keep, value records) lives in a bounded in-memory store instead (R6-1): any peer can ADD_PROVIDER for unlimited random
 * CIDs and each one was a file on our disk for 48 h. Our own provides are re-announced by the app after a restart.
 */
export async function openPeerstore(home, { dhtMax = Number(process.env.COD_DHT_STORE_MAX) || 20000 } = {}) {
  if (!home) return null;
  const { FsDatastore } = await import("datastore-fs");
  const { MountDatastore, MemoryDatastore } = await import("datastore-core");
  const { Key } = await import("interface-datastore");
  const dir = path.join(home, "peerstore");
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(path.join(dir, "dht"), { recursive: true, force: true }); // DHT records older versions wrote to disk
  const ds = new FsDatastore(dir);
  await ds.open?.();
  class BoundedMemory extends MemoryDatastore {
    put(key, val, options) {
      const k = key.toString();
      if (this.data.has(k)) this.data.delete(k); // re-insert: least recently written goes first
      const r = super.put(key, val, options);
      while (this.data.size > dhtMax) this.data.delete(this.data.keys().next().value);
      return r;
    }
  }
  const mount = new MountDatastore([{ prefix: new Key("/dht"), datastore: new BoundedMemory() }, { prefix: new Key("/"), datastore: ds }]);
  mount.close = async () => ds.close?.();
  mount.fsDir = dir;
  return mount;
}

/** Previously seen peers with a public address, most recently updated first (for rejoining without bootstrap). */
export async function knownPeers(node, max = 20, { lan = false } = {}) {
  const out = [];
  try {
    for (const p of await node.peerStore.all()) {
      if (p.id.equals(node.peerId)) continue;
      // LAN-only networks (lan: true) rejoin over LAN addresses too; everyone else only over public / relayed ones
      const addrs = p.addresses.map((a) => a.multiaddr).filter((a) => lan || isPublicAddr(a) || /\/p2p-circuit/.test(String(a)));
      if (addrs.length) out.push({ id: p.id, addrs, t: Number(p.metadata?.get?.("last-seen")?.[0] ?? 0) });
    }
  } catch {}
  out.sort((a, b) => b.t - a.t);
  return out.slice(0, max);
}
