// Seed discovery: how a brand-new node finds the network when the first bootstrap node (or every address shipped with
// the installer) is offline. Nothing here depends on one PC. Sources, in the order a node with no peers tries them:
//   1. bootstrap addresses shipped in network.json / chain.json / node.json / COD_BOOTSTRAP     (p2p.js ensureConnected)
//   2. its own persisted peer store, which also holds seeds learned by peer exchange (below)   (p2p.js ensureConnected)
//   3. external seed sources, fetched in parallel and merged (this file, SeedService.joinViaExternal):
//        a. on-chain: providers in the ProviderRegistry whose `meta` carries `seed=<multiaddr>` (opt-in COD_SEED_ONCHAIN=1,
//           no contract change: meta is an existing free-form field). The /p2p/<id> must equal the peer id registered
//           on-chain by that wallet, so only staked/registered identities can appear here.
//        b. a signed seed list fetched from HTTPS mirrors (seedMirrors in network.json). Signed with Ed25519 by a network
//           key whose public half ships with the installer (seedKeys), so a hijacked mirror cannot inject peers; expiry,
//           chain id and a sequence number (no rollback to an older list) are checked too.
//   4. public libp2p bootstrap nodes (last resort: observed address / AutoNAT only, they do not speak /cod/*)
// Once connected to ANY cod peer, peer exchange (/cod/seeds/1.0.0) keeps the cache fresh: each node answers with itself
// (only if it is a seed candidate: AutoNAT-confirmed public for COD_SEED_MIN_UPTIME_MIN, not opted out with
// COD_SEED_ADVERTISE=0) and with seeds it has verified itself. A seed is only re-served by a node that talked to it
// directly and saw it advertise itself, so opted-out nodes never spread and peers cannot vouch for made-up addresses.
// LAN / loopback addresses never leave the LAN: they are only exchanged on LAN-only networks (lan: true) and only with a
// requester that is itself on a LAN / loopback connection.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns";
import { multiaddr } from "@multiformats/multiaddr";
import { peerIdFromString, peerIdFromMultihash } from "@libp2p/peer-id";
import * as Digest from "multiformats/hashes/digest";
import { hostGroup } from "./relaynet.js";

export const SEEDS_PROTO = "/cod/seeds/1.0.0";
export const SEED_LIST_VERSION = 1;
export const MAX_SEEDS_PER_REPLY = 16;
export const MAX_ADDRS_PER_SEED = 4;
export const MAX_SEEDS_IN_LIST = 64;
export const MAX_LIST_BYTES = 64 * 1024;
export const MAX_LIST_LIFETIME_MS = 31 * 86400e3;
const num = (v, d) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const list = (v) => (v ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : []);

/** Settings from env (createCodNode o.seeds overrides). */
export function seedConfig(env = process.env) {
  return {
    advertise: env.COD_SEED_ADVERTISE !== "0",
    exchange: env.COD_SEED_EXCHANGE !== "0",
    minUptimeMs: num(env.COD_SEED_MIN_UPTIME_MIN, 30) * 60e3,
    mirrors: list(env.COD_SEED_MIRRORS),
    keys: list(env.COD_SEED_KEYS),
    allowHttp: env.COD_SEED_ALLOW_HTTP === "1",
    onchain: env.COD_SEED_ONCHAIN_READ !== "0",
  };
}

// ------------------------------------------------------------------ address classes
const PRIV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
/**
 * "public" | "lan" | "local" (loopback / link-local / unspecified / multicast) | null (relay circuit, malformed).
 * Seeds are dialed by strangers, so only plain transport addresses count.
 */
export function addrClass(ma) {
  const s = String(ma);
  if (s.includes("/p2p-circuit")) return null;
  let m = /^\/ip4\/(\d+\.\d+\.\d+\.\d+)\//.exec(s);
  if (m) {
    const [a, b] = m[1].split(".").map(Number);
    if (a === 127 || a === 0 || (a === 169 && b === 254) || a >= 224) return "local";
    return PRIV4.test(m[1]) ? "lan" : "public";
  }
  m = /^\/ip6\/([0-9a-f:.]+)\//i.exec(s);
  if (m) {
    const ip = m[1].toLowerCase();
    if (/^(::1?$|::ffff:|fe[89ab]|ff)/.test(ip)) return "local";
    if (/^f[cd]/.test(ip)) return "lan";
    return "public";
  }
  m = /^\/(dns|dns4|dns6|dnsaddr)\/([^/]+)\//.exec(s);
  if (m) {
    const h = m[2].toLowerCase();
    if (h === "localhost" || h.endsWith(".localhost")) return "local";
    if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home") || h.endsWith(".internal") || !h.includes(".")) return "lan";
    return "public";
  }
  return null;
}
const TRANSPORT = /^\/(ip4|ip6|dns|dns4|dns6|dnsaddr)\/[^/]+\/(tcp\/\d+(\/(ws|wss|tls\/ws))?|udp\/\d+\/quic-v1)\/p2p\/[^/]+$/;
/** Which address classes may travel over a connection whose remote address has class `connClass`. */
export function allowedClasses({ lan = false, connClass = "public" } = {}) {
  if (!lan) return new Set(["public"]);
  if (connClass === "local") return new Set(["public", "lan", "local"]);
  if (connClass === "lan") return new Set(["public", "lan"]);
  return new Set(["public"]);
}
/** Classify the remote end of a libp2p connection (relayed connections count as public: they cross the internet). */
export function connClassOf(conn) {
  if (!conn || conn.limits) return "public";
  return addrClass(String(conn.remoteAddr || "")) || "public";
}
function validPeerId(id) {
  try { peerIdFromString(String(id)); return true; } catch { return false; }
}
/**
 * One seed address: well-formed libp2p transport multiaddr ending in /p2p/<peerId> (or completed with `peerId`),
 * < 300 chars, in an allowed class. Returns the normalized string or null.
 */
export function normalizeSeedAddr(a, { allow = new Set(["public"]), peerId = null } = {}) {
  let s = String(a || "").trim();
  if (!s || s.length > 300) return null;
  if (peerId && !/\/p2p\/[^/]+$/.test(s)) s = `${s}/p2p/${peerId}`;
  if (!TRANSPORT.test(s)) return null;
  const id = s.split("/p2p/").pop();
  if (peerId && id !== String(peerId)) return null;
  if (!validPeerId(id)) return null;
  const c = addrClass(s);
  if (!c || !allow.has(c)) return null;
  try { multiaddr(s); } catch { return null; }
  return s;
}
/**
 * Discovered addresses (on-chain meta, peer cache, peer exchange) are dialed only if the name really points at the
 * internet: a DNS name is resolved and every answer must be a public IP (a name that resolves to loopback, RFC 1918,
 * CGNAT / Tailscale 100.64/10 or link-local is refused). /dnsaddr names hide their targets in TXT records, so they are
 * not accepted from discovered sources. Literal IPs were already classified by normalizeSeedAddr. LAN-only networks
 * (lan: true) skip this. Configured bootstrap addresses are not discovered and are not checked here.
 */
export async function resolvesPublic(addr, { lan = false, lookup = (h) => dns.promises.lookup(h, { all: true }), timeoutMs = 4000 } = {}) {
  if (lan) return true;
  const m = /^\/(dns|dns4|dns6|dnsaddr)\/([^/]+)\//.exec(String(addr));
  if (!m) return addrClass(addr) === "public";
  if (m[1] === "dnsaddr") return false;
  try {
    const ans = await Promise.race([lookup(m[2]), new Promise((_, rej) => setTimeout(() => rej(new Error("dns timeout")), timeoutMs).unref?.())]);
    const list = Array.isArray(ans) ? ans : [ans];
    return list.length > 0 && list.every((a) => addrClass(`/${net_is6(a.address) ? "ip6" : "ip4"}/${a.address}/tcp/1`) === "public");
  } catch {
    return false;
  }
}
function net_is6(ip) { return String(ip).includes(":"); }
/** Seeds from an untrusted source -> [{ peerId, addrs }] (each address checked, one peer id per seed, capped). */
export function sanitizeSeeds(seeds, { allow = new Set(["public"]), max = MAX_SEEDS_IN_LIST, exclude = [] } = {}) {
  const out = new Map();
  const ex = new Set(exclude.map(String));
  for (const s of Array.isArray(seeds) ? seeds.slice(0, max * 4) : []) {
    const raw = typeof s === "string" ? [s] : Array.isArray(s?.addrs) ? s.addrs.slice(0, 16) : [];
    for (const a of raw) {
      const n = normalizeSeedAddr(a, { allow });
      if (!n) continue;
      const id = n.split("/p2p/").pop();
      if (ex.has(id)) continue;
      const e = out.get(id) || (out.size < max ? { peerId: id, addrs: [] } : null);
      if (!e) continue;
      if (!e.addrs.includes(n) && e.addrs.length < MAX_ADDRS_PER_SEED) e.addrs.push(n);
      out.set(id, e);
    }
  }
  return [...out.values()];
}
/**
 * Merge seed lists in priority order: dedupe by peer id (addresses unioned, capped), and at most `perGroup` seeds per
 * host group (IPv4 /24, IPv6 /48, DNS name) so one operator minting peer ids cannot fill the list.
 */
export function mergeSeeds(lists, { max = MAX_SEEDS_IN_LIST, perGroup = num(process.env.COD_SEED_PER_SUBNET, 2) } = {}) {
  const byId = new Map(), groups = new Map();
  for (const l of lists) for (const s of l || []) {
    if (!s || !s.peerId || !Array.isArray(s.addrs) || !s.addrs.length) continue;
    const e = byId.get(s.peerId);
    if (e) { for (const a of s.addrs) if (!e.addrs.includes(a) && e.addrs.length < MAX_ADDRS_PER_SEED) e.addrs.push(a); continue; }
    if (byId.size >= max) continue;
    const g = hostGroup(s.addrs[0]);
    if ((groups.get(g) || 0) >= perGroup) continue;
    groups.set(g, (groups.get(g) || 0) + 1);
    byId.set(s.peerId, { ...s, addrs: s.addrs.slice(0, MAX_ADDRS_PER_SEED) });
  }
  return [...byId.values()];
}

// ------------------------------------------------------------------ signed seed lists
/** Deterministic JSON (sorted keys, no whitespace): what the signature covers. */
export function canonicalJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
}
const b64u = (b) => Buffer.from(b).toString("base64url");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
/** "ed25519:<base64url of the raw 32-byte public key>" -> KeyObject (throws on anything else). */
export function parseSeedKey(k) {
  const m = /^ed25519:([A-Za-z0-9_-]{43})$/.exec(String(k || "").trim());
  if (!m) throw new Error("seed key must be ed25519:<43 base64url chars>");
  const raw = Buffer.from(m[1], "base64url");
  if (raw.length !== 32) throw new Error("seed key must be 32 bytes");
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" });
}
export function publicSeedKey(keyObject) {
  const pub = keyObject?.type === "public" ? keyObject : crypto.createPublicKey(keyObject);
  const der = pub.export({ format: "der", type: "spki" });
  return "ed25519:" + b64u(der.subarray(der.length - 32));
}
/** New signing key: { publicKey: "ed25519:...", privateKeyPem } (keep the PEM private; ship only publicKey). */
export function generateSeedKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return { publicKey: publicSeedKey(publicKey), privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}
/** Signing key file (0600): created by `cod-node seeds keygen`; holds the private PEM and the public key. */
export function loadSeedKeyFile(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const priv = crypto.createPrivateKey(j.privateKeyPem);
  return { privateKey: priv, publicKey: publicSeedKey(priv) };
}
export function writeSeedKeyFile(file) {
  if (fs.existsSync(file)) throw Object.assign(new Error(`${file} exists (refusing to overwrite a signing key)`), { code: "exists" });
  const k = generateSeedKey();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, kind: "cod-seed-signing-key", publicKey: k.publicKey, privateKeyPem: k.privateKeyPem }, null, 1), { mode: 0o600, flag: "wx" });
  return { file, publicKey: k.publicKey };
}
/** Sign an unsigned list object. Returns a new object with keyId (the public key) and sig (base64url Ed25519). */
export function signSeedList(doc, privateKey) {
  const key = typeof privateKey === "string" ? crypto.createPrivateKey(privateKey) : privateKey;
  const body = { ...doc, keyId: publicSeedKey(key) };
  delete body.sig;
  return { ...body, sig: b64u(crypto.sign(null, Buffer.from(canonicalJson(body)), key)) };
}
/**
 * Verify a fetched seed list. `keys`: trusted public keys (network.json seedKeys). Checks: signature by a trusted key,
 * version, chain id (and network name if both set), issuedAt not in the future (10 min skew), not expired, lifetime
 * <= 31 days, seq >= minSeq (a mirror cannot roll a node back to an old list it has already moved past). Seeds are
 * sanitized (public addresses only, capped). Returns { ok: true, seq, seeds, expiresAt } or { ok: false, reason }.
 */
export function verifySeedList(doc, { keys = [], chainId = null, network = null, now = Date.now(), minSeq = 0, allow = new Set(["public"]) } = {}) {
  try {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, reason: "not an object" };
    if (doc.v !== SEED_LIST_VERSION) return { ok: false, reason: "unsupported version" };
    if (typeof doc.sig !== "string" || typeof doc.keyId !== "string") return { ok: false, reason: "unsigned" };
    if (!keys.includes(doc.keyId)) return { ok: false, reason: "signed by an untrusted key" };
    const { sig, ...body } = doc;
    const ok = crypto.verify(null, Buffer.from(canonicalJson(body)), parseSeedKey(doc.keyId), Buffer.from(sig, "base64url"));
    if (!ok) return { ok: false, reason: "bad signature" };
    if (chainId != null && Number(doc.chainId) !== Number(chainId)) return { ok: false, reason: `wrong chain ${doc.chainId}` };
    if (network && doc.network && doc.network !== network) return { ok: false, reason: `wrong network ${doc.network}` };
    const issued = Number(doc.issuedAt), exp = Number(doc.expiresAt), seq = Number(doc.seq);
    if (!Number.isFinite(issued) || !Number.isFinite(exp) || !Number.isSafeInteger(seq) || seq < 0) return { ok: false, reason: "bad issuedAt/expiresAt/seq" };
    if (issued > now + 10 * 60e3) return { ok: false, reason: "issued in the future" };
    if (exp <= now) return { ok: false, reason: "expired" };
    if (exp - issued > MAX_LIST_LIFETIME_MS) return { ok: false, reason: "lifetime above 31 days" };
    if (seq < minSeq) return { ok: false, reason: `older than the list already seen (seq ${seq} < ${minSeq})` };
    return { ok: true, seq, expiresAt: exp, issuedAt: issued, seeds: sanitizeSeeds(doc.seeds, { max: MAX_SEEDS_IN_LIST, allow }) };
  } catch (e) {
    return { ok: false, reason: "invalid: " + String(e.message || e).slice(0, 120) };
  }
}
/** Mirror URL policy: https only; http only for loopback hosts or with COD_SEED_ALLOW_HTTP=1 (tests / private mirrors). */
export function mirrorAllowed(url, { allowHttp = false } = {}) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  return allowHttp || ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
}
/** GET one mirror: timeout, size cap, JSON. */
export async function fetchSeedList(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000, maxBytes = MAX_LIST_BYTES, allowHttp = false } = {}) {
  if (!mirrorAllowed(url, { allowHttp })) throw new Error("mirror URL not allowed (https only)");
  const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error", headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const len = Number(r.headers?.get?.("content-length") || 0);
  if (len > maxBytes) throw new Error("seed list too large");
  let text = "";
  if (r.body?.getReader) {
    const rd = r.body.getReader();
    let n = 0;
    const parts = [];
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      n += value.length;
      if (n > maxBytes) { try { await rd.cancel(); } catch {} throw new Error("seed list too large"); }
      parts.push(value);
    }
    text = Buffer.concat(parts.map((p) => Buffer.from(p))).toString("utf8");
  } else {
    text = await r.text();
    if (text.length > maxBytes) throw new Error("seed list too large");
  }
  return JSON.parse(text);
}
/** Fetch every mirror in parallel; the newest (highest seq) valid list wins. Returns { seeds, seq, from } or { seeds: [], errors }. */
export async function fetchSignedSeeds(mirrors, opts = {}) {
  const errors = [];
  const res = await Promise.all((mirrors || []).slice(0, 8).map(async (url) => {
    try {
      const v = verifySeedList(await fetchSeedList(url, opts), opts);
      if (!v.ok) { errors.push(`${url}: ${v.reason}`); return null; }
      return { ...v, from: url };
    } catch (e) {
      errors.push(`${url}: ${String(e.message || e).slice(0, 120)}`);
      return null;
    }
  }));
  const best = res.filter(Boolean).sort((a, b) => b.seq - a.seq)[0];
  return best ? { seeds: best.seeds, seq: best.seq, from: best.from, expiresAt: best.expiresAt, errors } : { seeds: [], errors };
}

// ------------------------------------------------------------------ on-chain seeds (ProviderRegistry meta)
/** `seed=<multiaddr>` token for a provider's on-chain meta (only for a public address). */
export function seedMetaToken(addr, peerId) {
  const n = normalizeSeedAddr(addr, { peerId });
  return n ? `seed=${n}` : null;
}
/** Seed addresses in an on-chain meta string, kept only if they end in the wallet's registered peer id. */
export function parseSeedMeta(meta, peerId, { allow = new Set(["public"]) } = {}) {
  const out = [];
  for (const tok of String(meta || "").slice(0, 256).split(";")) {
    const m = /^seed=(\/.+)$/.exec(tok.trim());
    if (!m) continue;
    const n = normalizeSeedAddr(m[1], { peerId, allow });
    if (n && !out.includes(n)) out.push(n);
  }
  return out.slice(0, MAX_ADDRS_PER_SEED);
}
export function peerIdFromOnchainBytes(bytes) {
  const b = typeof bytes === "string" ? Buffer.from(bytes.replace(/^0x/, ""), "hex") : Buffer.from(bytes);
  return peerIdFromMultihash(Digest.decode(new Uint8Array(b))).toString();
}
/**
 * Read seeds from the ProviderRegistry (no contract change: `meta` is an existing field). Newest `scan` registrations
 * first; active providers only; staked ones ordered first. `registry` is an ethers Contract.
 */
export async function readOnchainSeeds(registry, { scan = 64, max = 16, concurrency = 8, allow = new Set(["public"]) } = {}) {
  const n = Number(await registry.providerCount());
  const idx = [];
  for (let i = n - 1; i >= 0 && idx.length < scan; i--) idx.push(i);
  const found = [];
  const work = async () => {
    for (let i; (i = idx.shift()) !== undefined; ) {
      try {
        const w = await registry.providerList(i);
        const p = await registry.getProvider(w);
        if (!p.active || !String(p.meta || "").includes("seed=")) continue;
        const pid = peerIdFromOnchainBytes(p.peerId);
        const addrs = parseSeedMeta(p.meta, pid, { allow });
        if (addrs.length) found.push({ peerId: pid, addrs, stake: BigInt(p.stake || 0), wallet: w, source: "onchain" });
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, idx.length)) }, work));
  found.sort((a, b) => (b.stake > a.stake ? 1 : b.stake < a.stake ? -1 : 0));
  return mergeSeeds([found], { max }).map(({ peerId, addrs, source }) => ({ peerId, addrs, source }));
}

// ------------------------------------------------------------------ rate limiting
/** Token buckets per key (bounded key count; the oldest key is evicted). */
export class RateLimiter {
  constructor({ burst = 2, perMs = 5 * 60e3, maxKeys = 5000, now = () => Date.now() } = {}) {
    Object.assign(this, { burst, perMs, maxKeys, now, b: new Map() });
  }
  take(key) {
    const t = this.now();
    let e = this.b.get(key);
    if (e) { e.tokens = Math.min(this.burst, e.tokens + ((t - e.t) / this.perMs)); e.t = t; this.b.delete(key); }
    else e = { tokens: this.burst, t };
    this.b.set(key, e);
    while (this.b.size > this.maxKeys) this.b.delete(this.b.keys().next().value);
    if (e.tokens < 1) return false;
    e.tokens -= 1;
    return true;
  }
}

// ------------------------------------------------------------------ seed book (what this node knows and has verified)
const DAY = 86400e3;
export class SeedBook {
  constructor({ file = null, max = 300, now = () => Date.now() } = {}) {
    Object.assign(this, { file, max, now, seeds: new Map(), listSeq: 0, self: null });
    this.load();
  }
  load() {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.listSeq = Number(j.listSeq) || 0;
      this.self = j.self && Array.isArray(j.self.addrs) ? j.self : null;
      for (const s of Array.isArray(j.seeds) ? j.seeds.slice(0, this.max) : []) {
        const clean = sanitizeSeeds([s], { allow: new Set(["public", "lan", "local"]), max: 1 })[0];
        if (clean) this.seeds.set(clean.peerId, { ...clean, firstVerified: Number(s.firstVerified) || 0, lastVerified: Number(s.lastVerified) || 0, hint: !!s.hint, source: String(s.source || "").slice(0, 20) });
      }
    } catch {}
  }
  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // atomic: unique temp file created exclusively (never follows a planted symlink), then renamed over the cache
      const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, listSeq: this.listSeq, self: this.self, seeds: [...this.seeds.values()] }, null, 1), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.file);
    } catch {}
  }
  evict() {
    while (this.seeds.size > this.max) {
      // hints go first, then the least recently verified
      const all = [...this.seeds.values()].sort((a, b) => (b.hint - a.hint) || (a.lastVerified - b.lastVerified));
      this.seeds.delete(all[0].peerId);
    }
  }
  /** A seed we talked to directly that advertised itself. */
  verified(peerId, addrs, source = "exchange") {
    const t = this.now();
    const e = this.seeds.get(peerId);
    const firstVerified = e && !e.hint && e.firstVerified ? e.firstVerified : t;
    this.seeds.delete(peerId);
    this.seeds.set(peerId, { peerId, addrs: addrs.slice(0, MAX_ADDRS_PER_SEED), firstVerified, lastVerified: t, hint: false, source });
    this.evict();
  }
  /** A seed someone else told us about: dialed when we need peers, never re-served until we verify it ourselves. */
  hint(peerId, addrs, source = "hint") {
    const e = this.seeds.get(peerId);
    if (e && !e.hint) return;
    const merged = [...new Set([...(e?.addrs || []), ...addrs])].slice(0, MAX_ADDRS_PER_SEED);
    this.seeds.set(peerId, { peerId, addrs: merged, firstVerified: 0, lastVerified: 0, hint: true, source });
    this.evict();
  }
  drop(peerId) { this.seeds.delete(peerId); this.fails?.delete(peerId); }
  /**
   * A cached seed could not be dialed while joining: count it, and prune it after `max` consecutive failures so a dead
   * or malicious cache entry is not retried forever. A later successful connection clears the count.
   */
  noteFailure(peerId, max = 3) {
    this.fails ||= new Map();
    const n = (this.fails.get(peerId) || 0) + 1;
    if (n >= max) { this.seeds.delete(peerId); this.fails.delete(peerId); return true; }
    this.fails.set(peerId, n);
    return false;
  }
  noteSuccess(peerId) { this.fails?.delete(peerId); }
  /** Seeds safe to hand to others: verified within `freshMs`, freshest first, diverse hosts. */
  servable({ allow = new Set(["public"]), freshMs = DAY, exclude = [], max = MAX_SEEDS_PER_REPLY } = {}) {
    const t = this.now(), ex = new Set(exclude.map(String));
    const fresh = [...this.seeds.values()].filter((s) => !s.hint && t - s.lastVerified <= freshMs && !ex.has(s.peerId)).sort((a, b) => b.lastVerified - a.lastVerified);
    const cleaned = fresh.map((s) => ({ peerId: s.peerId, addrs: s.addrs.filter((a) => allow.has(addrClass(a))) })).filter((s) => s.addrs.length);
    return mergeSeeds([cleaned], { max });
  }
  /** Everything worth dialing when we have no peers (verified first, then hints). */
  dialable({ allow = new Set(["public"]) } = {}) {
    const all = [...this.seeds.values()].sort((a, b) => (a.hint - b.hint) || (b.lastVerified - a.lastVerified));
    return all.map((s) => ({ peerId: s.peerId, addrs: s.addrs.filter((a) => allow.has(addrClass(a))) })).filter((s) => s.addrs.length);
  }
}

/**
 * Seed list a starter operator publishes (`cod-node seeds export`): this node itself (if it is a seed candidate) plus
 * seeds it verified for at least `minAgeMs` and saw within `freshMs`. Public addresses only, ever.
 */
export function buildSeedList(book, { network = null, chainId = null, include = [], max = 32, minAgeMs = 60 * 60e3, freshMs = DAY, days = 14, seq = Date.now(), now = Date.now(), allow = new Set(["public"]) } = {}) {
  const pub = allow; // public only, unless the operator of a LAN-only network asks for LAN addresses (--allow-lan)
  const self = book.self && now - Number(book.self.at || 0) <= freshMs ? sanitizeSeeds([{ addrs: book.self.addrs }], { allow: pub, max: 1 }) : [];
  const extra = sanitizeSeeds(include.map((a) => ({ addrs: [a] })), { allow: pub });
  const observed = [...book.seeds.values()].filter((s) => !s.hint && now - s.lastVerified <= freshMs && s.lastVerified - s.firstVerified >= minAgeMs).sort((a, b) => b.lastVerified - b.firstVerified - (a.lastVerified - a.firstVerified));
  const seeds = mergeSeeds([extra, self, sanitizeSeeds(observed, { allow: pub })], { max: Math.min(max, MAX_SEEDS_IN_LIST) });
  const doc = { v: SEED_LIST_VERSION, network: network || undefined, chainId: chainId != null ? Number(chainId) : undefined, seq: Number(seq), issuedAt: now, expiresAt: now + Math.min(days * DAY, 30 * DAY), seeds: seeds.map((s) => ({ addrs: s.addrs })) };
  return doc;
}

// ------------------------------------------------------------------ runtime: peer exchange + external join
export class SeedService {
  /**
   * @param cod CodNode
   * @param o { home, lan, advertise, exchange, minUptimeMs, mirrors, keys, allowHttp, network, chainId, onchain: async () => seeds[], log }
   */
  constructor(cod, o = {}) {
    this.cod = cod;
    this.node = cod.node;
    this.o = { ...seedConfig(), ...o };
    this.log = o.log || (() => {});
    this.debug = process.env.COD_DEBUG_SEEDS ? (m) => this.log(`[seeds] ${m}`) : () => {};
    this.book = new SeedBook({ file: o.home ? path.join(o.home, "seeds.json") : null });
    this.startedAt = Date.now();
    this.confirmedSince = null;
    this.timers = [];
    this.lastAsked = new Map(); // peerId -> t
    this.inflight = 0;
    this.servePeer = new RateLimiter({ burst: 2, perMs: 5 * 60e3 });
    this.serveIp = new RateLimiter({ burst: 6, perMs: 60e3 });
    this.serveAll = new RateLimiter({ burst: 60, perMs: 1000, maxKeys: 1 });
    this.external = null; // { at, seeds }
  }
  /** Address classes accepted from a signed list: public; LAN too only on a LAN-only network (o.listClasses overrides, tests). */
  listClasses() {
    return this.o.listClasses ? new Set(this.o.listClasses) : this.o.lan ? new Set(["public", "lan"]) : new Set(["public"]);
  }
  hasExternal() { return !!(this.o.mirrors?.length || this.o.onchainFn); }
  async start() {
    if (this.o.exchange) {
      await this.cod.handle(SEEDS_PROTO, (req, from, conn) => this.serve(req, from, conn), { maxBytes: 1024 });
      this.node.addEventListener("peer:identify", (e) => {
        try { if (e.detail.protocols?.includes(SEEDS_PROTO)) this.maybeAsk(e.detail.peerId.toString(), e.detail.connection).catch(() => {}); } catch {}
      });
    }
    const an = this.node.services.autonat;
    if (an) an.addEventListener("address:reachable", () => this.tick());
    this.every(30e3, () => this.tick(), 3e3);
    const refreshMs = num(process.env.COD_SEED_REFRESH_MS, 5 * 60e3);
    this.every(refreshMs, () => this.refresh(), Math.min(60e3, refreshMs));
    this.every(60e3, async () => this.book.save(), 60e3);
    return this;
  }
  every(ms, fn, first = ms) {
    const t0 = setTimeout(() => { Promise.resolve(fn()).catch(() => {}); const t = setInterval(() => Promise.resolve(fn()).catch(() => {}), ms); t.unref?.(); this.timers.push(t); }, first);
    t0.unref?.();
    this.timers.push(t0);
  }
  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.book.save(); }
  /** Our addresses that are confirmed dialable from the internet (AutoNAT v2 or owner-announced with COD_ANNOUNCE). */
  confirmedPublic() {
    const rn = this.cod.relayNet;
    const set = new Set(rn ? [...rn.reachable] : []);
    for (const a of this.cod.opts.announce || []) if (addrClass(a) === "public") set.add(a);
    const pid = this.cod.peerId;
    return [...set].map((a) => normalizeSeedAddr(a.replace(new RegExp(`/p2p/${pid}$`), ""), { peerId: pid })).filter(Boolean);
  }
  tick() {
    const pub = this.confirmedPublic();
    if (pub.length && this.confirmedSince == null) this.confirmedSince = Date.now();
    if (!pub.length) this.confirmedSince = null;
    const self = this.selfSeed({ connClass: "public" });
    if (self.length) this.book.self = { addrs: self, at: Date.now() };
    else this.book.self = null;
  }
  /** Addresses this node advertises as a seed to a requester on a connection of class connClass ([] = not a candidate). */
  selfSeed({ connClass = "public" } = {}) {
    if (!this.o.advertise) return [];
    const ownerAnnounced = (this.cod.opts.announce || []).some((a) => addrClass(a) === "public");
    const pub = this.confirmedPublic();
    const longEnough = ownerAnnounced || (this.confirmedSince != null && Date.now() - this.confirmedSince >= this.o.minUptimeMs);
    const out = pub.length && longEnough ? pub : [];
    if (this.o.lan && connClass !== "public" && Date.now() - this.startedAt >= this.o.minUptimeMs) {
      // LAN-only network: our own LAN / loopback listen addresses, only to a requester on the same kind of link
      const allow = allowedClasses({ lan: true, connClass });
      const pid = this.cod.peerId;
      for (const a of this.cod.addrs()) {
        const n = normalizeSeedAddr(a.replace(new RegExp(`/p2p/${pid}$`), ""), { peerId: pid, allow });
        if (n && !out.includes(n)) out.push(n);
      }
    }
    return out.slice(0, MAX_ADDRS_PER_SEED);
  }
  serve(req, from, conn) {
    const connClass = connClassOf(conn);
    const ip = !conn?.limits ? /^\/ip[46]\/([^/]+)/.exec(String(conn?.remoteAddr || ""))?.[1] : null;
    if (!this.serveAll.take("all") || !this.servePeer.take(from) || (ip && connClass === "public" && !this.serveIp.take(ip))) throw Object.assign(new Error("seed requests rate-limited"), { code: "busy" });
    const allow = allowedClasses({ lan: !!this.o.lan, connClass });
    const max = Math.max(1, Math.min(MAX_SEEDS_PER_REPLY, Number(req?.max) || MAX_SEEDS_PER_REPLY));
    const self = this.selfSeed({ connClass });
    const seeds = this.book.servable({ allow, exclude: [from, this.cod.peerId], max }).map((s) => ({ addrs: s.addrs }));
    return { v: 1, ...(self.length ? { self } : {}), seeds };
  }
  /** Ask a newly identified peer for seeds (at most once per peer per 30 min, two requests at a time). */
  async maybeAsk(peerId, conn) {
    const t = Date.now();
    if ((this.lastAsked.get(peerId) || 0) > t - num(process.env.COD_SEED_ASK_INTERVAL_MS, 30 * 60e3) || this.inflight >= 2) return null;
    this.lastAsked.set(peerId, t);
    if (this.lastAsked.size > 2000) this.lastAsked.delete(this.lastAsked.keys().next().value);
    this.inflight++;
    try {
      return await this.ask(peerId, conn);
    } finally {
      this.inflight--;
    }
  }
  async ask(peerId, conn = null) {
    const c = conn && conn.status === "open" ? conn : this.node.getConnections(peerIdFromString(peerId)).find((x) => x.status === "open" && !x.limits) || this.node.getConnections(peerIdFromString(peerId))[0];
    const connClass = connClassOf(c);
    const allow = allowedClasses({ lan: !!this.o.lan, connClass });
    const res = await this.cod.request(peerId, SEEDS_PROTO, { v: 1, max: MAX_SEEDS_PER_REPLY }, { timeoutMs: 10000 });
    let verified = false;
    const self = sanitizeSeeds([{ addrs: Array.isArray(res?.self) ? res.self.slice(0, MAX_ADDRS_PER_SEED) : [] }], { allow, max: 1 })[0];
    if (self && self.peerId === peerId) verified = await this.verifySelf(peerId, self.addrs, c);
    this.debug(`asked ${peerId.slice(-6)} (${connClass}): self=${JSON.stringify(res?.self || [])} verified=${verified} seeds=${(res?.seeds || []).length}`);
    const third = sanitizeSeeds(Array.isArray(res?.seeds) ? res.seeds.slice(0, MAX_SEEDS_PER_REPLY) : [], { allow, max: MAX_SEEDS_PER_REPLY, exclude: [this.cod.peerId, peerId] });
    for (const s of third) this.book.hint(s.peerId, s.addrs, "exchange");
    await this.remember([...(verified ? [self] : []), ...third]);
    return { verified, self: self?.addrs || [], learned: third.length };
  }
  /** A peer's self-advertised address counts once we reached it there directly (existing outbound connection or a new dial). */
  async verifySelf(peerId, addrs, conn) {
    const strip = (a) => String(a).replace(/\/p2p\/[^/]+$/, "");
    const ok = (c) => c && !c.limits && c.direction === "outbound" && addrs.some((a) => strip(a) === strip(c.remoteAddr));
    let good = this.node.getConnections(peerIdFromString(peerId)).some(ok);
    if (!good) {
      for (const a of addrs) {
        try {
          const c = await this.node.dial(multiaddr(a), { force: true, signal: AbortSignal.timeout(8000) });
          if (ok(c)) { good = true; break; }
        } catch {}
      }
    }
    if (good) {
      this.book.verified(peerId, addrs, "exchange");
    } else if (!this.book.seeds.get(peerId)?.hint) {
      // advertised but not reachable from here: do not vouch for it
    }
    return good;
  }
  async remember(seeds) {
    for (const s of seeds) {
      try {
        const id = peerIdFromString(s.peerId);
        await this.node.peerStore.merge(id, { multiaddrs: s.addrs.map((a) => multiaddr(a.replace(new RegExp(`/p2p/${s.peerId}$`), ""))), tags: { "cod-seed": { value: 50 } } });
      } catch {}
    }
  }
  /**
   * Periodic: (1) ask connected peers that speak /cod/seeds and are not (freshly) verified yet: a peer that became a seed
   * candidate after we first met it (AutoNAT needs a while) is picked up here; (2) re-verify a few known seeds we are not
   * connected to, so the served list stays fresh.
   */
  async refresh() {
    let asked = 0;
    for (const id of this.node.getPeers()) {
      if (asked >= 3) break;
      const pid = id.toString(), e = this.book.seeds.get(pid);
      if (e && !e.hint && Date.now() - e.lastVerified < 60 * 60e3) continue;
      const protos = (await this.node.peerStore.get(id).catch(() => null))?.protocols || [];
      if (!protos.includes(SEEDS_PROTO)) continue;
      asked++;
      await this.maybeAsk(pid).catch((e) => this.debug(`ask ${pid.slice(-6)} failed: ${e.message}`));
    }
    const ids = [...this.book.seeds.values()].filter((s) => !this.node.getConnections(peerIdFromString(s.peerId)).length).sort((a, b) => a.lastVerified - b.lastVerified).slice(0, 3);
    for (const s of ids) {
      try {
        const id = peerIdFromString(s.peerId);
        if (!this.node.getConnections(id).length) await this.node.dial(id, { signal: AbortSignal.timeout(8000) });
        this.lastAsked.delete(s.peerId);
        await this.maybeAsk(s.peerId);
      } catch {}
    }
    this.book.save();
  }
  /** On-chain + signed mirror seeds (parallel, merged; cached 10 minutes). */
  async externalSeeds({ force = false } = {}) {
    if (!force && this.external && Date.now() - this.external.at < 10 * 60e3) return this.external.seeds;
    const tasks = [];
    if (this.o.onchainFn) tasks.push(Promise.race([this.o.onchainFn().catch(() => []), new Promise((r) => setTimeout(() => r([]), 15000).unref?.())]).then((s) => ({ kind: "onchain", seeds: s || [] })));
    else tasks.push(Promise.resolve({ kind: "onchain", seeds: [] }));
    if (this.o.mirrors?.length && this.o.keys?.length) {
      tasks.push(fetchSignedSeeds(this.o.mirrors, { keys: this.o.keys, chainId: this.o.chainId ?? null, network: this.o.network || null, minSeq: this.book.listSeq, allowHttp: this.o.allowHttp, allow: this.listClasses() }).then((r) => {
        if (r.seq != null && r.seq > this.book.listSeq) { this.book.listSeq = r.seq; this.book.save(); }
        if (r.errors?.length && !r.seeds.length) this.log(`[seeds] no valid signed seed list: ${r.errors.join("; ")}`);
        return { kind: "signed", seeds: r.seeds };
      }).catch(() => ({ kind: "signed", seeds: [] })));
    }
    const got = await Promise.all(tasks);
    const allow = this.listClasses();
    const lists = got.map((g) => sanitizeSeeds(g.seeds, { allow: g.kind === "onchain" && !this.o.lan ? new Set(["public"]) : allow, exclude: [this.cod.peerId] }).map((s) => ({ ...s, source: g.kind })));
    const seeds = mergeSeeds(lists, { max: MAX_SEEDS_IN_LIST });
    this.external = { at: Date.now(), seeds };
    for (const s of seeds) this.book.hint(s.peerId, s.addrs, s.source);
    await this.remember(seeds);
    return seeds;
  }
  /** Dial concurrency for discovered seeds (COD_SEED_DIAL_CONCURRENCY, default 4, max 8). */
  dialConcurrency() { return Math.max(1, Math.min(8, num(process.env.COD_SEED_DIAL_CONCURRENCY, 4))); }
  /**
   * Dial one discovered seed address after validation: address class (public only outside LAN networks), DNS answers
   * public, and the peer that answers must be the peer id in the address (libp2p checks /p2p/<id> in the handshake;
   * checked again on the resulting connection).
   */
  async dialDiscovered(addr, { timeoutMs = 8000 } = {}) {
    const lan = !!this.o.lan;
    const n = normalizeSeedAddr(addr, { allow: lan ? new Set(["public", "lan", "local"]) : new Set(["public"]) });
    if (!n) throw new Error("discovered address rejected");
    if (!(await resolvesPublic(n, { lan, lookup: this.o.lookup }))) throw new Error("discovered name does not resolve to public addresses");
    const id = n.split("/p2p/").pop();
    const c = await this.node.dial(multiaddr(n), { signal: AbortSignal.timeout(timeoutMs) });
    if (c?.remotePeer && c.remotePeer.toString() !== id) { try { await c.close(); } catch {} throw new Error("peer id mismatch"); }
    return c;
  }
  /** Dial discovered seeds with bounded concurrency until `want` peers are connected. Returns connected seed count. */
  async dialSeeds(seeds, { want = 3, prune = false } = {}) {
    const queue = [...seeds];
    let ok = 0;
    const worker = async () => {
      while (queue.length && this.node.getPeers().length < want) {
        const s = queue.shift();
        let good = false;
        for (const a of s.addrs) {
          try { await this.dialDiscovered(a); good = true; break; } catch {}
        }
        if (good) { ok++; this.book.noteSuccess(s.peerId); }
        else if (prune) this.book.noteFailure(s.peerId);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.dialConcurrency(), Math.max(1, queue.length)) }, worker));
    if (prune) this.book.save();
    return ok;
  }
  /** No peers: try the external sources (on-chain ProviderRegistry seeds, signed mirror list). Returns the number of peers. */
  async joinViaExternal({ want = 3 } = {}) {
    const seeds = await this.externalSeeds();
    await this.dialSeeds(seeds, { want });
    return this.node.getPeers().length;
  }
  /** Local verified / hinted seed cache worth dialing (validated classes only). */
  cachedSeeds() {
    return this.book.dialable({ allow: new Set(this.o.lan ? ["public", "lan", "local"] : ["public"]) }).slice(0, 20);
  }
}
