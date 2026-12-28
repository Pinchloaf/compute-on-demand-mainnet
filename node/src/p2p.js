// libp2p networking for Compute on Demand: no hub.
//  - Kademlia DHT (/cod/kad/1.0.0): provider records keyed by capability (/cod/gpu/12gb, /cod/llm, /cod/host ...)
//  - bootstrap list (community nodes; anyone can run one: `cod-node bootstrap`)
//  - gossipsub topics for offers / availability / price updates
//  - mDNS on the LAN, DCUtR hole punching (QUIC), circuit-relay v2. Self-running relay network (relaynet.js):
//    UPnP, AutoNAT v2 -> a confirmed-public node becomes a relay automatically, relays are discovered via DHT +
//    gossip, NATed nodes keep 2 reservations with failover, persisted peer store for rejoining.
//  - request/response protocols over length-prefixed JSON streams (/cod/job/1.0.0, /cod/host/1.0.0)
import { slug } from "./models.js";
import fs from "node:fs";
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import { createLibp2p } from "libp2p";
import { tcp } from "@libp2p/tcp";
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { kadDHT, passthroughMapper, removePrivateAddressesMapper } from "@libp2p/kad-dht";
import { bootstrap } from "@libp2p/bootstrap";
import { gossipsub } from "@libp2p/gossipsub";
import { mdns } from "@libp2p/mdns";
import { dcutr } from "@libp2p/dcutr";
import { circuitRelayServer, circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { webSockets } from "@libp2p/websockets";
import { identify, identifyPush } from "@libp2p/identify";
import { ping } from "@libp2p/ping";
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import { peerIdFromString } from "@libp2p/peer-id";
import { lpStream } from "@libp2p/utils";
import { multiaddr } from "@multiformats/multiaddr";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { restrictToOwner } from "./acl.js";
import { verifyOfferSig } from "./sig.js";
import net from "node:net";

// mrbuho-O (BUG-007): @libp2p/websockets does not close the underlying socket when a dial is aborted, so a dial that was
// still connecting (or upgrading) when the node stopped finished later and left an open TLS socket that kept the process
// alive for ~10 s after stop() returned. Track sockets opened through net/tls connect so stop() can destroy the ones
// that no running node owns any more.
// hao-tian-xie (BUG-020): only sockets opened while a CodNode is live belong to the node. App sockets opened before
// start or after stop() returns must not be destroyed, including by the delayed post-stop sweeps.
const trackedSockets = new Set();
const liveCodNodes = new Set();
{
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    if (liveCodNodes.size) {
      trackedSockets.add(this);
      this.once("close", () => trackedSockets.delete(this));
    }
    return origConnect.apply(this, args);
  };
}
function destroyOrphanSockets(owned = trackedSockets) {
  if (liveCodNodes.size) return 0; // another node in this process still owns its connections
  let n = 0;
  for (const s of owned) {
    if (s.destroyed) continue;
    try { s.destroy(); n++; } catch {}
  }
  return n;
}
import { createRequire } from "node:module";
const EGRESS = createRequire(import.meta.url)("../../worker/lib/egress-proxy.cjs");
import { uPnPNAT } from "@libp2p/upnp-nat";
import { autoNATv2 } from "@libp2p/autonat-v2";
import { relayNetConfig, gatedRelayServer, RelayNet, openPeerstore, knownPeers, PUBLIC_LIBP2P_BOOTSTRAP, isPublicAddr, HopRateLimiter } from "./relaynet.js";
import { SeedService, seedConfig } from "./seeds.js";
import { startRelayHealthWriter } from "./relay-health.js";

export const DHT_PROTOCOL = "/cod/kad/1.0.0";
export const TOPICS = { offers: "/cod/offers/1", avail: "/cod/avail/1", prices: "/cod/prices/1", market: "/cod/market/1" };
export const PROTO = { job: "/cod/job/1.0.0", jobStream: "/cod/job-stream/1.1.0", host: "/cod/host/1.0.0", market: "/cod/market/1.0.0", verify: "/cod/verify/1.0.0", relay: "/cod/relay/1.0.0", book: "/cod/book/1.0.0" };
export const RELAY_HOP = "/libp2p/circuit/relay/0.2.0/hop";

// Minimal libp2p Metrics implementation: counts bytes per connection and per protocol stream
// (no Prometheus dependency). Used by the starter-node dashboard for bandwidth / relay traffic.
export class ByteMetrics {
  constructor() {
    this.total = { in: 0, out: 0 };
    this.byProtocol = new Map(); // protocol -> { in, out, streams, open }
  }
  _count(target, stream) {
    stream.addEventListener?.("message", (e) => {
      const n = e.data?.byteLength ?? e.data?.length ?? 0;
      target.in += n;
    });
    const send = stream.send?.bind(stream);
    if (send) stream.send = (d) => { target.out += d?.byteLength ?? d?.length ?? 0; return send(d); };
  }
  trackMultiaddrConnection(maConn) {
    this._count(this.total, maConn);
  }
  trackProtocolStream(stream) {
    const proto = stream.protocol || "unknown";
    if (!this.byProtocol.has(proto)) this.byProtocol.set(proto, { in: 0, out: 0, streams: 0, open: 0 });
    const t = this.byProtocol.get(proto);
    t.streams += 1;
    t.open += 1;
    stream.addEventListener?.("close", () => (t.open -= 1), { once: true });
    this._count(t, stream);
  }
  _noop() {
    const m = { update() {}, increment() {}, decrement() {}, reset() {}, observe() {}, timer: () => () => {} };
    return m;
  }
  registerMetric(n, o) { return this._noop(); }
  registerMetricGroup(n, o) { return this._noop(); }
  registerCounter(n, o) { return this._noop(); }
  registerCounterGroup(n, o) { return this._noop(); }
  registerHistogram(n, o) { return this._noop(); }
  registerHistogramGroup(n, o) { return this._noop(); }
  registerSummary(n, o) { return this._noop(); }
  registerSummaryGroup(n, o) { return this._noop(); }
  createTrace() { return undefined; }
  traceFunction(name, fn) { return fn; }
}
const MAX_MSG = 4 * 1024 * 1024;
const num = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
/** Largest gossip message we accept or forward (signed offers / bids / asks / fills are a few KiB; 4 MiB request streams are separate). */
export const GOSSIP_MAX = 256 * 1024;
const GOSSIP_MAX_AGE_MS = 15 * 60e3;
const RELAY_TOPIC = "/cod/relays/1";
/**
 * Gossip validator (security hardening R1-4). Without one, gossipsub forwards ANY message on our topics to the whole mesh and
 * never penalises the sender: unsigned, forged (peerId of another node) or 4 MiB junk messages were amplified network-wide.
 * reject = drop + peer-score penalty (the sender is eventually graylisted); ignore = drop without penalty (stale but honest).
 */
export function validateGossip(topic, data, from) {
  if (!data || data.length > GOSSIP_MAX) return "reject";
  let m;
  try {
    m = JSON.parse(dec.decode(data));
  } catch {
    return "reject";
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return "reject";
  if (topic === RELAY_TOPIC) {
    if (!Array.isArray(m.addrs) || m.addrs.length > 16 || m.addrs.some((a) => typeof a !== "string" || a.length > 300)) return "reject";
    return Math.abs(Date.now() - Number(m.t)) < GOSSIP_MAX_AGE_MS ? "accept" : "ignore";
  }
  if (typeof m.kind !== "string" || typeof m.peerId !== "string" || (from && m.peerId !== from)) return "reject";
  if (!verifyOfferSig(m)) return "reject";
  return Math.abs(Date.now() - Number(m.ts)) < GOSSIP_MAX_AGE_MS ? "accept" : "ignore";
}
/**
 * R8-1: valid signed gossip had no rate limit. Signing is free (fresh keys), so one machine could publish hundreds of
 * valid bids per second; every node forwarded them and stored them for 24 h. Token buckets per author (the signed `from`,
 * default 60 burst, 2/s) and per forwarding peer (500 burst, 50/s) drop the excess with "ignore" (no penalty: an honest
 * forwarder may relay someone else's flood). Our own messages are not limited. COD_GOSSIP_AUTHOR_RATE / COD_GOSSIP_PEER_RATE.
 */
export function gossipRateLimiter({ self = null, author = [num(process.env.COD_GOSSIP_AUTHOR_BURST, 60), num(process.env.COD_GOSSIP_AUTHOR_RATE, 2)], peer = [num(process.env.COD_GOSSIP_PEER_BURST, 500), num(process.env.COD_GOSSIP_PEER_RATE, 50)], max = 20000 } = {}) {
  const buckets = new Map();
  const take = (key, [burst, rate]) => {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= max) for (const [k, v] of buckets) if (v.t < now - 60e3 || buckets.size >= max) buckets.delete(k); else break;
      b = { n: burst, t: now };
    }
    b.n = Math.min(burst, b.n + ((now - b.t) / 1000) * rate);
    b.t = now;
    buckets.delete(key);
    buckets.set(key, b); // most recent last, so the eviction above drops idle buckets first
    if (b.n < 1) return false;
    b.n -= 1;
    return true;
  };
  return (source, from) => {
    if (from && from === self) return true;
    if (source && source !== self && !take("p:" + source, peer)) return false;
    if (from && !take("a:" + from, author)) return false;
    return true;
  };
}
/**
 * Address class of an IP literal: "local" (loopback, unspecified, link-local incl. 169.254.169.254 cloud metadata, multicast; also
 * their IPv4-mapped / compatible IPv6 spellings), "lan" (RFC 1918, CGNAT, IPv6 ULA / site-local and other non-global ranges) or "public".
 */
export function ipClass(ip) {
  ip = String(ip).replace(/^\[|\]$/g, "").split("%")[0];
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224) return "local";
    return isPrivateIPv4(ip) ? "lan" : "public";
  }
  if (!net.isIPv6(ip)) return "local";
  const m = /^(?:0{0,4}:){0,5}:?(?:ffff:(?:0{1,4}:)?)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (m) return ipClass(m[1]) === "public" ? "lan" : ipClass(m[1]); // ::ffff:127.0.0.1, ::127.0.0.1 ...
  const full = expandV6(ip);
  if (!full) return "local";
  if (/^0{20}ffff/.test(full)) return ipClass(full.slice(24).match(/../g).map((h) => parseInt(h, 16)).join(".")) === "public" ? "lan" : ipClass(full.slice(24).match(/../g).map((h) => parseInt(h, 16)).join("."));
  if (/^0{24}/.test(full) || /^fe[89ab]/.test(full) || /^ff/.test(full)) return "local"; // ::, ::1, ::a.b.c.d, link-local, multicast
  return EGRESS.isPrivateIp(ip) ? "lan" : "public";
}
function expandV6(ip) {
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  const h = (x) => (x ? x.split(":") : []);
  const l = h(parts[0]), r = h(parts[1]);
  const fill = parts.length === 2 ? 8 - l.length - r.length : 0;
  const all = [...l, ...Array(Math.max(0, fill)).fill("0"), ...r];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-f]{1,4}$/i.test(x))) return null;
  return all.map((x) => x.toLowerCase().padStart(4, "0")).join("");
}
/** Host of a multiaddr's first ip / dns component ({ kind: "ip"|"dns", host }), or null. */
function maHost(ma) {
  const m = /^\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/([^/]+)/.exec(String(ma));
  return m ? { kind: m[1].startsWith("ip") ? "ip" : "dns", host: m[2] } : null;
}
/**
 * Order our own addresses for publishing in a bid: relayed (/p2p-circuit) first, then publicly reachable ones
 * (public IPs, DNS names), then private LAN / loopback addresses. Stable within each group.
 */
export function orderBidAddrs(addrs = []) {
  const rank = (a) => {
    const s = String(a);
    if (s.includes("/p2p-circuit")) return 0;
    return isPublicAddr(s) ? 1 : 2;
  };
  return addrs.map(String).map((a, i) => [rank(a), i, a]).sort((x, y) => x[0] - y[0] || x[1] - y[1]).map((x) => x[2]);
}
/**
 * Multiaddrs a remote peer handed us (bid / accept addrs) that we are willing to dial (security hardening R1-3).
 * Only libp2p transports we run; never loopback / link-local / metadata; private LAN ranges and local DNS names only on a
 * LAN network (o.lan). A bid could otherwise make every provider on the network connect to 127.0.0.1:22 or a LAN host.
 */
export function sanitizeDialAddrs(addrs, { lan = false, max = 8 } = {}) {
  const out = [];
  for (const a of Array.isArray(addrs) ? addrs.slice(0, 32) : []) {
    const s = String(a);
    if (s.length > 400 || !/\/(tcp|udp)\/\d+/.test(s)) continue;
    if (!/^\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/[^/]+\/(tcp\/\d+(\/(ws|wss|tls\/ws|tls\/sni\/[^/]+\/ws))?|udp\/\d+\/quic-v1)(\/p2p\/[^/]+(\/p2p-circuit(\/p2p\/[^/]+)?)?)?$/.test(s)) continue;
    try { multiaddr(s); } catch { continue; }
    const h = maHost(s);
    if (!h) continue;
    if (h.kind === "ip") {
      const c = ipClass(h.host);
      if (c === "local" && !lan) continue;
      if (c === "lan" && !lan) continue;
    } else if (!lan && (/^localhost$/i.test(h.host) || /\.(local|localhost|internal|lan|home|arpa)\.?$/i.test(h.host))) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
/**
 * Connection gater for internet (non-LAN) nodes: never dial loopback / link-local / metadata addresses, whatever told us about them
 * (bid or accept addrs, identify, DHT, PX, DNS answers - the gater sees resolved addresses), except the bootstrap / relay addresses
 * the owner configured (a local starter on 127.0.0.1) or COD_ALLOW_LOCAL_DIAL=1.
 */
export function localDialGater(allow = []) {
  const ok = new Set(allow.map((a) => String(a).replace(/\/p2p\/.*$/, "")));
  return {
    denyDialMultiaddr: (ma) => {
      if (process.env.COD_ALLOW_LOCAL_DIAL === "1") return false;
      const s = ma.toString();
      const h = maHost(s);
      if (!h || h.kind !== "ip" || ipClass(h.host) !== "local") return false;
      return !ok.has(s.replace(/\/p2p\/.*$/, ""));
    },
  };
}
/**
 * Inbound connections per remote IP (R3-3). libp2p admits 300 connections in total and 5 new ones per second per host, and
 * peer ids are free: one machine could hold all 300 slots within a minute, after which every new buyer is refused
 * ("maxConnections exceeded"). Public IPs get 16 open connections (COD_MAX_CONNS_PER_IP; CGNAT users share an IP), LAN IPs 64, loopback is not limited. The gater gets
 * the node via attach() once libp2p exists.
 */
export function perIpInboundGater(base = {}, { publicMax = num(process.env.COD_MAX_CONNS_PER_IP, 16), lanMax = 64 } = {}) {
  let node = null;
  return {
    ...base,
    attach(n) { node = n; },
    denyInboundConnection: (maConn) => {
      const h = maHost(maConn?.remoteAddr?.toString?.() || "");
      if (!node || !h || h.kind !== "ip") return false;
      const cls = ipClass(h.host);
      if (cls === "local") return false;
      const max = cls === "public" ? publicMax : lanMax;
      let n = 0;
      for (const c of node.getConnections()) { const ch = maHost(c.remoteAddr?.toString?.() || ""); if (ch && ch.host === h.host && !c.limits) n++; }
      return n >= max;
    },
  };
}
/**
 * DHT record validators (R4-1, GHSA-4pf6-gqp4-m8q5 / CVE-2026-144572, unpatched in @libp2p/kad-dht <= 16.4.12): kad-dht looks
 * the key's namespace up in a plain object, so "/constructor/<x>", "/toString/<x>" ... find Object.prototype functions, pass
 * as validators, and any peer can PUT unlimited records into our datastore (disk exhaustion; we persist it under
 * COD_NODE_HOME/peerstore). We use the DHT only for provider records, so every value namespace is refused, including /pk/
 * (keys are free to mint, so even valid pk records grow without bound; Ed25519 peer ids embed their key).
 */
export function dhtValidators() {
  const refuse = async () => { throw Object.assign(new Error("DHT value records are not accepted by this node"), { code: "ERR_RECORD_REFUSED" }); };
  const v = { pk: refuse, ipns: refuse };
  for (const k of Object.getOwnPropertyNames(Object.prototype)) if (k !== "__proto__") v[k] = refuse; // "__proto__" resolves to a non-function: refused anyway
  return v;
}
export const GOSSIP_TOPICS = () => [...Object.values(TOPICS), RELAY_TOPIC];
/**
 * Peer scoring for our low-traffic topics: only invalid deliveries (P4, squared) count, so a peer that keeps sending rejected
 * messages is pushed below the graylist threshold (-80) and ignored, then decays back. Mesh-delivery quotas (P3) are off:
 * market topics are quiet and an honest peer must not be pruned for having nothing to say.
 */
export function gossipScoreParams() {
  const topic = { topicWeight: 1, timeInMeshWeight: 0.01, timeInMeshQuantum: 1000, timeInMeshCap: 100, firstMessageDeliveriesWeight: 0.1, firstMessageDeliveriesDecay: 0.9, firstMessageDeliveriesCap: 50, meshMessageDeliveriesWeight: 0, meshFailurePenaltyWeight: 0, invalidMessageDeliveriesWeight: -5, invalidMessageDeliveriesDecay: 0.9 };
  // Launch L-3: gossipsub's default IP-colocation penalty (P6: -5 x (peers on one IP - 10)^2) graylisted EVERY peer of an IP with
  // more than ~13 peers - all peers reached through one circuit relay (they share the relay's IP), a CGNAT range, a LAN behind
  // one router - so the market went silent for all of them. Sybil limits are the per-IP inbound connection gater (R3-3), the
  // per-author / per-forwarder gossip rate limits (R8-1) and the on-chain registration, not P6.
  return { topics: Object.fromEntries(GOSSIP_TOPICS().map((t) => [t, topic])), IPColocationFactorWeight: 0 };
}
const enc = new TextEncoder();
const dec = new TextDecoder();

// Capability -> DHT key (a CID of the capability string). e.g. "/cod/gpu/12gb".
export async function capabilityCid(cap) {
  return CID.createV1(0x55, await sha256.digest(enc.encode(cap)));
}
// Capabilities a worker advertises, derived from its hardware/backends/hosting consent.
export function capabilityKeys({ gpus = [], runnable = [], hosting = false, models = null } = {}) {
  const keys = new Set();
  const vram = Math.max(0, ...gpus.map((g) => (g && g.vramFreeGb != null && Number.isFinite(Number(g.vramFreeGb)) ? Number(g.vramFreeGb) : Number(g && g.vramGb) || 0))); // free VRAM (steering 2026-12-12)
  for (const tier of [4, 8, 12, 16, 24, 48, 80]) if (vram >= tier) keys.add(`/cod/gpu/${tier}gb`);
  const map = { generate_image: "/cod/image", upscale_image: "/cod/image", remove_background: "/cod/image", llm_chat: "/cod/llm", transcribe_audio: "/cod/audio", run_cpu_task: "/cod/cpu" };
  for (const t of runnable) if (map[t]) keys.add(map[t]);
  for (const t of runnable) keys.add(`/cod/tool/${t}`);
  if (hosting) keys.add("/cod/host");
  // exact models: /cod/llm/<model>, /cod/image/<checkpoint>, /cod/audio/<model>
  if (models) for (const kind of ["llm", "image", "audio"]) for (const m of models[kind] || []) keys.add(`/cod/${kind}/${slug(m.id)}`);
  return [...keys];
}

/**
 * Error text sent back to a remote peer: no URLs (an RPC URL can carry an API key), no local paths
 * (user names, drive layout), no long hex blobs (raw tx / calldata / keys), at most 300 chars.
 */
/** Peer-written text for logs / errors: control and bidi characters become spaces, bounded length (R3-1). */
export function cleanRemoteText(t, max = 300) {
  return String(t).slice(0, max * 2).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u180e]|\udb40[\udc00-\udc7f]/g, " ").slice(0, max);
}
/**
 * Launch X-1..X-3 (COD-31 cross-agent attacks): text from other peers (job results, remote errors, provider names) can carry
 * ANSI escape sequences (hide or rewrite lines in a terminal: Trail of Bits, "Deceiving users with ANSI terminal codes in
 * MCP", 2025), bidi overrides, zero-width characters and Unicode tag characters ("ASCII smuggling": invisible to a human,
 * read by a model). Make them visible instead of deleting them: ESC -> "␛", other controls -> "�", tag runs ->
 * "[hidden text: ...]" decoded, bidi / zero-width -> "�". Newlines and tabs stay. Returns { text, hits }.
 */
export function revealHidden(t) {
  let hits = 0;
  const text = String(t)
    .replace(/(?:\udb40[\udc00-\udc7f])+/g, (m) => { hits++; let d = ""; for (let i = 0; i < m.length; i += 2) d += String.fromCharCode(((m.charCodeAt(i) - 0xd800) * 0x400 + (m.charCodeAt(i + 1) - 0xdc00) + 0x10000) - 0xe0000); return `[hidden text: ${d.replace(/[^\x20-\x7e]/g, "?")}]`; })
    .replace(/\u001b/g, () => { hits++; return "␛"; })
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u180e]/g, () => { hits++; return "�"; });
  return { text, hits };
}
/** One log line: remote text inside it cannot move the cursor, recolour, clear the screen or fake extra lines. */
export function safeLogText(m) {
  return revealHidden(String(m)).text.replace(/\r/g, "\\r");
}
export function scrubRemoteError(m) {
  // R2-4: bounded input and a bounded scheme length - "a.a.a.a..." made the URL pattern quadratic (80 KB = 3 s of blocked
  // event loop; a 4 MB quote with such a tool name froze the node for hours).
  return revealHidden(String(m).slice(0, 4096)).text
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"')]+/gi, "<url>")
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s"']+/g, "<path>")
    .replace(/(^|[\s"'(=])\/(?:[\w.@-]+\/)+[\w.@-]*/g, "$1<path>")
    .replace(/0x[0-9a-fA-F]{80,}/g, "0x<data>")
    .replace(/\b[0-9a-fA-F]{64}\b/g, "<hex>")
    .slice(0, 300);
}

async function loadKey(home) {
  if (!home) return generateKeyPair("Ed25519");
  fs.mkdirSync(home, { recursive: true });
  restrictToOwner(home);
  const f = path.join(home, "peer-key.pb");
  if (fs.existsSync(f)) return privateKeyFromProtobuf(fs.readFileSync(f));
  const k = await generateKeyPair("Ed25519");
  fs.writeFileSync(f, privateKeyToProtobuf(k), { mode: 0o600 });
  return k;
}

/** RFC 1918 / loopback / link-local / CGNAT / unspecified IPv4: not reachable from the internet. */
/** Per relayed connection (both directions); a new relayed connection is opened when one runs out. */
// @libp2p/circuit-relay-v2 4.2.19 protobuf-encodes the reservation reply's Limit.data (uint64) wrongly once it is
// >= 2^31 bytes (2048 MiB): the reply gets trailing garbage bytes, the reserving client fails to decode it, and a
// NAT'd buyer never gets a /p2p-circuit address (its bids then carry only private addresses that providers cannot
// dial: "NoValidAddressesError"). Keep the per-connection data limit strictly below 2^31 bytes.
export const RELAY_DATA_LIMIT_MAX_MB = 2047; // 2047 MiB < 2^31 bytes
export function relayDataLimitMb(v = process.env.COD_RELAY_DATA_MB) {
  const n = Number(v || 1024);
  const mb = Number.isFinite(n) && n > 0 ? n : 1024;
  if (mb > RELAY_DATA_LIMIT_MAX_MB) {
    console.error(`[p2p] COD_RELAY_DATA_MB=${mb} is too large for circuit-relay-v2 reservation replies; using ${RELAY_DATA_LIMIT_MAX_MB} MiB`);
    return RELAY_DATA_LIMIT_MAX_MB;
  }
  return mb;
}
export const RELAY_DATA_LIMIT = BigInt(Math.floor(relayDataLimitMb() * 1024 * 1024));
const relayMinutes = Number(process.env.COD_RELAY_MINUTES);
export const RELAY_DURATION_LIMIT_MS = (Number.isFinite(relayMinutes) && relayMinutes > 0 ? relayMinutes : 60) * 60e3;
export function isPrivateIPv4(ip) {
  const p = String(ip).split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 169 && p[1] === 254) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
}
/**
 * Public IPv4 addresses this node really listens on (a VPS, or a PC whose NIC has the public IP),
 * for fixed-port TCP listen addrs. libp2p 3 hides unverified public addresses until AutoNAT confirms
 * them; we don't run AutoNAT (see below), so we announce these directly. Behind NAT this is empty.
 */
export function publicListenAddrs(listen = [], ifaces = os.networkInterfaces()) {
  const out = [];
  const mine = Object.values(ifaces).flat().filter((i) => i && (i.family === "IPv4" || i.family === 4) && !i.internal).map((i) => i.address);
  for (const l of listen) {
    const m = /^\/ip4\/([\d.]+)\/tcp\/(\d+)(\/ws)?$/.exec(String(l));
    if (!m || m[2] === "0") continue;
    for (const ip of m[1] === "0.0.0.0" ? mine : [m[1]]) if (!isPrivateIPv4(ip)) out.push(`/ip4/${ip}/tcp/${m[2]}${m[3] || ""}`);
  }
  return [...new Set(out)];
}

/**
 * @param {object} o
 * @param {string} [o.home]        dir for the persistent peer key
 * @param {string[]} [o.listen]    multiaddrs, default /ip4/0.0.0.0/tcp/0
 * @param {string[]} [o.bootstrap] community bootstrap multiaddrs
 * @param {boolean} [o.mdns]       LAN discovery (default true)
 * @param {boolean} [o.relay]      act as a circuit-relay v2 server (opt-in)
 * @param {string[]} [o.relays]   relay multiaddrs to reserve a slot on (reachable behind NAT)
 * @param {boolean} [o.relayOnly]  advertise only relayed addresses (simulates / forces NAT behaviour)
 * @param {boolean} [o.lan]        keep private addresses in the DHT (local demos / LAN-only networks)
 * @param {string[]} [o.announce]  public addresses to announce (bootstrap/relay nodes behind port-forwarding)
 * @param {boolean} [o.autoRelay]  default true: with no public address and no o.relays, reserve a slot on the
 *                                 bootstrap nodes (starter nodes are relays) so peers outside the LAN can reach us
 */
export async function createCodNode(o = {}) {
  const privateKey = await loadKey(o.home);
  // relay network settings: env defaults, o.relayNet overrides. LAN/demo networks keep the old local-only behaviour.
  const rn = { ...relayNetConfig(), ...(o.lan ? { upnp: false, autonat: false, publicBootstrap: false, autoRelayServer: false } : {}), ...(o.relayNet || {}) };
  rn.dataLimitMb = Number(RELAY_DATA_LIMIT / 1048576n);
  rn.durationMin = RELAY_DURATION_LIMIT_MS / 60e3;
  let quicT = null;
  if (rn.quic) {
    try {
      quicT = (await import("@chainsafe/libp2p-quic")).quic;
    } catch (e) {
      rn.quic = false; // no prebuilt binary for this platform: TCP/WebSockets only
    }
  }
  const services = {
    identify: identify(),
    identifyPush: identifyPush(),
    ping: ping(),
    dht: kadDHT({ protocol: DHT_PROTOCOL, clientMode: false, validators: dhtValidators(), peerInfoMapper: o.lan ? passthroughMapper : removePrivateAddressesMapper, allowQueryWithZeroPeers: true }),
    // allowedTopics: subscriptions / messages on any other topic are dropped (topic-map growth, GHSA-x2vm-cf3p-m2w8 class)
    pubsub: gossipsub({ allowPublishToZeroTopicPeers: true, emitSelf: false, globalSignaturePolicy: "StrictSign", maxInboundDataLength: MAX_MSG, allowedTopics: GOSSIP_TOPICS(), scoreParams: gossipScoreParams() }),
    // No AutoNAT v1 service: in @libp2p/autonat 3.0.x its dial-back reuses the requester's existing
    // connection and then closes it, so two public nodes disconnect right after connecting. AutoNAT v2 dials back
    // on a separate (forced) connection and only asks connected peers (random walk at most 10 s per minute).
    dcutr: dcutr(),
  };
  if (rn.autonat) services.autonat = autoNATv2();
  // UPnP needs AutoNAT to confirm the mapped address; without AutoNAT it trusts the router mapping
  if (rn.upnp) services.upnp = uPnPNAT({ portMappingDescription: "compute-on-demand", autoConfirmAddress: !rn.autonat });
  // libp2p's default relay limits (128 KiB and 2 minutes per relayed connection) cut off image results and
  // long LLM jobs between two NAT'd peers (js-libp2p TCP hole punching rarely succeeds, so the relay is the path).
  if (o.relay) services.relay = circuitRelayServer({ reservations: { maxReservations: 128, defaultDataLimit: RELAY_DATA_LIMIT, defaultDurationLimit: RELAY_DURATION_LIMIT_MS } });
  // every other node: relay server that switches itself on once the node is confirmed public (home-PC caps)
  else if (rn.autoRelayServer) services.relay = gatedRelayServer({ maxInboundHopStreams: rn.maxHopStreams, maxOutboundStopStreams: rn.maxRelayedConns, reservations: { maxReservations: rn.maxReservations, defaultDataLimit: RELAY_DATA_LIMIT, defaultDurationLimit: RELAY_DURATION_LIMIT_MS } }, { hopLimiter: rn.peerHopsPerMin > 0 ? new HopRateLimiter({ burst: rn.peerHopBurst, perMinute: rn.peerHopsPerMin }) : null });
  const peerDiscovery = [];
  if (o.bootstrap && o.bootstrap.length) peerDiscovery.push(bootstrap({ list: o.bootstrap, timeout: 200 }));
  if (o.mdns !== false) peerDiscovery.push(mdns({ interval: 2000, serviceTag: "cod.local" }));
  let listen = o.listen || ["/ip4/0.0.0.0/tcp/0"];
  // QUIC next to each TCP listener (same port number, UDP): QUIC dials from its listening socket, so DCUtR hole
  // punching can work through home NATs (Node's TCP cannot reuse the listen port for outgoing dials).
  if (rn.quic && !listen.some((a) => a.includes("/quic"))) listen = [...listen, ...listen.flatMap((a) => { const m = /^\/ip([46])\/([^/]+)\/tcp\/(\d+)$/.exec(a); return m ? [`/ip${m[1]}/${m[2]}/udp/${m[3]}/quic-v1`] : []; })];
  // A node with a public NIC address announces it directly when AutoNAT is off (old behaviour); with AutoNAT on,
  // libp2p verifies its listen addresses itself before they are announced.
  // (explicit relays / starters keep announcing them at once, so their printed bootstrap addresses are usable.)
  const announce = o.announce && o.announce.length ? o.announce : rn.autonat && !o.relay ? [] : publicListenAddrs(listen);
  // Reservations on discovered relays (RelayNet.topUpReservations: gossip adverts, DHT /cod/relay, peers known to speak
  // the hop protocol). Not the transport's generic "/p2p-circuit" listener: its relay search runs a DHT random walk
  // that spins the event loop while the node has no peers.
  const discoveredRelaySlots = !o.relay && !o.lan && !announce.some(isPublicAddr) ? rn.reservations : 0;
  let relays = o.relays || [];
  // NAT'd PC (no public address, not a LAN-only network, not a relay itself): reserve on the bootstrap nodes.
  if (!relays.length && o.autoRelay !== false && !o.relay && !o.lan && !announce.length) relays = (o.bootstrap || []).filter((a) => /\/p2p\/[^/]+$/.test(a));
  let metricsRef = null;
  const datastore = rn.persistPeers && o.home ? await openPeerstore(o.home).catch(() => null) : null;
  const gater = perIpInboundGater(o.lan ? { denyDialMultiaddr: () => false } : localDialGater([...(o.bootstrap || []), ...(o.relays || []), ...relays]));
  const node = await createLibp2p({
    privateKey,
    addresses: {
      // relayClient: reserve a slot on these relays (multiaddrs of nodes running with relay: true)
      // relay slots are reserved after start (CodNode.keepRelays): an offline relay must not stop the node from starting
      listen,
      announce,
      // relayOnly: behave like a PC behind NAT - only advertise relayed addresses.
      ...(o.relayOnly ? { announceFilter: (addrs) => addrs.filter((a) => a.toString().includes("/p2p-circuit")) } : {}),
    },
    // WebSockets lets a node behind NAT be reached through an HTTPS tunnel or a reverse proxy
    // (listen /ip4/127.0.0.1/tcp/4002/ws, announce /dns4/<host>/tcp/443/wss).
    transports: [tcp(), webSockets(), ...(quicT ? [quicT()] : []), circuitRelayTransport({ reservationCompletionTimeout: 10000 })],
    ...(datastore ? { datastore, peerStore: { maxAddressAge: 7 * 86400e3, maxPeerAge: 14 * 86400e3 } } : {}),
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    peerDiscovery,
    services,
    connectionGater: gater,
    ...(o.metrics ? { metrics: () => (metricsRef = new ByteMetrics()) } : {}),
  });
  node.byteMetrics = metricsRef;
  gater.attach(node);
  const gossipRate = gossipRateLimiter({ self: node.peerId.toString() });
  for (const t of GOSSIP_TOPICS())
    node.services.pubsub.topicValidators.set(t, (peer, msg) => {
      const from = msg.type === "signed" && msg.from ? msg.from.toString() : null;
      return gossipRate(peer && peer.toString(), from) ? validateGossip(t, msg.data, from) : "ignore";
    });
  const cod = new CodNode(node, { ...o, announce, relays, relayNetCfg: rn, datastore });
  // RT4-01: signs the registry's peer-bind message (proof of possession of this peer id); never exported or logged
  Object.defineProperty(cod, "signWithPeerKey", { value: async (bytes) => new Uint8Array(await privateKey.sign(bytes)), enumerable: false });
  cod.keepRelays(relays);
  if (process.env.COD_DEBUG_P2P) cod.debugEvents(o.debugTag || "p2p");
  cod.discoveredRelaySlots = discoveredRelaySlots; // RelayNet keeps this many reservations on discovered relays
  if (datastore) cod.startPeerStorePruning();
  if (!o.lan || o.relayNet) cod.relayNet = new RelayNet(cod, rn, { log: o.log, explicitRelay: !!o.relay, announce }).start();
  // Seed discovery (seeds.js): peer exchange on /cod/seeds/1.0.0 + on-chain / signed-mirror seeds when nothing else answers.
  // o.seeds === false turns it off; o.seeds overrides the env settings (mirrors, keys, onchainFn, advertise, ...).
  if (o.seeds !== false) cod.seeds = await new SeedService(cod, { ...seedConfig(), home: o.home, lan: !!o.lan, log: o.log, ...(o.seeds || {}) }).start();
  cod.keepConnected();
  // Relay & network health snapshot for the local hub dashboard (COD_NODE_HOME/relay-health.json)
  if (o.home) cod.stopRelayHealth = startRelayHealthWriter(cod, o.home, { log: o.log || (() => {}) });
  return cod;
}

/** Abort a protocol stream that is still open `ms` after we finished with it (the remote never closed its end). */
function reapStream(stream, ms = 10000) {
  const t = setTimeout(() => { if (stream.status !== "closed" && stream.status !== "aborted" && stream.status !== "reset") { try { stream.abort(new Error("remote never closed the stream")); } catch {} } }, ms);
  t.unref?.();
  stream.addEventListener?.("close", () => clearTimeout(t), { once: true });
}

export class CodNode {
  constructor(node, opts) {
    this.node = node;
    this.opts = opts;
    this.handlers = new Map();
    this.gossipHandlers = new Map();
    this.gossipLog = []; // timestamps of received gossip messages (dashboard: msgs/min)
    // mrbuho-O (BUG-006): cold-start timing. startedAt = node creation; firstPeerAt = first connected peer.
    this.startedAt = Date.now();
    this.firstPeerAt = node.getPeers().length ? this.startedAt : null;
    node.addEventListener("peer:connect", () => { if (this.firstPeerAt == null) this.firstPeerAt = Date.now(); });
    // mrbuho-O (BUG-007): aborted by stop(), so in-flight dials / waits do not outlive the node
    this.stopped = false;
    this.stopController = new AbortController();
    this._waiters = new Set(); // pending waitForTopicPeers sleeps: { t, resolve }
    liveCodNodes.add(this);
    node.services.pubsub.addEventListener("message", (evt) => {
      const m = evt.detail;
      this.gossipLog.push({ t: Date.now(), topic: m.topic });
      if (this.gossipLog.length > 20000) this.gossipLog.splice(0, 10000);
      const hs = this.gossipHandlers.get(m.topic);
      if (!hs) return;
      let data;
      try {
        data = JSON.parse(dec.decode(m.data));
      } catch {
        return;
      }
      const from = m.type === "signed" ? m.from.toString() : null;
      for (const h of hs) Promise.resolve(h(data, from)).catch(() => {});
    });
  }
  /** COD_DEBUG_P2P=1: log connection / stream / gossip-subscription events and open stream counts (stderr). */
  debugEvents(tag = "p2p") {
    const say = (m) => console.error(`[${tag} ${new Date().toISOString().slice(11, 23)}] ${m}`);
    const n = this.node;
    const sh = (p) => String(p).slice(-6);
    n.addEventListener("connection:open", (e) => say(`conn open ${sh(e.detail.remotePeer)} ${e.detail.direction} ${e.detail.remoteAddr}`));
    n.addEventListener("connection:close", (e) => say(`conn close ${sh(e.detail.remotePeer)} ${e.detail.direction} streams=${e.detail.streams.length}`));
    n.addEventListener("peer:disconnect", (e) => say(`peer disconnect ${sh(e.detail)}`));
    n.services.pubsub.addEventListener("subscription-change", (e) => say(`gossip sub-change ${sh(e.detail.peerId)} ${e.detail.subscriptions.map((s) => (s.subscribe ? "+" : "-") + s.topic.split("/").slice(-2).join("/")).join(",")}`));
    const lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    const t = setInterval(() => {
      const per = {};
      for (const c of n.getConnections()) for (const s of c.streams) per[s.protocol] = (per[s.protocol] || 0) + 1;
      const subs = n.services.pubsub.getSubscribers(TOPICS.market).length;
      say(`peers=${n.getPeers().length} conns=${n.getConnections().length} marketSubs=${subs} streams=${JSON.stringify(per)} loopLagMaxMs=${Math.round(lag.max / 1e6)} p99=${Math.round(lag.percentile(99) / 1e6)}`);
      lag.reset();
    }, 5000);
    t.unref?.();
    return this;
  }
  get peerId() {
    return this.node.peerId.toString();
  }
  addrs() {
    return this.node.getMultiaddrs().map((a) => a.toString());
  }
  /**
   * Bound the persisted peer store (R5-1): every peer id that ever connected is written to COD_NODE_HOME/peerstore (one file,
   * ~0.5 KB + a filesystem block) and kept 14 days; peer ids are free, so connection churn could fill the disk (5 new
   * connections per second per IP = ~430k files a day). Above `max` peers, peers that are not connected, not remembered for
   * re-dial and not a configured bootstrap / relay are deleted, least recently updated first, down to `keep`.
   */
  async prunePeerStore({ max = num(process.env.COD_PEERSTORE_MAX, 3000), keep = Math.floor(max * 0.8) } = {}) {
    const all = await this.node.peerStore.all();
    if (all.length <= max) return 0;
    const protect = new Set([...(this.redial?.peers?.keys?.() || []), ...[...(this.opts.bootstrap || []), ...(this.opts.relays || [])].map((a) => String(a).split("/p2p/").pop())]);
    const victims = all
      .filter((p) => { const id = p.id.toString(); return !protect.has(id) && !this.node.getConnections(p.id).length; })
      .map((p) => ({ id: p.id, t: Number(p.metadata?.get?.("last-seen")?.[0] ?? 0) || Number(p.updated ?? 0) || 0 }))
      .sort((x, y) => x.t - y.t);
    let n = 0;
    for (const v of victims) {
      if (all.length - n <= keep) break;
      await this.node.peerStore.delete(v.id).catch(() => {});
      n++;
    }
    return n;
  }
  startPeerStorePruning(everyMs = num(process.env.COD_PEERSTORE_PRUNE_MS, 120e3)) {
    const run = () => this.prunePeerStore().catch(() => {});
    this.pruneTimer = setInterval(run, everyMs);
    this.pruneTimer.unref?.();
    setTimeout(run, 5000).unref?.();
  }
  /** Signal that aborts when this node stops (combine with a timeout via CodNode.dialSignal). */
  dialSignal(timeoutMs) {
    const stop = this.stopController.signal;
    return timeoutMs ? AbortSignal.any([AbortSignal.timeout(timeoutMs), stop]) : stop;
  }
  async stop() {
    this.stopped = true;
    try { this.stopController.abort(new Error("node stopped")); } catch {}
    // wake every pending waitForTopicPeers poll and clear its (ref'd) 250 ms timer
    for (const w of this._waiters) { clearTimeout(w.t); w.resolve(); }
    this._waiters.clear();
    clearInterval(this.pruneTimer);
    clearInterval(this.relayTimer);
    clearInterval(this.bootTimer);
    clearTimeout(this.bootKick);
    this.stopRedial();
    this.relayNet?.stop();
    this.seeds?.stop();
    this.stopRelayHealth?.();
    await this.node.stop();
    await this.opts.datastore?.close?.().catch?.(() => {});
    liveCodNodes.delete(this);
    const owned = new Set(trackedSockets);
    destroyOrphanSockets(owned);
    // a dial aborted mid-handshake can still finish opening its socket shortly after stop: sweep the same set again
    if (!liveCodNodes.size) for (const ms of [250, 1000, 2500]) setTimeout(() => destroyOrphanSockets(owned), ms).unref?.();
  }
  /** @libp2p/bootstrap dials the list once at start; re-dial it whenever we have no peers at all
   *  (bootstrap node offline at boot, restarted, or our network dropped). */
  keepConnected(everyMs = 15000) {
    const rn = this.opts.relayNetCfg || {};
    if (!(this.opts.bootstrap || []).length && !this.opts.datastore && !(rn.publicBootstrap && !this.opts.lan) && !this.seedsConfigured()) return;
    // rejoin soon after boot even if the bootstrap list is empty or down (persisted peers, public fallback)
    this.bootKick = setTimeout(() => this.ensureConnected().catch(() => {}), 2500);
    this.bootKick.unref?.();
    this.bootTimer = setInterval(() => {
      if (this.node.getPeers().length === 0) this.ensureConnected().catch(() => {});
    }, everyMs);
    this.bootTimer.unref?.();
  }
  // -------------------------------------------------- redial known providers
  /**
   * Buyer side: remember every peer that speaks the job protocol (identify) or answered a request, and when the connection
   * to one is gone (it closed, the link dropped, the provider restarted) dial it again with exponential backoff. Before
   * this a lost provider connection stayed lost until the MCP server was restarted: nothing re-dialed a peer once any
   * other peer (or the peer store) existed.
   */
  enableRedial({ baseMs = 1000, maxMs = 60000, ttlMs = 30 * 60e3, max = 64 } = {}) {
    if (this.redial) return this;
    this.redial = { baseMs, maxMs, ttlMs, max, peers: new Map(), stopped: false };
    const note = (pid, protocols) => { if (!protocols || protocols.includes(PROTO.job)) this.rememberPeer(pid); };
    this.node.addEventListener("peer:identify", (e) => { try { note(e.detail.peerId, e.detail.protocols); } catch {} });
    // Seen on the PC<->Z640 LAN after a connection churn (both sides dial each other, two connections to the same peer, one of
    // them closes): the provider stays "connected" but is no longer a subscriber of the market topic, bids reach nobody
    // ("no market peers seen yet", unfilled for minutes) and nothing re-dials because a connection exists. A remembered
    // provider that is connected but absent from the market topic on two checks in a row gets its connections closed and
    // re-dialed, which restarts the gossip handshake.
    const t = setInterval(() => this.healPubsub().catch(() => {}), 10000);
    t.unref?.();
    this.redial.watch = t;
    this.node.addEventListener("peer:disconnect", (e) => {
      const id = String(e.detail);
      if (!this.redial || this.redial.stopped || !this.redial.peers.has(id) || this.node.getConnections(e.detail).length) return;
      this.opts.log?.(`[p2p] lost connection to ${id.slice(-6)}; redialing with backoff`);
      this.scheduleRedial(e.detail);
    });
    return this;
  }
  rememberPeer(pid) {
    const r = this.redial;
    if (!r || r.stopped) return;
    const id = String(pid);
    if (id === this.peerId) return;
    const e = r.peers.get(id) || { fails: 0, timer: null };
    e.seen = Date.now();
    r.peers.delete(id);
    r.peers.set(id, e); // newest last
    while (r.peers.size > r.max) { const [old, oe] = r.peers.entries().next().value; clearTimeout(oe.timer); r.peers.delete(old); }
  }
  /** Schedule a redial of a remembered peer unless one is pending (delay: base * 2^fails, jittered, capped). */
  scheduleRedial(pid, delayMs) {
    const r = this.redial;
    const id = String(pid);
    const e = r && !r.stopped && r.peers.get(id);
    if (!e || e.timer) return;
    const d = delayMs ?? Math.min(r.maxMs, r.baseMs * 2 ** Math.min(e.fails, 10)) * (0.75 + Math.random() * 0.5);
    e.timer = setTimeout(() => { e.timer = null; this._redialOnce(id).catch(() => {}); }, d);
    e.timer.unref?.();
  }
  async _redialOnce(id) {
    const r = this.redial;
    const e = r && r.peers.get(id);
    if (!e || r.stopped) return;
    if (this.node.getConnections(peerIdFromString(id)).some((c) => c.status === "open")) { e.fails = 0; e.seen = Date.now(); return; }
    if (Date.now() - e.seen > r.ttlMs) { r.peers.delete(id); return; } // gone for good: stop trying
    try {
      await this.node.dial(peerIdFromString(id), { signal: this.dialSignal(8000) });
      e.fails = 0;
      e.seen = Date.now();
      this.opts.log?.(`[p2p] reconnected to ${id.slice(-6)}`);
    } catch (err) {
      e.fails++;
      this.scheduleRedial(id);
    }
  }
  /** Reset the connection to remembered providers that are connected but not subscribed to the market topic (see enableRedial).
   *  force: act on the first sighting (a bid is about to be published). Returns the peers reset. */
  async healPubsub({ force = false } = {}) {
    const r = this.redial;
    if (!r || r.stopped) return [];
    const subs = new Set(this.node.services.pubsub.getSubscribers(TOPICS.market).map(String));
    const out = [];
    for (const [id, e] of r.peers) {
      const pid = peerIdFromString(id);
      const connected = this.node.getConnections(pid).some((c) => c.status === "open");
      if (!connected || subs.has(id)) { e.silent = 0; continue; }
      e.silent = (e.silent || 0) + 1;
      if (!force && e.silent < 2) continue;
      if (Date.now() - (e.healedAt || 0) < 8000) continue; // one reset per peer per 8 s
      e.healedAt = Date.now();
      e.silent = 0;
      this.opts.log?.(`[p2p] ${id.slice(-6)} is connected but not subscribed to the market topic; resetting the connection`);
      await this.node.hangUp(pid).catch(() => {});
      this.scheduleRedial(pid, 100);
      out.push(id);
    }
    return out;
  }
  /** Dial now every remembered peer we have no open connection to (the caller is about to need them). */
  async redialNow(timeoutMs = 5000) {
    const r = this.redial;
    if (!r || r.stopped) return 0;
    const lost = [...r.peers.keys()].filter((id) => !this.node.getConnections(peerIdFromString(id)).some((c) => c.status === "open"));
    await Promise.all(lost.map((id) => this.node.dial(peerIdFromString(id), { signal: this.dialSignal(timeoutMs) }).then(() => { const e = r.peers.get(id); if (e) { e.fails = 0; e.seen = Date.now(); } }).catch(() => {})));
    return lost.length;
  }
  stopRedial() {
    const r = this.redial;
    if (!r) return;
    r.stopped = true;
    clearInterval(r.watch);
    for (const e of r.peers.values()) clearTimeout(e.timer);
  }
  /**
   * Our addresses ordered for a bid: /p2p-circuit first, then public addresses, then private / loopback ones, so the
   * relay address a NAT'd buyer depends on is never pushed out of the bid's 8-address slice by LAN interfaces.
   */
  bidAddrs() {
    return orderBidAddrs(this.addrs());
  }
  /**
   * Before bidding: a buyer that relies on a relay (no public address of its own) but has no /p2p-circuit address yet
   * waits briefly for the reservation, so the bid carries an address providers can dial back. Resolves true if a
   * circuit address is present. Gives up after timeoutMs (the bid still goes out, e.g. when the relay is down).
   */
  async waitForRelayAddr(timeoutMs = Number(process.env.COD_BID_RELAY_WAIT_MS || 8000)) {
    if (this.hasRelayAddr()) return true;
    const addrs = this.addrs();
    const relays = this.opts.relays || [];
    const usesRelay = relays.length > 0 || (this.discoveredRelaySlots ?? 0) > 0;
    if (!usesRelay || addrs.some(isPublicAddr)) return false;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    if (this.relayReady) await Promise.race([Promise.resolve(this.relayReady).catch(() => {}), new Promise((r) => { setTimeout(r, Math.max(0, deadline - Date.now())).unref?.(); })]);
    while (!this.hasRelayAddr() && !this.stopped && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    if (!this.hasRelayAddr()) console.error(`[p2p] no /p2p-circuit address after waiting ${timeoutMs} ms for a relay reservation; bidding with ${addrs.length} local address(es) only`);
    return this.hasRelayAddr();
  }
  /** True while we hold a circuit-relay v2 reservation (we have a /p2p-circuit address). */
  hasRelayAddr() {
    return this.addrs().some((a) => a.includes("/p2p-circuit"));
  }
  /**
   * Keep a relay reservation: reserve on the first reachable relay now, and again whenever we lose it
   * (relay restarted, connection dropped). Replaces putting `${relay}/p2p-circuit` in the listen list,
   * which made libp2p refuse to start when the relay was offline at boot.
   */
  keepRelays(relays = [], everyMs = 15000) {
    if (!relays.length) return;
    const tm = this.node.components && this.node.components.transportManager;
    if (!tm) return;
    let busy = false;
    const attempt = async () => {
      if (busy || this.hasRelayAddr()) return;
      busy = true;
      try {
        for (const r of relays) {
          try {
            await this.node.dial(multiaddr(r), { signal: this.dialSignal(10000) }); // only ask a relay we can reach
            await tm.listen([multiaddr(`${r}/p2p-circuit`)]);
            if (this.hasRelayAddr()) return;
          } catch (e) {
            // was swallowed silently: a relay whose reservation reply cannot be decoded looked like "no relay"
            this.relayReserveFailures = (this.relayReserveFailures || 0) + 1;
            const msg = String((e && e.message) || e);
            if (process.env.COD_DEBUG_P2P || this.relayReserveFailures === 1 || this.relayReserveFailures % 20 === 0)
              console.error(`[p2p] relay reservation on ${r} failed (#${this.relayReserveFailures}): ${msg}`);
          }
        }
      } finally {
        busy = false;
      }
    };
    this.relayReady = attempt();
    this.relayTimer = setInterval(() => attempt().catch(() => {}), everyMs);
    this.relayTimer.unref?.();
  }
  seedsConfigured() {
    const o = this.seeds?.o;
    return !!(o && ((o.mirrors?.length && o.keys?.length) || o.onchainFn));
  }
  /** Get at least one peer: bootstrap list, then peers seen in earlier runs (persisted peer store, including seeds learned
   *  by peer exchange), then the external seed sources (on-chain registry + signed seed list from the mirrors, seeds.js),
   *  then (last resort) the public libp2p bootstrap nodes, which give an observed address / AutoNAT checks until a cod
   *  peer shows up. */
  ensureConnected() {
    // one run at a time: the boot kick and a caller (or the 15 s timer) used to run it twice in parallel, dialing everything
    // twice and labelling the result after whichever finished first
    if (!this._ensuring) this._ensuring = this._ensureConnected().finally(() => { this._ensuring = null; });
    return this._ensuring;
  }
  async _ensureConnected() {
    if (this.node.getPeers().length) return "connected";
    // Self-sustaining join order: the local verified peer / seed cache first, then on-chain ProviderRegistry seeds
    // (+ signed mirror list) alongside the shipped bootstrap list, which is kept as a fallback seed. A dead or
    // unreachable hardcoded bootstrap therefore never delays or blocks joining through discovered peers.
    if (this.opts.datastore) {
      const known = await knownPeers(this.node, 20, { lan: !!this.opts.lan });
      await this.dialPool(known.map((p) => () => this.node.dial(p.id, { signal: this.dialSignal(8000) })), 4, 3);
      if (this.node.getPeers().length) return "peerstore";
    }
    if (this.seeds) {
      // seeds learned earlier (peer exchange / an earlier signed list) that the peer store pruned or never had;
      // validated before dialing, pruned from the cache after repeated failures
      await this.seeds.dialSeeds(this.seeds.cachedSeeds(), { want: 3, prune: true });
      if (this.node.getPeers().length) return "seed-cache";
    }
    const bootDials = async () => {
      for (const a of this.opts.bootstrap || []) {
        if (this.node.getPeers().length >= 3) break;
        await this.dial(a, 10000).catch(() => {});
      }
    };
    const external = this.seeds && this.seedsConfigured() ? this.seeds.joinViaExternal().catch(() => 0) : Promise.resolve(0);
    await Promise.all([bootDials(), external]);
    if (this.node.getPeers().length) {
      const boot = new Set((this.opts.bootstrap || []).map((a) => String(a).split("/p2p/").pop()));
      if (this.node.getPeers().some((p) => boot.has(p.toString()))) return "bootstrap";
      return this.seeds && this.seedsConfigured() ? "seed-list" : "connected";
    }
    if ((this.opts.relayNetCfg || {}).publicBootstrap && !this.opts.lan) {
      for (const a of PUBLIC_LIBP2P_BOOTSTRAP) await this.dial(a, 10000).catch(() => {});
      if (this.node.getPeers().length) return "public-libp2p";
    }
    return "none";
  }
  /** Run dial tasks with bounded concurrency until `want` peers are connected. */
  async dialPool(tasks, concurrency = 4, want = 3) {
    const q = [...tasks];
    const worker = async () => {
      while (q.length && this.node.getPeers().length < want) await q.shift()().catch(() => {});
    };
    await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, q.length)) }, worker));
  }
  async dial(addr, timeoutMs) {
    return this.node.dial(typeof addr === "string" ? multiaddr(addr) : addr, { signal: this.dialSignal(timeoutMs) });
  }
  // -------------------------------------------------- DHT provider records
  /** Announce capability keys as DHT provider records, `concurrency` at a time (was one after another: 4+ keys x 15 s
   *  timeouts made a restart take ~68 s on a small LAN DHT, P-1). Returns the keys that were announced. */
  async provide(caps, { concurrency = 8, timeoutMs = 15000 } = {}) {
    const ok = new Set();
    const queue = [...caps];
    const worker = async () => {
      for (let c; (c = queue.shift()) !== undefined; ) {
        try {
          await this.node.contentRouting.provide(await capabilityCid(c), { signal: AbortSignal.timeout(timeoutMs) });
          ok.add(c);
        } catch {}
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, caps.length)) }, worker));
    return caps.filter((c) => ok.has(c));
  }
  async findProviders(cap, { timeoutMs = 8000, max = 20 } = {}) {
    const seen = new Map();
    try {
      for await (const p of this.node.contentRouting.findProviders(await capabilityCid(cap), { signal: AbortSignal.timeout(timeoutMs) })) {
        if (p.id.equals(this.node.peerId)) continue;
        seen.set(p.id.toString(), { peerId: p.id.toString(), addrs: p.multiaddrs.map((a) => a.toString()) });
        if (seen.size >= max) break;
      }
    } catch {}
    return [...seen.values()];
  }
  // -------------------------------------------------- gossip
  subscribe(topic, handler) {
    if (!this.gossipHandlers.has(topic)) {
      this.gossipHandlers.set(topic, new Set());
      this.node.services.pubsub.subscribe(topic);
    }
    this.gossipHandlers.get(topic).add(handler);
  }
  /** Cold start: wait until at least one connected peer is known to subscribe to `topic` (the gossip mesh needs a few
   *  seconds after boot), so a bid published right after startup is not sent into the void. Returns true if a peer was seen. */
  async waitForTopicPeers(topic, timeoutMs = 15000) {
    const ps = this.node.services.pubsub;
    for (const end = Date.now() + timeoutMs; Date.now() < end && !this.stopped; ) {
      if (ps.getSubscribers(topic).length > 0) return true;
      // mrbuho-O (BUG-007): the poll timer is ref'd; stop() clears it and wakes the waiter, otherwise a caller that
      // stopped the node while this wait was still running kept the process alive until timeoutMs ran out.
      await new Promise((resolve) => {
        const w = { resolve, t: null };
        w.t = setTimeout(() => { this._waiters?.delete(w); resolve(); }, 250);
        (this._waiters ??= new Set()).add(w);
      });
    }
    return !this.stopped && ps.getSubscribers(topic).length > 0;
  }
  /**
   * Before bidding: make sure at least one connected peer is known to subscribe to `topic`. Waits in short slices;
   * between slices it re-dials the bootstrap nodes (a connection that failed or was dropped at start) and re-announces
   * our own subscription (a peer that connected before we subscribed may have missed it). Returns true once a
   * subscriber is seen, false after `timeoutMs` (the caller bids anyway: gossip may still reach providers).
   */
  async ensureTopicPeers(topic, timeoutMs = 15000, sliceMs = 3000) {
    const ps = this.node.services.pubsub;
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (await this.waitForTopicPeers(topic, Math.max(0, Math.min(sliceMs, end - Date.now())))) return true;
      if (this.stopped || Date.now() >= end) return false;
      for (const a of this.opts.bootstrap || []) await this.dial(a, 5000).catch(() => {});
      await this.redialNow().catch(() => {}); // providers we had a connection with, now gone
      if ((await this.healPubsub({ force: true }).catch(() => [])).length) await new Promise((r) => setTimeout(r, 1500)); // connected but silent: reset
      if (!this.node.getPeers().length) await this.ensureConnected().catch(() => {});
      if (this.node.getPeers().length) {
        try {
          ps.unsubscribe(topic);
          ps.subscribe(topic); // re-announce to every connected peer
        } catch {}
      }
    }
  }
  async publish(topic, obj) {
    return this.node.services.pubsub.publish(topic, enc.encode(JSON.stringify(obj)));
  }
  // -------------------------------------------------- request/response
  /**
   * Inbound request admission (R2-3): every protocol accepted 32 streams per connection, each buffering up to 4 MiB, and peer
   * ids are free - a few identities could make a provider buffer gigabytes (OOM). Requests being read are capped per peer, per
   * public IP and overall; requests being handled are capped per peer and overall. Excess streams are reset at once.
   */
  admit(peer, ip, phase) {
    const L = (this.limits ||= { read: new Map(), run: new Map(), readAll: 0, runAll: 0 });
    const cap = phase === "read" ? { peer: 8, ip: 16, all: num(process.env.COD_MAX_INBOUND_READS, 32) } : { peer: 16, ip: Infinity, all: num(process.env.COD_MAX_INBOUND_REQS, 256) };
    const m = L[phase], allKey = phase + "All";
    const keys = ["p:" + peer, ...(ip && ipClass(ip) === "public" ? ["i:" + ip] : [])];
    if (L[allKey] >= cap.all || (m.get(keys[0]) || 0) >= cap.peer || (keys[1] && (m.get(keys[1]) || 0) >= cap.ip)) return null;
    L[allKey]++; for (const k of keys) m.set(k, (m.get(k) || 0) + 1);
    let done = false;
    return () => { if (done) return; done = true; L[allKey]--; for (const k of keys) { const n = (m.get(k) || 1) - 1; n ? m.set(k, n) : m.delete(k); } };
  }
  async handle(protocol, fn, { maxBytes = MAX_MSG } = {}) {
    await this.node.handle(protocol, async (stream, connection) => {
      const lp = lpStream(stream, { maxDataLength: maxBytes });
      const peer = connection.remotePeer.toString();
      const h = connection.limits ? null : maHost(connection.remoteAddr?.toString?.() || "");
      const ip = h?.kind === "ip" ? h.host : null;
      let freeRead = this.admit(peer, ip, "read"), freeRun = null;
      try {
        if (!freeRead) throw Object.assign(new Error("too many inbound requests"), { code: "busy" });
        const req = JSON.parse(dec.decode((await lp.read({ signal: AbortSignal.timeout(15000) })).subarray()));
        freeRead(); freeRead = null;
        freeRun = this.admit(peer, ip, "run");
        if (!freeRun) throw Object.assign(new Error("too many inbound requests"), { code: "busy" });
        let res;
        try {
          if (req === null || typeof req !== "object") throw Object.assign(new Error("request must be a JSON object"), { code: "bad_request" });
          res = await fn(req, connection.remotePeer.toString(), connection);
        } catch (e) {
          res = { error: scrubRemoteError(e.message || e), code: typeof e.code === "string" ? e.code.slice(0, 64) : e.code };
        }
        await lp.write(enc.encode(JSON.stringify(res ?? {})));
        freeRun(); freeRun = null;
        reapStream(stream); // a requester that never closes its end would pin this stream (32 per peer and protocol) for good
        await stream.close();
      } catch (e) {
        stream.abort?.(e);
      } finally {
        freeRead?.(); freeRun?.();
      }
    }, { runOnLimitedConnection: true });
  }
  /**
   * Open a protocol stream, reusing an open connection (direct, or relayed) when there is one. dialProtocol
   * on a peer we only reach through a relay first retries the peer's direct addresses (its private LAN /
   * loopback ones are unreachable from here), which cost seconds per request - long enough that accepts
   * from providers behind NAT missed the buyer's bid window. Falls back to a normal dial.
   */
  async openStream(pid, protocol, timeoutMs) {
    const signal = AbortSignal.timeout(timeoutMs);
    const open = this.node.getConnections(pid).filter((c) => c.status === "open").sort((a, b) => !!a.limits - !!b.limits); // direct first
    for (const c of open) {
      try {
        return await c.newStream(protocol, { signal, runOnLimitedConnection: true });
      } catch (e) {
        if (signal.aborted || e.name === "UnsupportedProtocolError") throw e;
      }
    }
    return this.node.dialProtocol(pid, protocol, { signal, runOnLimitedConnection: true });
  }
  async request(peer, protocol, obj, { timeoutMs = 120000, addrs } = {}) {
    const pid = typeof peer === "string" ? peerIdFromString(peer) : peer;
    const mas = (addrs || []).flatMap((a) => { try { return [multiaddr(String(a))]; } catch { return []; } });
    // The addresses a peer just told us (signed bid / offer) replace what the peer store remembers. Merging kept every
    // address of every earlier run of that peer (ports change per start; the store keeps them for days), and a dial tries
    // them all: dead UDP/LAN entries hang, so a fresh buyer on the same PC was not reachable for the 10 s the accept
    // gets (issue #32). Relayed (circuit) entries stay: they are not part of the peer's own listen list.
    if (mas.length) {
      const old = await this.node.peerStore.get(pid).then((r) => r.addresses.map((x) => x.multiaddr).filter((m) => String(m).includes("/p2p-circuit"))).catch(() => []);
      await this.node.peerStore.patch(pid, { multiaddrs: [...mas, ...old] }).catch(() => this.node.peerStore.merge(pid, { multiaddrs: mas }).catch(() => {}));
    }
    const stream = await this.openStream(pid, protocol, Math.min(timeoutMs, 30000)).catch((e) => {
      this.scheduleRedial(pid); // no connection to a peer we had: keep trying in the background
      throw Object.assign(e, { notDelivered: true }); // the request never reached the peer
    });
    const lp = lpStream(stream, { maxDataLength: MAX_MSG });
    let res;
    try {
      await lp.write(enc.encode(JSON.stringify(obj)));
      res = JSON.parse(dec.decode((await lp.read({ signal: AbortSignal.timeout(timeoutMs) })).subarray()));
    } catch (e) {
      // timeout / reset / bad reply: without this the stream stays open on both sides. libp2p allows 32 inbound streams per
      // peer and protocol, so after a few timed-out jobs every later request to that peer failed (connection looked dead)
      try { stream.abort(e); } catch {}
      throw e;
    }
    await stream.close().catch(() => { try { stream.abort(new Error("close failed")); } catch {} });
    if (protocol === PROTO.job || protocol === PROTO.jobStream || protocol === PROTO.host) this.rememberPeer(pid); // providers only (a starter node answering /cod/book is not one)
    // R3-1: the remote side chose this text (it need not run scrubRemoteError): no control / bidi characters (terminal escape
    // sequences, fake log lines), bounded length, string code.
    if (res && res.error) throw Object.assign(new Error(cleanRemoteText(res.error, 500)), { code: typeof res.code === "string" ? cleanRemoteText(res.code, 64) : undefined, remote: true });
    return res;
  }

  /**
   * Multi-frame request/response handler for streaming protocols (e.g. /cod/job-stream/1.1.0).
   * Reads one length-prefixed JSON request, invokes fn(req, from, { send }), and writes either
   * a terminal { type: "final", data } frame or an { error, code } frame.
   */
  async handleStream(protocol, fn, { maxBytes = MAX_MSG } = {}) {
    await this.node.handle(protocol, async (stream, connection) => {
      const lp = lpStream(stream, { maxDataLength: maxBytes });
      const peer = connection.remotePeer.toString();
      const h = connection.limits ? null : maHost(connection.remoteAddr?.toString?.() || "");
      const ip = h?.kind === "ip" ? h.host : null;
      let freeRead = this.admit(peer, ip, "read"), freeRun = null;
      let writeChain = Promise.resolve();
      const send = (frame) => {
        const bytes = enc.encode(JSON.stringify(frame));
        writeChain = writeChain.then(() => lp.write(bytes)).catch(() => {});
        return writeChain;
      };
      try {
        if (!freeRead) throw Object.assign(new Error("too many inbound requests"), { code: "busy" });
        const req = JSON.parse(dec.decode((await lp.read({ signal: AbortSignal.timeout(15000) })).subarray()));
        freeRead(); freeRead = null;
        freeRun = this.admit(peer, ip, "run");
        if (!freeRun) throw Object.assign(new Error("too many inbound requests"), { code: "busy" });
        let res;
        try {
          if (req === null || typeof req !== "object") throw Object.assign(new Error("request must be a JSON object"), { code: "bad_request" });
          res = await fn(req, peer, { send });
        } catch (e) {
          await writeChain;
          await lp.write(enc.encode(JSON.stringify({ error: scrubRemoteError(e.message || e), code: typeof e.code === "string" ? e.code.slice(0, 64) : e.code })));
          freeRun(); freeRun = null;
          reapStream(stream);
          await stream.close();
          return;
        }
        await writeChain;
        await lp.write(enc.encode(JSON.stringify({ type: "final", data: res ?? {} })));
        freeRun(); freeRun = null;
        reapStream(stream);
        await stream.close();
      } catch (e) {
        stream.abort?.(e);
      } finally {
        freeRead?.(); freeRun?.();
      }
    }, { runOnLimitedConnection: true });
  }
  /**
   * Open a streaming protocol request: sends obj, invokes onFrame(frame) for each intermediate
   * { type: "delta", ... } frame, and resolves with the terminal { type: "final", data } payload.
   */
  async requestStream(peer, protocol, obj, { timeoutMs = 300000, addrs, onFrame = null, maxFrames = 65536 } = {}) {
    const pid = typeof peer === "string" ? peerIdFromString(peer) : peer;
    const mas = (addrs || []).flatMap((a) => { try { return [multiaddr(String(a))]; } catch { return []; } });
    if (mas.length) {
      const old = await this.node.peerStore.get(pid).then((r) => r.addresses.map((x) => x.multiaddr).filter((m) => String(m).includes("/p2p-circuit"))).catch(() => []);
      await this.node.peerStore.patch(pid, { multiaddrs: [...mas, ...old] }).catch(() => this.node.peerStore.merge(pid, { multiaddrs: mas }).catch(() => {}));
    }
    const stream = await this.openStream(pid, protocol, Math.min(timeoutMs, 30000)).catch((e) => {
      this.scheduleRedial(pid);
      throw Object.assign(e, { notDelivered: true });
    });
    const lp = lpStream(stream, { maxDataLength: MAX_MSG });
    const deadlineAt = Date.now() + timeoutMs;
    let finalRes = null;
    try {
      await lp.write(enc.encode(JSON.stringify(obj)));
      for (let frames = 0; frames < maxFrames; frames++) {
        const left = Math.max(1000, deadlineAt - Date.now());
        const raw = await lp.read({ signal: AbortSignal.timeout(left) });
        const frame = JSON.parse(dec.decode(raw.subarray()));
        if (frame && frame.error) {
          throw Object.assign(new Error(cleanRemoteText(frame.error, 500)), { code: typeof frame.code === "string" ? cleanRemoteText(frame.code, 64) : undefined, remote: true });
        }
        if (frame && frame.type === "final") {
          finalRes = frame.data ?? {};
          break;
        }
        if (frame && frame.type === "delta" && typeof onFrame === "function") {
          try { onFrame(frame); } catch {}
        }
      }
      if (finalRes === null) throw new Error("stream ended without final result");
    } catch (e) {
      try { stream.abort(e); } catch {}
      throw e;
    }
    await stream.close().catch(() => { try { stream.abort(new Error("close failed")); } catch {} });
    if (protocol === PROTO.job || protocol === PROTO.jobStream || protocol === PROTO.host) this.rememberPeer(pid);
    return finalRes;
  }
}
