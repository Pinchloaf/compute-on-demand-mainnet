// Relay & network health snapshot (testnet auto-relay upgrade).
// Builds a read-only view of this node's relay state and every known relay / bootstrap peer, tagged by where it was
// learned (on-chain ProviderRegistry, peer exchange / local cache, gossip relay adverts, or the shipped fallback seed).
// The node writes it atomically to COD_NODE_HOME/relay-health.json; the local hub dashboard reads that file
// (hub/lib/relay-health.cjs) so the dashboard never needs keys or a connection to the node.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { peerIdFromString } from "@libp2p/peer-id";
import { RELAY_V2_HOP_CODEC } from "@libp2p/circuit-relay-v2";
import { addrClass } from "./seeds.js";

export const RELAY_HEALTH_FILE = "relay-health.json";
export const RELAY_HEALTH_VERSION = 1;
const MAX_RELAYS = 64;

const pidOf = (a) => { const m = /\/p2p\/([^/]+)/.exec(String(a)); return m ? m[1] : null; };
const short = (id) => (id ? String(id).slice(-8) : null);

/** Source label shown on the dashboard. */
export function sourceLabel(src) {
  if (src === "onchain") return "on-chain ProviderRegistry";
  if (src === "fallback") return "fallback seed";
  if (src === "gossip") return "peer-exchanged/cached";
  return "peer-exchanged/cached";
}

/**
 * @param cod CodNode
 * @param o.probe probe reachability/latency of relays we are not connected to (bounded), default true
 */
export async function relayHealthSnapshot(cod, { probe = true, maxProbe = 8, probeTimeoutMs = 4000, now = Date.now() } = {}) {
  const node = cod.node;
  const rn = cod.relayNet;
  const cfg = rn?.cfg || cod.opts.relayNetCfg || {};
  const self = cod.peerId;
  const connected = new Set(node.getPeers().map(String));
  const relaySvc = node.services.relay;
  const explicit = !!cod.opts.relay;
  const autoEnabled = !!rn?.gated?.enabled;
  const reservationsHeld = relaySvc?.reservations?.size ?? 0;
  const reservedOn = [...new Set(cod.addrs().filter((a) => a.includes("/p2p-circuit")).map((a) => a.split("/p2p-circuit")[0].split("/p2p/").pop()))];
  const reachable = rn ? [...rn.reachable] : [];
  const announced = (cod.opts.announce || []).filter((a) => addrClass(a) === "public" || cod.opts.lan);
  const autonat = !cfg.autonat ? "off" : reachable.length ? "public" : announced.length ? "owner-announced" : "not-confirmed";
  const autoRelay = explicit ? "explicit-relay" : !rn ? "off" : !cfg.autoRelayServer ? "opted-out" : autoEnabled ? "active" : "standby";

  const relays = new Map();
  const add = (peerId, addrs, source) => {
    if (!peerId || peerId === self) return;
    try { peerIdFromString(peerId); } catch { return; }
    const e = relays.get(peerId) || { peerId, addrs: [], sources: [] };
    for (const a of addrs || []) {
      const s = String(a);
      // internet networks list public addresses only (never loopback / LAN / CGNAT addresses of peers)
      if (!cod.opts.lan && !["public"].includes(addrClass(s.replace(/\/p2p-circuit.*$/, ""))) && !s.includes("/p2p-circuit")) continue;
      if (s.length < 300 && !e.addrs.includes(s) && e.addrs.length < 4) e.addrs.push(s);
    }
    if (!e.sources.includes(source)) e.sources.push(source);
    relays.set(peerId, e);
  };
  for (const a of [...(cod.opts.bootstrap || []), ...(cod.opts.relays || [])]) add(pidOf(a), [a], "fallback");
  const book = cod.seeds?.book;
  if (book) for (const s of book.seeds.values()) add(s.peerId, s.addrs, s.source === "onchain" ? "onchain" : "cached");
  if (rn) for (const [pid, v] of rn.relaysSeen) add(pid, v.addrs, "gossip");
  try {
    for (const p of await node.peerStore.all()) {
      const pid = p.id.toString();
      if (pid === self || !p.protocols?.includes(RELAY_V2_HOP_CODEC)) continue;
      add(pid, p.addresses.map((x) => x.multiaddr.toString()), "cached");
    }
  } catch {}

  const list = [...relays.values()].slice(0, MAX_RELAYS);
  let probed = 0;
  for (const e of list) {
    e.connected = connected.has(e.peerId);
    e.reservedHere = reservedOn.includes(e.peerId);
    e.latencyMs = null;
    e.lastSeen = null;
    const b = book?.seeds.get(e.peerId);
    if (b?.lastVerified) e.lastSeen = b.lastVerified;
    const g = rn?.relaysSeen.get(e.peerId);
    if (g?.t && (!e.lastSeen || g.t > e.lastSeen)) e.lastSeen = g.t;
    if (!e.connected && probe && probed < maxProbe && e.addrs.length) {
      probed++;
      const t0 = Date.now();
      try {
        const id = peerIdFromString(e.peerId);
        if (!node.getConnections(id).length) {
          // dial by peer id only when the peer store knows addresses; otherwise by the listed address (with its peer id)
          const known = await node.peerStore.get(id).then((p) => p.addresses.length > 0).catch(() => false);
          if (known) await node.dial(id, { signal: AbortSignal.timeout(probeTimeoutMs) });
          else {
            const { multiaddr } = await import("@multiformats/multiaddr");
            const a = e.addrs[0];
            await node.dial(multiaddr(a.includes("/p2p/") ? a : `${a}/p2p/${e.peerId}`), { signal: AbortSignal.timeout(probeTimeoutMs) });
          }
        }
        e.connected = node.getConnections(id).length > 0;
        if (e.connected) e.latencyMs = Date.now() - t0;
      } catch {}
    }
    if (e.connected && e.latencyMs == null) {
      try { e.latencyMs = Math.round(await node.services.ping.ping(peerIdFromString(e.peerId), { signal: AbortSignal.timeout(probeTimeoutMs) })); } catch {}
    }
    if (e.connected) e.lastSeen = now;
    e.health = e.connected ? "reachable" : e.lastSeen && now - e.lastSeen < 3600e3 ? "recently-seen" : "unreachable";
    e.verified = !!(b && !b.hint);
    e.sourceLabels = e.sources.map(sourceLabel);
    e.short = short(e.peerId);
  }
  const healthy = list.filter((e) => e.health === "reachable");
  const healthyFallbackOnly = healthy.length > 0 && healthy.every((e) => e.sources.length === 1 && e.sources[0] === "fallback");
  const discoveredHealthy = healthy.filter((e) => e.sources.some((s) => s !== "fallback")).length;
  let level, message;
  if (healthy.length === 0) { level = "offline"; message = "No reachable relay or bootstrap peer right now."; }
  else if (healthy.length === 1) { level = "single-relay"; message = "Single-relay warning: only one reachable relay/bootstrap peer. If it goes down, new nodes may not be able to join."; }
  else if (discoveredHealthy === 0) { level = "fallback-only"; message = `${healthy.length} reachable peers, but all are shipped fallback seeds; no on-chain or peer-exchanged relays discovered yet.`; }
  else { level = "self-sustaining"; message = `Healthy: ${healthy.length} reachable relays/bootstrap peers, ${discoveredHealthy} discovered on-chain or by peer exchange.`; }
  return {
    v: RELAY_HEALTH_VERSION,
    generatedAt: new Date(now).toISOString(),
    self: {
      peerId: self,
      autonat,
      reachableAddrs: reachable.slice(0, 8),
      autoRelay,
      relayActive: explicit || autoEnabled,
      explicitRelay: explicit,
      reservations: { active: explicit || autoEnabled ? reservationsHeld : reservedOn.length, role: explicit || autoEnabled ? "server" : "client", cap: explicit ? 128 : autoEnabled ? cfg.maxReservations ?? null : cfg.reservations ?? null, reservedOn: reservedOn.map(short) },
      caps: { maxReservations: cfg.maxReservations ?? null, maxRelayedConns: cfg.maxRelayedConns ?? null, dataLimitMb: cfg.dataLimitMb ?? null, durationMin: cfg.durationMin ?? null, peerHopBurst: cfg.peerHopBurst ?? null, peerHopsPerMin: cfg.peerHopsPerMin ?? null },
      connectedPeers: connected.size,
    },
    relays: list,
    resilience: { level, message, reachable: healthy.length, discoveredReachable: discoveredHealthy, known: list.length, fallbackOnly: healthyFallbackOnly },
  };
}

/** Atomic write (unique exclusive temp file, then rename), owner-only permissions. */
export function writeRelayHealth(home, snap) {
  if (!home) return null;
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, RELAY_HEALTH_FILE);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snap, null, 1) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
  return file;
}

/** Periodically refresh the snapshot file (default every 30 s). Returns a stop function. */
export function startRelayHealthWriter(cod, home, { everyMs = Number(process.env.COD_RELAY_HEALTH_MS) || 30000, log = () => {} } = {}) {
  if (!home || process.env.COD_RELAY_HEALTH === "0") return () => {};
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { writeRelayHealth(home, await relayHealthSnapshot(cod)); } catch (e) { log(`[relay-health] ${e.message}`); } finally { busy = false; }
  };
  const t0 = setTimeout(run, 3000); t0.unref?.();
  const t = setInterval(run, Math.max(5000, everyMs)); t.unref?.();
  return () => { clearTimeout(t0); clearInterval(t); };
}
