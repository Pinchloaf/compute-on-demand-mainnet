// Order-book market over gossipsub (/cod/market/1). No fixed prices:
//   - buyers post BIDS: "run <tool, public size/model params> for at most $X, valid N seconds" (wallet-signed);
//     the job's private args (prompt, messages, files) only go to the chosen provider
//   - providers publish ASKS as a ratio to the reference price (1.0 = pricing.json list price)
//     and auto-ACCEPT any bid >= their ask (direct libp2p message to the bidder, wallet-signed)
//   - the buyer picks the cheapest accept (then best reputation), locks escrow at THAT price,
//     runs the job and gossips a FILL. No accept before the bid expires -> nothing is locked.
// Prices of different arg sizes are compared via ratio = price / reference(tool,args), so a
// median fill ratio turns into a suggested price for any new job. Hosting uses tool "host"
// with a per-minute price. The 2% tip is still taken by the escrow on every fill.
import crypto from "node:crypto";
import { S, hostRate, normalizeHostSpec } from "./shared.js";
import { specHash, units, contracts } from "./chain.js";
import { BUNDLE_TOOL, BUNDLE_ALLOWED_TOOLS, normalizeBundleTasks, bundleSpecHash, sumTaskPricesUnits, maxBundleTasks } from "./bundle.js";
import { verifyOfferSig } from "./sig.js";

/** L-17 announce interval max(10 s, min(240 s, 0.5 s x N)); an ask is "fresh" for two intervals + 10 s (L-19, L-26). */
export function askFreshMsFor(n) {
  const env = Number(process.env.COD_ASK_FRESH_SEC);
  if (process.env.COD_ASK_FRESH_SEC && Number.isFinite(env) && env > 0) return env * 1000;
  return 2 * Math.max(10e3, Math.min(240e3, (n || 0) * 500)) + 10e3;
}
export const HOUR = 3600e3;
export const BID_SKEW_MS = Number(process.env.COD_CLOCK_SKEW_TOLERANCE_MS) >= 0 && process.env.COD_CLOCK_SKEW_TOLERANCE_MS !== undefined ? Number(process.env.COD_CLOCK_SKEW_TOLERANCE_MS) : 180e3;
export const round6 = (x) => Math.round(x * 1e6) / 1e6;
export const ceil6 = (x) => Math.ceil(x * 1e6 - 1e-6) / 1e6;
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Reference (list) price in USD for a job, or per minute for tool "host". */
export function reference(pricing, tool, args) {
  if (tool === BUNDLE_TOOL) {
    const tasks = normalizeBundleTasks(args && args.tasks, pricing);
    const taskRefs = tasks.map((t) => reference(pricing, t.tool, t.args));
    const { totalUsd } = sumTaskPricesUnits(taskRefs.map((r) => r.refUsd), { mode: "round6" });
    const normTasks = taskRefs.map((r, i) => ({ tool: tasks[i].tool, args: r.args }));
    return { args: { v: 1, tasks: normTasks }, refUsd: totalUsd, taskRefUsds: taskRefs.map((r) => r.refUsd), unit: "per bundle", specHash: bundleSpecHash(normTasks) };
  }
  if (tool === "host") {
    const spec = normalizeHostSpec(args, pricing.hosting);
    return { args: spec, refUsd: hostRate(spec, pricing.hosting).usdPerMinute, unit: "per minute", specHash: specHash(spec) };
  }
  const norm = S.normalizeArgs(tool, args, pricing);
  return { args: norm, refUsd: S.priceUsd(pricing, tool, norm), unit: "per job", specHash: specHash({ tool, args: norm }) };
}
/**
 * Market privacy (outside audit #7): gossip only carries what pricing and matching need. The prompt,
 * messages, images, audio, CPU input and seed go to the chosen provider directly (run request), never on
 * the public market topic or in book snapshots. publicArgs() is the priced projection of normalized args.
 */
const PUBLIC_FIELDS = {
  generate_image: ["width", "height", "steps", "model"],
  upscale_image: ["scale", "input_megapixels"],
  remove_background: [],
  llm_chat: ["max_tokens", "model", "input_chars"],
  transcribe_audio: ["duration_seconds", "model"],
  run_cpu_task: ["task"],
};
export function publicArgs(tool, args = {}) {
  if (tool === BUNDLE_TOOL) {
    const list = Array.isArray(args && args.tasks) ? args.tasks : [];
    return { v: 1, tasks: list.map((t) => ({ tool: t.tool, price: publicArgs(t.tool, t.args || {}) })) };
  }
  if (tool === "host") return args;
  const f = PUBLIC_FIELDS[tool];
  if (!f) throw new Error("Unknown tool");
  const a = { ...args };
  if (tool === "llm_chat" && Array.isArray(args.messages)) {
    let chars = args.messages.reduce((n, m) => n + String((m && m.content) || "").length + (Array.isArray(m && m.tool_calls) ? JSON.stringify(m.tool_calls).length : 0), 0);
    if (Array.isArray(args.tools)) chars += JSON.stringify(args.tools).length;
    a.input_chars = Math.min(400000, chars);
  }
  const out = {};
  for (const k of f) if (a[k] != null && a[k] !== "") out[k] = a[k];
  return out;
}
const num = (v, lo, hi) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new Error("bad price field");
  return n;
};
/** Reference price from public args only (bounds as in normalizeArgs). Returns { pub, refUsd, unit }. */
export function priceRef(pricing, tool, pub) {
  if (tool === BUNDLE_TOOL) {
    if (!pub || typeof pub !== "object" || !Array.isArray(pub.tasks) || pub.tasks.length < 1 || pub.tasks.length > maxBundleTasks()) throw new Error("bad bundle price");
    const tasks = [];
    const taskRefUsds = [];
    for (const item of pub.tasks) {
      if (!item || typeof item !== "object" || !BUNDLE_ALLOWED_TOOLS.includes(item.tool)) throw new Error("bad bundle task");
      const r = priceRef(pricing, item.tool, item.price);
      tasks.push({ tool: item.tool, price: r.pub });
      taskRefUsds.push(r.refUsd);
    }
    const { totalUsd } = sumTaskPricesUnits(taskRefUsds, { mode: "round6" });
    return { pub: { v: 1, tasks }, refUsd: totalUsd, taskRefUsds, unit: "per bundle" };
  }
  if (tool === "host") {
    const r = reference(pricing, "host", pub);
    return { pub: r.args, refUsd: r.refUsd, unit: r.unit };
  }
  if (!pub || typeof pub !== "object" || Array.isArray(pub)) throw new Error("bad price");
  const f = PUBLIC_FIELDS[tool];
  if (!f || !pricing.tools[tool]) throw new Error("Unknown tool");
  for (const k of Object.keys(pub)) if (!f.includes(k)) throw new Error(`field ${k} is not public`);
  const o = {};
  if (pub.model != null) {
    if (typeof pub.model !== "string" || pub.model.length > 200) throw new Error("bad model");
    o.model = pub.model;
  }
  if (tool === "generate_image") {
    for (const k of ["width", "height"]) o[k] = num(pub[k] ?? 1024, 256, 1536);
    if (o.width % 64 || o.height % 64) throw new Error("bad size");
    o.steps = num(pub.steps ?? 25, 1, 50);
  } else if (tool === "upscale_image") {
    o.scale = [2, 4].includes(Number(pub.scale)) ? Number(pub.scale) : 2;
    o.input_megapixels = num(pub.input_megapixels ?? 1, 0, 2048 * 2048 / 1e6);
  } else if (tool === "llm_chat") {
    o.max_tokens = Math.floor(num(pub.max_tokens ?? S.DEFAULT_LLM_MAX_TOKENS, 1, 4096));
    if (pub.input_chars != null) o.input_chars = Math.floor(num(pub.input_chars, 0, 400000));
  } else if (tool === "transcribe_audio") {
    o.duration_seconds = Math.floor(num(pub.duration_seconds ?? 60, 1, 3600));
  } else if (tool === "run_cpu_task") {
    if (!S.CPU_TASKS.includes(pub.task)) throw new Error("bad task");
    o.task = pub.task;
  }
  const pub2 = {};
  for (const k of f) if (o[k] != null) pub2[k] = o[k];
  return { pub: pub2, refUsd: S.priceUsd(pricing, tool, pub2), unit: "per job" };
}
export const stableKey = (o) => JSON.stringify(Object.keys(o || {}).sort().map((k) => [k, o[k]]));
/** Canonical escrow key of a fill ("j<id>" job / "s<id>" hosting session): 1, 01 and 001 are the same escrow. */
export function fillKey(m) {
  const host = m.tool === "host";
  const raw = String(m.jobId ?? "");
  const id = host ? raw.replace(/^s/, "") : raw;
  if (!/^[0-9]{1,30}$/.test(id)) return null;
  return (host ? "s" : "j") + BigInt(id).toString();
}
const JOB_OK = new Set([1, 2, 3, 4, 6]); // Funded, Committed, Challenged, Paid, Resolved (not None / Refunded)

export const newBidId = () => "b" + crypto.randomBytes(8).toString("hex");

/**
 * Check a gossiped market fill against the escrow (outside audit #8): the canonical escrow id, same buyer,
 * provider and amount, not refunded, and a reference price recomputed locally from the provider-signed
 * accept (never the sender's own refUsd). Hosting fills carry the (non-private) spec, checked by hash.
 * Returns { refUsd } or false.
 */
export function chainFillVerifier(getContracts, pricing) {
  return async (m) => {
    try {
      const key = fillKey(m);
      if (!key) return false;
      const c = getContracts();
      const host = key[0] === "s";
      const id = key.slice(1);
      const o = host ? await c.escrow.sessions(id) : await c.escrow.jobs(id);
      const st = Number(o.status);
      if (host ? !(st === 1 || st === 2) : !JOB_OK.has(st)) return false;
      if (o.buyer.toLowerCase() !== String(m.wallet).toLowerCase() || o.provider.toLowerCase() !== String(m.provider).toLowerCase()) return false;
      if (host) {
        if (!(o.hold > 0n) || o.hold % BigInt(Math.round(m.priceUsd * 1e6)) !== 0n || !m.args) return false;
        const ref = reference(pricing, "host", m.args);
        if (specHash(m.args) !== o.specHash) return false;
        return { refUsd: ref.refUsd };
      }
      if (o.amount !== units(m.priceUsd)) return false;
      const a = m.accept;
      if (!a || a.kind !== "accept" || !verifyOfferSig(a) || a.bidId !== m.bidId || a.chainId !== m.chainId || String(a.wallet).toLowerCase() !== o.provider.toLowerCase() || units(a.priceUsd) !== o.amount) return false;
      return { refUsd: priceRef(pricing, m.tool, a.price).refUsd };
    } catch {
      return false;
    }
  };
}

export class MarketBook {
  /**
   * verifyFill(m) -> Promise<false | { refUsd? }>: optional on-chain check of a gossiped fill (an
   * escrow with that buyer, provider and amount must exist). Without it, anyone with a key could
   * gossip fake fills at 1e-6 of list and drag the median that quotes and auto-asks follow.
   */
  constructor({ pricing, chainId, keepMs = 24 * HOUR, verifyFill = null }) {
    Object.assign(this, { pricing, chainId, keepMs, verifyFill });
    this.maxBids = Number(process.env.COD_BOOK_MAX_BIDS) > 0 ? Number(process.env.COD_BOOK_MAX_BIDS) : 20000; // R8-1
    this.pendingFills = new Set();
    this.bids = new Map(); // bidId -> bid (+ status open|filled|expired|cancelled)
    this.asks = new Map(); // peerId -> { wallet, ratios, hostRatio, trusted, ts }
    this.fills = []; // { bidId, tool, priceUsd, refUsd, ratio, ts, provider, buyer, jobId }
    this.rawFills = []; // signed fill messages (served to newcomers as a snapshot)
    this.rawAsks = new Map();
  }
  /** Signed recent fills + asks, so a new node can compute market_stats without waiting a day. */
  snapshot() {
    this.prune();
    return { fills: this.rawFills.slice(-500), asks: [...this.rawAsks.values()] };
  }
  loadSnapshot(snap) {
    let n = 0;
    for (const m of (snap && snap.fills) || []) if (this.ingest(m, null, { historic: true })) n++;
    for (const m of (snap && snap.asks) || []) if (this.ingest(m, null)) n++;
    return n;
  }
  /** Validate + record a signed market message. Returns the message or null. */
  ingest(m, from, { historic = false, trusted = false } = {}) {
    if (!m || typeof m !== "object" || !verifyOfferSig(m) || (from && m.peerId !== from) || m.chainId !== this.chainId) return null;
    // R3-1: bid ids end up in logs, maps and accept messages: short and printable only (were any string up to 256 KiB).
    if (m.bidId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(m.bidId))) return null;
    const now = Date.now();
    const age = now - Number(m.ts);
    if (historic ? !(m.kind === "fill" && age < this.keepMs && age > -60e3) : Math.abs(age) > 10 * 60e3) return null;
    if (m.kind === "bid") {
      // Launch L-8: expiresAt is on the BUYER's clock (now + 20 s by default). A provider whose clock ran > 20 s ahead (or a buyer
      // behind) dropped every bid in silence and never earned. Allow BID_SKEW_MS of clock difference; the buyer still decides
      // which accepts it takes (only inside its own collect window), so a late accept for a closed bid costs nothing.
      if (!m.bidId || !(m.maxPriceUsd > 0) || !(Number(m.expiresAt) > now - BID_SKEW_MS)) return null;
      let refUsd, price;
      try {
        if (m.tool === "host") {
          const r = reference(this.pricing, m.tool, m.args);
          if (r.specHash !== m.specHash) return null;
          (refUsd = r.refUsd), (price = r.args);
        } else if (m.price) ({ refUsd, pub: price } = priceRef(this.pricing, m.tool, m.price));
        else return null; // pre-audit bids carry the full job args: not kept, served or answered
      } catch {
        return null;
      }
      if (!this.bids.has(m.bidId)) {
        // R8-1: bids are free to sign and were kept 24 h with no count limit (a flood grew every node's memory without bound).
        // Above maxBids the oldest bids are dropped (providers act on a bid when it arrives; the book is history).
        this.bids.set(m.bidId, { ...m, price, refUsd, status: "open" });
        for (const id of this.bids.keys()) {
          if (this.bids.size <= this.maxBids) break;
          this.bids.delete(id);
        }
      }
    } else if (m.kind === "ask") {
      // L-23 (fuzz): ratios / models are peer-written maps; lookups by a caller-chosen tool name ("constructor", "__proto__")
      // hit Object.prototype ("includes is not a function", a function counted as a ratio). Keep own, well-typed entries only.
      const ratios = Object.create(null), models = Object.create(null);
      for (const [k, v] of Object.entries(m.ratios && typeof m.ratios === "object" ? m.ratios : {})) if (typeof v === "number" && Number.isFinite(v)) ratios[k] = v;
      for (const [k, v] of Object.entries(m.models && typeof m.models === "object" ? m.models : {})) if (Array.isArray(v)) models[k] = v.filter((x) => typeof x === "string");
      const bundleProto = typeof m.bundleProto === "string" ? m.bundleProto.slice(0, 16) : null;
      const bundleMaxTasks = typeof m.bundleMaxTasks === "number" && Number.isFinite(m.bundleMaxTasks) ? m.bundleMaxTasks : null;
      this.asks.set(m.peerId, { wallet: m.wallet, ratios, models, trusted: !!m.trusted, ...(bundleProto ? { bundleProto, bundleMaxTasks } : {}), ts: m.ts, seen: from ? Date.now() : Number(m.ts) || 0 }); // seen: phase2 L-26
      this.rawAsks.set(m.peerId, m);
      for (const p of this.asks.keys()) { if (this.asks.size <= this.maxBids) break; this.asks.delete(p); this.rawAsks.delete(p); } // R8-1 cap
    } else if (m.kind === "fill") {
      if (!(typeof m.priceUsd === "number" && m.priceUsd > 0 && Number.isFinite(m.priceUsd)) || typeof m.tool !== "string" || typeof m.wallet !== "string" || typeof m.provider !== "string") return null;
      const key = fillKey(m);
      if (!key || (m.tool !== "host" && m.args)) return null; // malformed id, or a fill leaking job args
      if (this.fills.some((f) => f.bidId === m.bidId || f.key === key)) return m; // one escrow = one fill
      const b = this.bids.get(m.bidId);
      if (b && b.wallet.toLowerCase() !== m.wallet.toLowerCase()) return null; // only the bidder reports its fill
      if (!this.verifyFill || trusted) {
        let refUsd;
        try {
          refUsd = m.tool === "host" ? reference(this.pricing, "host", m.args).refUsd : priceRef(this.pricing, m.tool, (m.accept && m.accept.price) || m.price).refUsd;
        } catch {
          return null;
        }
        this.recordFill(m, refUsd, historic);
        return m;
      }
      if (this.pendingFills.has(key) || this.pendingFills.size > 500) return m;
      // R8-2: each gossiped fill cost an on-chain lookup with no rate limit (fake fills from free keys = RPC amplification).
      const now2 = Date.now();
      this.fillTokens = Math.min(30, (this.fillTokens ?? 30) + ((now2 - (this.fillT || now2)) / 1000) * 1);
      this.fillT = now2;
      if (this.fillTokens < 1) return m;
      this.fillTokens -= 1;
      this.pendingFills.add(key);
      Promise.resolve()
        .then(() => this.verifyFill(m))
        .then((v) => {
          if (v && v.refUsd > 0 && !this.fills.some((f) => f.bidId === m.bidId || f.key === key)) this.recordFill(m, v.refUsd, historic);
        })
        .catch(() => {})
        .finally(() => this.pendingFills.delete(key));
    } else if (m.kind === "cancel") {
      const b = this.bids.get(m.bidId);
      if (b && b.wallet.toLowerCase() === m.wallet.toLowerCase() && b.status === "open") b.status = m.reason === "expired" ? "expired" : "cancelled";
    } else return null;
    return m;
  }
  recordFill(m, refUsd, historic) {
    const key = fillKey(m);
    const b = this.bids.get(m.bidId);
    if (b) b.status = "filled";
    this.rawFills.push(m);
    this.fills.push({ bidId: m.bidId, tool: m.tool, model: typeof m.model === "string" ? m.model : null, priceUsd: m.priceUsd, refUsd, ratio: refUsd > 0 ? m.priceUsd / refUsd : 1, ts: m.ts, provider: m.provider, buyer: m.wallet, jobId: String(m.jobId), key });
    this.fills.sort((a, b) => a.ts - b.ts);
    this.rawFills.sort((a, b) => a.ts - b.ts);
    if (this.fills.length > this.maxBids) this.fills.splice(0, this.fills.length - this.maxBids);
    if (this.rawFills.length > this.maxBids) this.rawFills.splice(0, this.rawFills.length - this.maxBids); // R8-1 cap (unverified books)
  }
  prune() {
    const now = Date.now();
    for (const [id, b] of this.bids) {
      if (b.status === "open" && b.expiresAt < now) b.status = "expired";
      if (now - b.ts > this.keepMs) this.bids.delete(id);
    }
    for (const [p, a] of this.asks) if (now - a.ts > 10 * 60e3) this.asks.delete(p);
    while (this.fills.length && now - this.fills[0].ts > this.keepMs) this.fills.shift();
    while (this.rawFills.length && now - this.rawFills[0].ts > this.keepMs) this.rawFills.shift();
    for (const [p, a] of this.rawAsks) if (now - a.ts > 10 * 60e3) this.rawAsks.delete(p);
  }
  openBids(tool) {
    this.prune();
    return [...this.bids.values()].filter((b) => b.status === "open" && (!tool || b.tool === tool));
  }
  /** Asks for a tool (optionally only providers offering an exact model; per-model asks win). */
  asksFor(tool, { trustedOnly = false, model = null, includeStale = false } = {}) {
    const all = tool === BUNDLE_TOOL
      ? [...this.asks.entries()]
          .filter(([, a]) => (!trustedOnly || a.trusted) && !!a.bundleProto)
          .map(([peerId, a]) => {
            const vals = Object.values(a.ratios || {}).filter((v) => typeof v === "number" && Number.isFinite(v));
            return { ...a, peerId, ratio: vals.length ? Math.min(...vals) : 1 };
          })
      : [...this.asks.entries()]
          .filter(([, a]) => (!trustedOnly || a.trusted) && a.ratios[tool] != null && (!model || ((a.models || {})[tool] || []).includes(model)))
          .map(([peerId, a]) => ({ ...a, peerId, ratio: model ? (a.ratios[`${tool}@${model}`] ?? a.ratios[tool]) : a.ratios[tool] }));
    if (includeStale) return all;
    // Phase2 L-26 (LAN test): asks of providers that went offline stay in the book for 10 min (and a new node gets them in the
    // starter's snapshot). Quotes priced off those dead, cheaper asks, so every default bid landed BELOW every live ask and came
    // back unfilled until they expired (all llm_chat jobs unfilled for minutes after an agent swarm left). Price only off asks
    // heard within two announce intervals (+10 s); if none are that fresh, fall back to all.
    const freshMs = askFreshMsFor(this.asks.size), now = Date.now();
    const fresh = all.filter((a) => now - (a.seen ?? a.ts ?? 0) <= freshMs);
    return fresh.length ? fresh : all;
  }
  bestAskRatio(tool, o = {}) {
    const r = this.asksFor(tool, o).map((a) => a.ratio);
    return r.length ? Math.min(...r) : null;
  }
  /** market_stats: per tool open bids, best bid / ask, median fill, fills and volume; per model too. */
  stats(tool, { model = null } = {}) {
    this.prune();
    const now = Date.now();
    const tools = tool ? [tool] : [...new Set([...Object.keys(this.pricing.tools).filter((t) => t !== "list_tools"), "host", ...[...this.bids.values()].map((b) => b.tool)])];
    const out = {};
    for (const t of tools) {
      const open = this.openBids(t).filter((b) => !model || (b.price && b.price.model === model) || (b.want && b.want.model === model));
      const all24 = this.fills.filter((f) => f.tool === t && now - f.ts <= 24 * HOUR);
      const f24 = model ? all24.filter((f) => f.model === model) : all24;
      const f1 = f24.filter((f) => now - f.ts <= HOUR);
      const bestBid = open.length ? Math.max(...open.map((b) => b.maxPriceUsd / b.refUsd)) : null;
      out[t] = {
        unit: t === "host" ? "USD per minute" : "USD per job",
        openBids: open.length,
        bestBidRatio: bestBid && round6(bestBid),
        bestAskRatio: this.bestAskRatio(t, { model }),
        providersAsking: this.asksFor(t, { model }).length,
        medianFillRatio: f24.length ? round6(median(f24.map((f) => f.ratio))) : null,
        lastFillUsd: f24.length ? [...f24].sort((a, b) => a.ts - b.ts)[f24.length - 1].priceUsd : null,
        fills1h: f1.length,
        fills24h: f24.length,
        volume24hUsd: round6(f24.reduce((s, f) => s + f.priceUsd, 0)),
        recentFills: f24.slice(-5).reverse().map((f) => ({ priceUsd: f.priceUsd, ratio: round6(f.ratio), model: f.model || undefined, ageSec: Math.round((now - f.ts) / 1000) })),
      };
      if (model) out[t].model = model;
      // per exact model (LLM / image checkpoint / transcription model)
      const ids = new Set([...all24.map((f) => f.model).filter(Boolean), ...[...this.asks.values()].flatMap((a) => (a.models || {})[t] || []), ...this.openBids(t).map((b) => (b.want && b.want.model) || (b.price && b.price.model)).filter(Boolean)]);
      if (!model && ids.size) {
        out[t].byModel = {};
        for (const id of ids) {
          const fm = all24.filter((f) => f.model === id);
          out[t].byModel[id] = { providersAsking: this.asksFor(t, { model: id }).length, bestAskRatio: this.bestAskRatio(t, { model: id }), medianFillRatio: fm.length ? round6(median(fm.map((f) => f.ratio))) : null, fills24h: fm.length };
        }
      }
    }
    return out;
  }
  /** market_quote: suggested price = median fill ratio (24h) x reference; else best ask; else reference. */
  quote(tool, args, { trustedOnly = false, model = null } = {}) {
    model = model || (args && args.model) || null;
    // run_cpu_task is a flat list price: market_quote's schema requires only `tool`, so missing CPU args
    // are filled for pricing. Job submission still requires a real task and input.
    if (tool === "run_cpu_task") {
      args = { ...(args && typeof args === "object" ? args : {}) };
      if (args.task == null || args.task === "") args.task = "sha256";
      if (typeof args.input !== "string") args.input = "";
    }
    const r = reference(this.pricing, tool, args);
    const st = this.stats(tool, { model })[tool];
    const ask = this.bestAskRatio(tool, { trustedOnly, model });
    let ratio = 1, basis = "reference list price (no market data yet)";
    if (st.medianFillRatio != null) (ratio = st.medianFillRatio), (basis = `median of ${st.fills24h} ${model ? model + " " : ""}fill(s) in the last 24h`);
    else if (ask != null) (ratio = ask), (basis = "cheapest live ask (no fills yet)");
    if (ask != null && ask > ratio) (ratio = ask), (basis += "; raised to the cheapest live ask so it can fill");
    const suggestedUsd = ceil6(r.refUsd * ratio);
    // Launch L-14 (market-scale sim): a bid at exactly the cheapest ask / median fill can be taken by about one provider; when
    // that one is busy, slow or gone the job came back unfilled although many others asked a few % more. The buyer pays the
    // ask of the provider it picks, not its max, so the default bid (bidUsd) leaves headroom up to the 3rd-cheapest live ask
    // (at most +25% over the suggestion).
    const depth = this.asksFor(tool, { trustedOnly, model }).map((a) => a.ratio).sort((a, b) => a - b);
    const bidRatio = depth.length > 1 ? Math.min(Math.max(depth[Math.min(2, depth.length - 1)], ratio), ratio * 1.25) : ratio;
    return { tool, model: model || undefined, unit: r.unit, referenceUsd: r.refUsd, suggestedUsd, bidUsd: Math.max(suggestedUsd, ceil6(r.refUsd * bidRatio)), basis, bestAskUsd: ask != null ? ceil6(r.refUsd * ask) : null, medianFillRatio: st.medianFillRatio, fills24h: st.fills24h, openBids: st.openBids, providersAsking: depth.length, note: "Bid at least the suggested price; bids below every provider's ask are not accepted and expire (nothing is locked). The 2% tip is deducted from the provider payout in-contract." };
  }
}

export const BOOK_CAP = "/cod/book";
/** Ask a book-keeping node (starter nodes provide /cod/book) for recent signed fills + asks. */
export async function fetchMarketSnapshot(p2p, book, { timeoutMs = 4000 } = {}) {
  const { PROTO } = await import("./p2p.js");
  // Starter nodes provide /cod/book on the DHT; bootstrap peers we are already connected to are tried too.
  await p2p.ensureConnected();
  const peers = await p2p.findProviders(BOOK_CAP, { timeoutMs });
  for (const id of p2p.node.getPeers().map(String)) if (!peers.some((p) => p.peerId === id)) peers.push({ peerId: id, addrs: [] });
  for (const p of peers.slice(0, 6)) {
    try {
      const snap = await p2p.request(p.peerId, PROTO.book, { type: "snapshot" }, { addrs: p.addrs, timeoutMs });
      return { from: p.peerId, loaded: book.loadSnapshot(snap) };
    } catch {
      // not a book keeper / unreachable: try the next peer
    }
  }
  return { from: null, loaded: 0 };
}
