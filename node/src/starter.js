// Starter node: a community bootstrap + circuit-relay node that also watches the network and
// serves a read-only dashboard on http://127.0.0.1:8787 (localhost only by default).
// It never holds a wallet, never signs, and exposes no admin actions over HTTP.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { peerIdFromString } from "@libp2p/peer-id";
import { TOPICS, RELAY_HOP } from "./p2p.js";
import { contracts, usd, chainNow, capsFromMask, RESOLUTION, logs } from "./chain.js";
import { verifyOfferSig } from "./sig.js";
import { cleanOffer } from "./offer-shape.js";
import { MarketBook, HOUR, BOOK_CAP, chainFillVerifier } from "./market.js";
import { PROTO } from "./p2p.js";
import { loadPricing } from "./shared.js";
import { QualityBook } from "./quality.js";
import { createRequire } from "node:module";
import { relayHealthSnapshot } from "./relay-health.js";
const MINING = createRequire(import.meta.url)("../../worker/lib/mining-mode.cjs");

const RH = createRequire(import.meta.url)("../../hub/lib/relay-health.cjs");
const STATIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "dashboard");
const RELAY_STOP = "/libp2p/circuit/relay/0.2.0/stop";
const CAP_LABELS = ["/cod/gpu/4gb", "/cod/gpu/8gb", "/cod/gpu/12gb", "/cod/gpu/16gb", "/cod/gpu/24gb", "/cod/gpu/48gb", "/cod/gpu/80gb", "/cod/image", "/cod/llm", "/cod/audio", "/cod/cpu", "/cod/host"];

export class StarterNode {
  /** @param o.p2p CodNode (created with relay: true, metrics: true); o.chain/o.cfg optional */
  constructor({ p2p, chain = null, cfg = null, pricing, log = () => {}, chainError = null }) {
    Object.assign(this, { p2p, chain, cfg, log, chainError });
    this.pricing = pricing || loadPricing();
    this.book = new MarketBook({ pricing: this.pricing, chainId: cfg ? cfg.chainId : null, verifyFill: chain && cfg ? chainFillVerifier(() => contracts(cfg, chain), this.pricing) : null });
    this.offers = new Map(); // peerId -> verified offer
    this.avail = new Map();
    this.availSeenAt = new Map(); // peerId -> local arrival time of the stored availability reading
    this.offerUpdates = 0;
    // VC9Cool (BUG-010): peers that were connected and then disconnected; their last load reading is "last_seen", not live.
    // (Offers relayed through gossip from peers we never connected to directly are judged by age only.)
    this.lostPeers = new Set();
    try {
      p2p.node.addEventListener("peer:connect", (e) => this.lostPeers.delete(e.detail.toString()));
      p2p.node.addEventListener("peer:disconnect", (e) => this.lostPeers.add(e.detail.toString()));
    } catch {}
    this.maxPeers = 5000; // R9-1 cap for offers / avail
    this.peerInfo = new Map(); // peerId -> { at, wallet, registered, trusted, stakeUsd, score, caps }
    this.events = []; // { kind, t (chain time), usd, tip, outcome }
    this.startedAt = Date.now();
    this.cpu = { at: Date.now(), usage: process.cpuUsage(), pct: 0 };
    this.bw = { at: Date.now(), total: { in: 0, out: 0 }, relay: { in: 0, out: 0 }, rate: { inBps: 0, outBps: 0, relayBps: 0 } };
    this.chainStatus = { configured: !!cfg, ok: false, pending: !!cfg && !chainError, error: chainError };
    this.timers = [];
  }
  async start() {
    const onOffer = (o, from) => {
      if (!o || o.peerId !== from || !verifyOfferSig(o) || !(Math.abs(Date.now() - o.ts) <= 5 * 60e3)) return;
      o = cleanOffer(o); // audit t346 #11: a malformed offer must not break /api/state
      if (!o) return;
      if (this.cfg && o.chainId !== this.cfg.chainId) return;
      // R9-1: peer ids are free, so cap both maps (oldest-updated dropped first)
      const put = (m) => { m.delete(o.peerId); m.set(o.peerId, o); while (m.size > this.maxPeers) m.delete(m.keys().next().value); };
      // oppo2357 (BUG-009): ignore a strictly older snapshot replayed for the same peer
      if (o.kind === "offer") { const prev = this.offers.get(o.peerId); if (prev && Number(o.ts) < Number(prev.ts)) return; put(this.offers); this.offerUpdates++; }
      if (o.kind === "avail") { const prev = this.avail.get(o.peerId); if (prev && Number(o.ts) < Number(prev.ts)) return; put(this.avail); this.availSeenAt.set(o.peerId, Date.now()); }
    };
    for (const t of [TOPICS.offers, TOPICS.avail, TOPICS.prices]) this.p2p.subscribe(t, onOffer);
    this.p2p.subscribe(TOPICS.market, (m, from) => {
      if (this.book.chainId == null && m && m.chainId) this.book.chainId = m.chainId; // no chain.json: follow the network
      this.book.ingest(m, from);
    });
    // Newcomers fetch recent signed fills/asks from us (market_stats without waiting for history).
    await this.p2p.handle(PROTO.book, async () => this.book.snapshot(), { maxBytes: 64 * 1024 });
    this.p2p.provide([BOOK_CAP]).catch(() => {});
    this.c = this.cfg && this.chain ? contracts(this.cfg, this.chain) : null;
    this.quality = new QualityBook({ contract: this.c?.ratings || null }); // buyer ratings (separate from reputation)
    this.ratings = []; // { t, stars, weight, counted }
    const tick = (fn, ms) => {
      const t = setInterval(() => fn().catch((e) => this.log("starter: " + e.message)), ms);
      t.unref?.();
      this.timers.push(t);
    };
    tick(async () => this.sample(), 5000);
    if (this.c) {
      const first = this.pollChain().catch((e) => this.#chainPollFailed(e));
      await Promise.race([first, new Promise((r) => setTimeout(r, 5000))]); // history scan continues in the background
      tick(() => this.pollChain().catch((e) => this.#chainPollFailed(e)), 5000);
    }
    return this;
  }
  async stop() {
    for (const t of this.timers) clearInterval(t);
    if (this.server) await new Promise((r) => this.server.close(r));
  }
  // ------------------------------------------------------------ sampling
  async sample() {
    const now = Date.now();
    const u = process.cpuUsage(this.cpu.usage);
    this.cpu = { at: now, usage: process.cpuUsage(), pct: Math.round(((u.user + u.system) / 1000 / Math.max(1, now - this.cpu.at)) * 1000) / 10 };
    const m = this.p2p.node.byteMetrics;
    if (m) {
      const relay = this.relayBytes();
      const dt = Math.max(1, (now - this.bw.at) / 1000);
      this.bw = { at: now, total: { ...m.total }, relay, rate: { inBps: Math.round((m.total.in - this.bw.total.in) / dt), outBps: Math.round((m.total.out - this.bw.total.out) / dt), relayBps: Math.round((relay.in + relay.out - this.bw.relay.in - this.bw.relay.out) / dt) } };
    }
    for (const [p, o] of this.offers) if (now - o.ts > 10 * 60e3) this.offers.delete(p);
  }
  /** VC9Cool (BUG-010): checking / live / stale availability, see Buyer.loadState. */
  loadState(peerId, now = Date.now()) {
    const a = this.avail.get(peerId);
    if (!a) return this.offers.has(peerId) ? { loadStatus: "checking", busyJobs: null, loadUpdatedAt: null, loadAgeMs: null } : { loadStatus: "unknown", busyJobs: null, loadUpdatedAt: null, loadAgeMs: null };
    const at = this.availSeenAt.get(peerId) ?? Number(a.ts);
    const age = Math.max(0, now - at);
    const connected = !this.lostPeers.has(peerId);
    const fresh = age <= 35000 && connected;
    return { loadStatus: fresh ? "live" : "stale", ...(fresh ? {} : { loadNote: connected ? "last_seen" : "last_seen (provider disconnected)" }), busyJobs: fresh ? (a.busyJobs ?? null) : null, lastSeenBusyJobs: a.busyJobs ?? null, loadUpdatedAt: new Date(at).toISOString(), loadAgeMs: age };
  }
  relayBytes() {
    const m = this.p2p.node.byteMetrics;
    const out = { in: 0, out: 0 };
    if (!m) return out;
    for (const proto of [RELAY_HOP, RELAY_STOP]) {
      const t = m.byProtocol.get(proto);
      if (t) (out.in += t.in), (out.out += t.out);
    }
    return out;
  }
  async lookupPeer(peerId) {
    const cached = this.peerInfo.get(peerId);
    if (cached && Date.now() - cached.at < 30e3) return cached;
    const info = { at: Date.now(), wallet: this.offers.get(peerId)?.wallet || null, registered: null };
    if (this.c) {
      try {
        const w = await this.c.registry.walletForPeer(peerIdFromString(peerId).toMultihash().bytes);
        if (w !== ethers.ZeroAddress) {
          const [p, score, active] = await Promise.all([this.c.registry.getProvider(w), this.c.reputation.score(w), this.c.registry.isActive(w)]);
          const q = await this.quality.get(w).catch(() => null);
          Object.assign(info, { wallet: w, registered: active, stakeUsd: usd(p.stake), trusted: p.stake > 0n, score: Number(score) / 100, caps: capsFromMask(p.capsMask), quality: q });
        } else info.registered = false;
      } catch {}
    }
    this.peerInfo.delete(peerId);
    this.peerInfo.set(peerId, info);
    while (this.peerInfo.size > this.maxPeers) this.peerInfo.delete(this.peerInfo.keys().next().value); // R9-1: connection churn of free peer ids
    return info;
  }
  // ------------------------------------------------------------ chain
  // One scan at a time: the first one walks the whole history (on a public RPC with an eth_getLogs range limit that is
  // many requests), so start() waits for it only briefly and the 5 s ticks must not start a second, overlapping scan.
  pollChain() {
    if (!this._polling) this._polling = this._pollChain().finally(() => { this._polling = null; });
    return this._polling;
  }
  #chainPollFailed(e) {
    const error = e.shortMessage || e.message;
    this.log("starter: " + error);
    if (this.chainStatus?.ok || this.chainStatus?.block != null) {
      this.chainStatus = { ...this.chainStatus, pending: false, stale: true, error };
      return;
    }
    this.chainStatus = { configured: true, ok: false, pending: false, error };
  }
  async _pollChain() {
    const t0 = Date.now();
    const head = await this.chain.getBlockNumber();
    const latency = Date.now() - t0;
    const e = this.c.escrow;
    // Issue #8 (AlexBotlord): "allTime" started at head - 50000 (~28 h on Base), so older jobs were never counted.
    // Start at the deployment block; the scan runs in the background and jobs.history says whether it has finished.
    if (this.fromBlock == null) {
      this.fromBlock = this.cfg?.deployBlock != null ? Number(this.cfg.deployBlock) : Math.max(0, head - 50000);
      this.scanFromBlock = this.fromBlock;
    }
    const blockTs = new Map();
    const ts = async (bn) => {
      if (!blockTs.has(bn)) blockTs.set(bn, Number(BigInt((await this.chain.send("eth_getBlockByNumber", [ethers.toQuantity(bn), false])).timestamp)));
      return blockTs.get(bn);
    };
    for (let from = this.fromBlock; from <= head; from += 5000) {
      const to = Math.min(head, from + 4999);
      const [paid, refunded, resolved, claimed, challenged, expired] = await Promise.all(["JobPaid", "JobRefunded", "JobResolved", "SessionClaimed", "JobChallenged", "SessionExpired"].map((n) => logs(e, e.filters[n](), from, to)));
      // block timestamps in parallel batches (history scan on a busy chain used to fetch them one at a time: ~1 min start-up)
      const ratedEvs = this.c.ratings ? await logs(this.c.ratings, this.c.ratings.filters.Rated(), from, to) : [];
      const need = [...new Set([paid, claimed, refunded, expired, challenged, resolved, ratedEvs].flatMap((l) => l.map((ev) => ev.blockNumber)))].filter((bn) => !blockTs.has(bn));
      for (let k = 0; k < need.length; k += 8) await Promise.all(need.slice(k, k + 8).map((bn) => ts(bn)));
      for (const ev of paid) this.events.push({ kind: "completed", t: await ts(ev.blockNumber), usd: usd(ev.args.toProvider + ev.args.tip), tip: usd(ev.args.tip) });
      for (const ev of claimed) this.events.push({ kind: "completed", t: await ts(ev.blockNumber), usd: usd(ev.args.toProvider + ev.args.tip), tip: usd(ev.args.tip), hosting: true });
      for (const ev of refunded) this.events.push({ kind: "failed", t: await ts(ev.blockNumber), usd: 0, tip: 0 });
      for (const ev of expired) this.events.push({ kind: "failed", t: await ts(ev.blockNumber), usd: 0, tip: 0, hosting: true });
      for (const ev of challenged) this.events.push({ kind: "challenged", t: await ts(ev.blockNumber), usd: 0, tip: 0 });
      if (this.c.ratings) for (const ev of ratedEvs) this.ratings.push({ t: await ts(ev.blockNumber), stars: Number(ev.args.stars), weightUsd: usd(ev.args.weight), counted: ev.args.weight > 0n });
      for (const ev of resolved) {
        const o = RESOLUTION[Number(ev.args.outcome)];
        this.events.push({ kind: o === "provider_wrong" ? "failed" : "completed", outcome: o, t: await ts(ev.blockNumber), usd: usd(ev.args.toProvider + ev.args.tip), tip: usd(ev.args.tip) });
      }
      this.fromBlock = to + 1; // commit each finished chunk so a later retry cannot double-count
    }
    this.fromBlock = head + 1;
    this.historyComplete = true;
    this.scannedThrough = head;
    const tipTo = await e.tipRecipient();
    const [tipsPaid, tipBal, tipBps, tipRecipient, providers, now, arbiter] = await Promise.all([e.tipsPaid(), this.c.usdc.balanceOf(tipTo), e.tipBps(), tipTo, this.c.registry.providerCount(), chainNow(this.chain), e.arbiter()]);
    this.chainStatus = { configured: true, ok: true, pending: false, stale: false, chainId: this.cfg.chainId, network: this.cfg.chainId === 31337 ? "anvil (local)" : this.cfg.chainId === 84532 ? "Base Sepolia (testnet)" : String(this.cfg.chainId), rpc: String(this.cfg.rpcUrl || "(in-process)").replace(/\/\/[^@/]*@/, "//***@"), block: head, latencyMs: latency, chainTime: now, escrow: this.cfg.escrow, registeredProviders: Number(providers), tipsPaidUsd: usd(tipsPaid), tipWalletBalanceUsd: usd(tipBal), tipBps: Number(tipBps), tipRecipient, arbiter: arbiter === ethers.ZeroAddress ? "none (automatic verifiers)" : arbiter, checkedAt: Date.now() };
  }
  // ------------------------------------------------------------ state
  async state() {
    const node = this.p2p.node;
    const now = Date.now();
    const peers = [];
    for (const pid of node.getPeers()) {
      const id = pid.toString();
      const conns = node.getConnections(pid);
      const offer = this.offers.get(id);
      const info = await this.lookupPeer(id);
      peers.push({ peerId: id, name: offer?.name || null, wallet: info.wallet, registered: info.registered, trusted: info.trusted ?? null, stakeUsd: info.stakeUsd ?? null, reputation: info.score ?? null, quality: info.quality ? { stars: info.quality.stars, ratings: info.quality.ratings, raters: info.quality.raters, ignored: info.quality.ignored } : null, capabilities: offer ? offer.capabilities.filter((c) => !c.startsWith("/cod/tool/") && !/^\/cod\/(llm|image|audio)\//.test(c)) : info.caps || [], models: offer?.models ? ["llm", "image", "audio"].flatMap((k) => (offer.models[k] || []).map((m) => m.id)) : [], tools: offer?.tools || [], hosting: !!offer?.hosting, relayed: conns.some((c) => c.remoteAddr.toString().includes("/p2p-circuit")), direction: conns[0]?.direction, addr: conns[0]?.remoteAddr.toString(), busy: this.loadState(id, now).loadStatus === "live" ? (this.avail.get(id)?.busyJobs ?? null) : null, load: this.loadState(id, now) });
    }
    // "online" = recent signed offer AND currently connected to this node (bootstrap nodes see nearly everyone)
    const connected = new Set(peers.map((p) => p.peerId));
    const fresh = [...this.offers.values()].filter((o) => now - o.ts < 2 * 60e3 && connected.has(o.peerId));
    const byCap = Object.fromEntries(CAP_LABELS.map((c) => [c, fresh.filter((o) => o.capabilities.includes(c)).length]));
    // exact models online (from signed offers): LLM ids with params/quant/context, image checkpoints, transcription models
    const TOOL_OF = { llm: "llm_chat", image: "generate_image", audio: "transcribe_audio" };
    const mstats = {};
    for (const t of Object.values(TOOL_OF)) mstats[t] = this.book.stats(t)[t].byModel || {};
    const models = new Map();
    const groupPeers = new Map();
    for (const o of fresh) for (const kind of ["llm", "image", "audio"]) for (const m of (o.models && o.models[kind]) || []) {
      // BUG-019: keep LLM variants distinct (same id, different quant/context/params) so the dashboard
      // never combines one variant's metadata with another variant's speed, and refresh order cannot flip the row.
      // Image rows also stay distinct per sorted LoRA set, and each peer is counted once per group.
      const loras = kind === "image" ? [...(m.loras || [])].map(String).sort() : m.loras;
      const variant = kind === "llm" ? [m.quant ?? "", m.contextLength ?? "", m.paramsB ?? ""].join("|") : kind === "image" ? (loras || []).join("|") : "";
      const k = kind + ":" + m.id + (variant ? ":" + variant : "");
      const cur = models.get(k) || { kind, ...m, ...(kind === "image" ? { loras } : {}), providers: 0 };
      const peers = groupPeers.get(k) || new Set();
      if (!peers.has(o.peerId)) {
        peers.add(o.peerId);
        cur.providers += 1;
      }
      groupPeers.set(k, peers);
      if (m.tokensPerSec && !(cur.tokensPerSec >= m.tokensPerSec)) cur.tokensPerSec = m.tokensPerSec;
      const ms = mstats[TOOL_OF[kind]][m.id] || {};
      // Asks are per live peer in this variant; fill history has no variant key, so median/fills stay ID-wide.
      let bestAskRatio = null;
      const tool = TOOL_OF[kind];
      for (const pid of peers) {
        const ask = this.book.asks.get(pid);
        if (!ask || ask.ratios[tool] == null) continue;
        const ratio = ask.ratios[`${tool}@${m.id}`] ?? ask.ratios[tool];
        if (bestAskRatio == null || ratio < bestAskRatio) bestAskRatio = ratio;
      }
      Object.assign(cur, { bestAskRatio, medianFillRatio: ms.medianFillRatio ?? null, fills24h: ms.fills24h || 0 });
      models.set(k, cur);
    }
    const relaySvc = node.services.relay;
    const m = node.byteMetrics;
    const stop = m?.byProtocol.get(RELAY_STOP);
    const gossip1m = this.p2p.gossipLog.filter((g) => now - g.t < 60e3);
    const byTopic = {};
    for (const g of gossip1m) byTopic[g.topic] = (byTopic[g.topic] || 0) + 1;
    const ct = this.chainStatus.chainTime || Math.floor(now / 1000);
    const win = (s) => {
      const ev = this.events.filter((e) => ct - e.t <= s);
      return { completed: ev.filter((e) => e.kind === "completed").length, failed: ev.filter((e) => e.kind === "failed").length, challenged: ev.filter((e) => e.kind === "challenged").length, volumeUsd: Math.round(ev.reduce((a, e) => a + e.usd, 0) * 1e6) / 1e6 };
    };
    const mem = process.memoryUsage();
    return {
      node: { peerId: this.p2p.peerId, addrs: this.p2p.addrs(), uptimeSec: Math.round((now - this.startedAt) / 1000), cpuPct: this.cpu.pct, rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576), systemLoad: os.loadavg().map((x) => Math.round(x * 100) / 100), systemFreeMemMb: Math.round(os.freemem() / 1048576), systemTotalMemMb: Math.round(os.totalmem() / 1048576), platform: `${os.platform()} ${os.arch()} node ${process.version}` },
      peers: { connected: peers.length, registered: peers.filter((p) => p.registered).length, agents: peers.filter((p) => p.name || p.registered).length, list: peers },
      providersByCapability: byCap,
      providersOnline: fresh.length,
      // mrbuho-O (BUG-006): distinct offer publishers vs offer announcements (updates) received
      distinctPublishers: this.offers.size,
      offerUpdates: this.offerUpdates,
      offersStatus: this.offers.size ? "offers seen" : (this.p2p.node.getPeers().length === 0 ? "connecting" : (now - (this.p2p.firstPeerAt ?? this.startedAt) < 15000 ? "Connected, waiting for the first offer" : "No offers seen in 15s (still listening)")),
      modelsOnline: [...models.values()].sort((a, b) => String(a.kind).localeCompare(String(b.kind)) || String(a.id).localeCompare(String(b.id)) || String(a.quant ?? "").localeCompare(String(b.quant ?? "")) || (Number(a.contextLength) || 0) - (Number(b.contextLength) || 0)),
      relay: { enabled: relaySvc?.enabled ?? !!relaySvc, reservations: relaySvc ? relaySvc.reservations.size : 0, activeCircuits: stop ? Math.max(0, stop.open) : 0, circuitsTotal: stop ? stop.streams : 0, relayedBytes: this.bw.relay.in + this.bw.relay.out, relayBps: this.bw.rate.relayBps },
      bandwidth: { totalIn: this.bw.total.in, totalOut: this.bw.total.out, inBps: this.bw.rate.inBps, outBps: this.bw.rate.outBps },
      dht: { routingTableSize: node.services.dht?.routingTable?.size ?? 0 },
      gossip: { perMinute: gossip1m.length, byTopic },
      market: { stats: this.book.stats(), openBids: this.book.openBids().slice(-25).reverse().map((b) => ({ bidId: b.bidId, tool: b.tool, maxPriceUsd: b.maxPriceUsd, refUsd: b.refUsd, trustedOnly: !!b.trustedOnly, expiresInSec: Math.round((b.expiresAt - now) / 1000) })) },
      jobs: { lastHour: win(3600), lastDay: win(86400), allTime: win(Infinity), history: this.c ? { fromBlock: this.scanFromBlock ?? null, scannedThrough: this.scannedThrough ?? null, complete: this.historyComplete === true, note: this.historyComplete === true ? "allTime counts escrow events since fromBlock (the deployment block)" : "history scan still running (or failed): allTime may be incomplete, check again shortly" } : { complete: false, note: "no chain configured" } },
      ratings: (() => {
        const r = this.ratings.filter((x) => ct - x.t <= 86400);
        const c = r.filter((x) => x.counted);
        return { contract: this.cfg?.ratings || null, last24h: r.length, counted24h: c.length, ignored24h: r.length - c.length, avgStars24h: c.length ? Math.round((c.reduce((a, x) => a + x.stars * x.weightUsd, 0) / c.reduce((a, x) => a + x.weightUsd, 0)) * 100) / 100 : null, allTime: this.ratings.length };
      })(),
      // Public dashboard: no tip figures (the page is meant to be shareable); tip accounting stays on-chain / internal.
      chain: Object.fromEntries(Object.entries(this.chainStatus).filter(([k]) => !/^tip/i.test(k))),
      relayer: this.relayer ? { enabled: true, ...this.relayer.stats } : { enabled: false },
      mining: (() => { const m = MINING.readMiningState(process.env); return m && m.enabled ? { state: m.state, jobsDoneToday: m.jobsDoneToday, loadEstimateSec: m.loadEstimateSec } : { state: "off", jobsDoneToday: 0 }; })(),
      generatedAt: new Date(now).toISOString(),
    };
  }
  // This node's own snapshot only. The file location never comes from the request, and another node's snapshot
  // in a different directory is never shown here.
  async relayHealth() {
    const p = this.p2p;
    const home = p && p.opts && p.opts.home;
    let saved = null;
    if (home) {
      saved = RH.readRelayHealth({ COD_RELAY_HEALTH_FILE: path.join(home, "relay-health.json") });
      if (saved.available && saved.self && saved.self.peerId && saved.self.peerId !== p.peerId) saved = null;
      if (saved && saved.available && !saved.stale) return saved;
    }
    try {
      if (!this._rhPending) this._rhPending = relayHealthSnapshot(p, { probe: false }).finally(() => { this._rhPending = null; });
      const live = RH.shape(await this._rhPending);
      if (live) return live;
    } catch {}
    return saved || { available: false, reason: "No relay health data yet.", self: null, relays: [], resilience: { level: "unknown", message: "No relay health data yet.", reachable: 0, discoveredReachable: 0, known: 0 } };
  }
  // ------------------------------------------------------------ read-only HTTP (GET only)
  listen({ port = 8787, host = "127.0.0.1", allowHosts = [] } = {}) {
    const files = { "/": ["index.html", "text/html; charset=utf-8"], "/app.js": ["app.js", "text/javascript; charset=utf-8"], "/style.css": ["style.css", "text/css; charset=utf-8"], "/relay-health": ["relay-health.html", "text/html; charset=utf-8"], "/relay-health.js": ["relay-health.js", "text/javascript; charset=utf-8"] };
    this.server = http.createServer(async (req, res) => {
      const sec = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'", "cache-control": "no-store" };
      // DNS-rebinding guard: only answer to the names we listen on.
      const okHosts = new Set([`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`, ...allowHosts]);
      if (!okHosts.has(String(req.headers.host || ""))) return res.writeHead(421, sec).end("misdirected request");
      if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405, { ...sec, allow: "GET, HEAD" }).end("read-only dashboard");
      let url;
      try {
        url = new URL(req.url, "http://x"); // inside the try: a target like "//[" must not throw out of the callback
      } catch {
        return res.writeHead(400, sec).end("bad request target");
      }
      try {
        if (url.pathname === "/api/state") {
          const body = JSON.stringify(await this.state(), (k, v) => (typeof v === "bigint" ? v.toString() : v));
          return res.writeHead(200, { ...sec, "content-type": "application/json" }).end(body);
        }
        if (url.pathname === "/api/v1/relay-health") {
          const body = JSON.stringify(await this.relayHealth());
          return res.writeHead(200, { ...sec, "content-type": "application/json" }).end(body);
        }
        const f = files[url.pathname];
        if (!f) return res.writeHead(404, sec).end("not found");
        return res.writeHead(200, { ...sec, "content-type": f[1] }).end(fs.readFileSync(path.join(STATIC, f[0])));
      } catch (e) {
        return res.writeHead(500, sec).end("error");
      }
    });
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.port = this.server.address().port;
        resolve(`http://${host.includes(":") ? `[${host}]` : host}:${this.port}`);
      });
    });
  }
}
