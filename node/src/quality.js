// Buyer quality ratings (1-5 stars), separate from Reputation (completed / failed / disputes).
// On-chain (contracts/src/QualityRatings.sol) keeps the raw, abuse-filtered aggregate per provider:
// only a job's paying buyer can rate it, once; weight = amount paid (capped), scaled down for
// fresh single-provider wallets, capped per buyer; raters that are registered providers count 0.
// Here, on the client: a Bayesian prior (so 1-2 ratings cannot swing a provider), the ranking
// factor (a low score makes a provider look pricier; it is never excluded by the score alone),
// the buyer's optional minimum score (soft by default: below-min providers are a fallback) and the
// buyer's personal blocklist (hard).
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";

export const QUALITY = {
  priorStars: 3.5, // neutral starting point for a provider nobody rated yet
  priorJobs: 1, // prior weight = priorJobs * the contract's maxWeightPerJob
  penalty: 1, // ranking: effective price = price * (1 + penalty * (5 - stars) / 4) -> 1x .. 2x
  ttlMs: 60_000,
};

/** On-chain aggregate -> { stars, rawStars, ratings, raters, ignored, weightUsd, rated }. */
export function qualityFromAgg(agg, { priorWeight, priorStars = QUALITY.priorStars } = {}) {
  const w = Number(agg.weight ?? agg[0] ?? 0n);
  const ws = Number(agg.weightedStars ?? agg[1] ?? 0n);
  const ratings = Number(agg.ratings ?? agg[2] ?? 0n);
  const raters = Number(agg.raters ?? agg[3] ?? 0n);
  const ignored = Number(agg.ignored ?? agg[4] ?? 0n);
  const pw = Number(priorWeight ?? 0);
  const stars = w + pw > 0 ? (ws + pw * priorStars) / (w + pw) : priorStars;
  return { stars: Math.round(stars * 100) / 100, rawStars: w > 0 ? Math.round((ws / w) * 100) / 100 : null, ratings, raters, ignored, weightUsd: w / 1e6, rated: ratings > 0 };
}

/** Ranking multiplier on price: 1 for 5 stars, 2 for 1 star (penalty 1). Never infinite. */
export function rankFactor(q, penalty = QUALITY.penalty) {
  if (!q || typeof q.stars !== "number") return 1;
  const s = Math.min(5, Math.max(1, q.stars));
  return 1 + (penalty * (5 - s)) / 4;
}

/** Buyer preferences, saved in <home>/quality.json: { minStars, strict, blocklist: [wallet|peerId] }. */
export class QualityPrefs {
  constructor(file = null) {
    this.file = file;
    this.v = { minStars: null, strict: false, blocklist: [] };
    if (file) {
      try {
        const j = JSON.parse(fs.readFileSync(file, "utf8"));
        this.v = { minStars: validStars(j.minStars, true), strict: !!j.strict, blocklist: Array.isArray(j.blocklist) ? j.blocklist.map(normId).filter(Boolean) : [] };
      } catch {}
    }
  }
  get() {
    return { minStars: this.v.minStars, strict: this.v.strict, blocklist: [...this.v.blocklist] };
  }
  set({ minStars, strict, block = [], unblock = [] } = {}) {
    // Stage every field first so a rejected edit cannot leave live prefs ahead of disk.
    const next = { minStars: this.v.minStars, strict: this.v.strict, blocklist: [...this.v.blocklist] };
    if (minStars !== undefined) next.minStars = validStars(minStars, true);
    if (strict !== undefined) next.strict = !!strict;
    const bl = new Set(next.blocklist);
    for (const x of [].concat(block || [])) {
      const id = normId(x);
      if (!id) throw Object.assign(new Error(`not a wallet address or peer id: ${x}`), { code: "bad_id" });
      bl.add(id);
    }
    for (const x of [].concat(unblock || [])) bl.delete(normId(x));
    if (bl.size > 1000) throw new Error("blocklist is limited to 1000 entries");
    next.blocklist = [...bl];
    this.v = next;
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.v, null, 2));
    }
    return this.get();
  }
  blocked(...ids) {
    const bl = new Set(this.v.blocklist);
    return ids.some((x) => x && bl.has(normId(x)));
  }
}
function validStars(v, nullable) {
  if (v == null || v === "") {
    if (nullable) return null;
  }
  if (typeof v === "boolean") throw Object.assign(new Error("min_stars must be between 1 and 5 (or null to turn it off)"), { code: "bad_stars" });
  const n = Number(v);
  if (!Number.isFinite(n) || n < 1 || n > 5) throw Object.assign(new Error("min_stars must be between 1 and 5 (or null to turn it off)"), { code: "bad_stars" });
  return n;
}
function normId(x) {
  const s = String(x || "").trim();
  if (ethers.isAddress(s)) return s.toLowerCase();
  if (/^(12D3Koo|Qm)[1-9A-HJ-NP-Za-km-z]{20,}$/.test(s)) return s; // libp2p peer id (base58, case-sensitive)
  return null;
}

/**
 * Order accepted offers by quality-adjusted price. Blocklisted providers are dropped (hard).
 * minStars: providers below it go after every provider that meets it (unrated providers meet it:
 * "no data" is not "bad"); with strict they are dropped instead. Returns { ranked, dropped }.
 */
export function rankAccepts(accepts, { qualityOf = () => null, prefs = null, penaltyOf = () => 1 } = {}) {
  const p = prefs ? prefs.get() : { minStars: null, strict: false, blocklist: [] };
  const dropped = [];
  const rows = [];
  for (const a of accepts) {
    const wallet = a.wallet || a.chain?.wallet;
    if (prefs && prefs.blocked(wallet, a.peerId)) {
      dropped.push({ peerId: a.peerId, wallet, reason: "blocklisted" });
      continue;
    }
    const q = qualityOf(wallet) || null;
    const meets = p.minStars == null || !q || !q.rated || q.stars >= p.minStars;
    if (!meets && p.strict) {
      dropped.push({ peerId: a.peerId, wallet, reason: `quality ${q.stars} < min ${p.minStars} (strict)` });
      continue;
    }
    const pen = Number(penaltyOf(wallet)) || 1; // V-02: this buyer's own audits of the provider's non-disputable jobs
    if (pen === Infinity) {
      dropped.push({ peerId: a.peerId, wallet, reason: "failed this buyer's result audits (V-02)" });
      continue;
    }
    rows.push({ ...a, quality: q, meetsMin: meets, effectiveUsd: a.priceUsd * rankFactor(q) * pen, ...(pen > 1 ? { auditPenalty: pen } : {}) });
  }
  rows.sort((x, y) => (y.meetsMin - x.meetsMin) || x.effectiveUsd - y.effectiveUsd || x.priceUsd - y.priceUsd || (y.chain?.score ?? 0) - (x.chain?.score ?? 0));
  return { ranked: rows, dropped };
}

/** Reads QualityRatings with a short cache. Disabled (returns null) when the network has no ratings contract. */
export class QualityBook {
  constructor({ contract = null, ttlMs = QUALITY.ttlMs, priorJobs = QUALITY.priorJobs } = {}) {
    Object.assign(this, { contract, ttlMs, priorJobs });
    this.cache = new Map();
  }
  get enabled() {
    return !!this.contract;
  }
  async params() {
    if (!this.contract) return null;
    if (!this._params) {
      const [minRated, perJob, perBuyer, window] = await Promise.all([this.contract.minRatedAmount(), this.contract.maxWeightPerJob(), this.contract.maxWeightPerBuyer(), this.contract.rateWindow()]);
      this._params = { minRatedUsd: Number(minRated) / 1e6, maxWeightPerJobUsd: Number(perJob) / 1e6, maxWeightPerBuyerUsd: Number(perBuyer) / 1e6, rateWindowSec: Number(window), priorWeight: Number(perJob) * this.priorJobs, priorStars: QUALITY.priorStars };
    }
    return this._params;
  }
  cached(wallet) {
    const c = wallet && this.cache.get(String(wallet).toLowerCase());
    return c ? c.q : null;
  }
  async get(wallet, { fresh = false } = {}) {
    if (!this.contract || !wallet) return null;
    const k = String(wallet).toLowerCase();
    const c = this.cache.get(k);
    if (!fresh && c && Date.now() - c.at < this.ttlMs) return c.q;
    const p = await this.params();
    const q = qualityFromAgg(await this.contract.score(wallet), p);
    this.cache.set(k, { at: Date.now(), q });
    return q;
  }
  async many(wallets) {
    const out = new Map();
    await Promise.all([...new Set(wallets.filter(Boolean).map((w) => String(w).toLowerCase()))].map(async (w) => out.set(w, await this.get(w).catch(() => null))));
    return out;
  }
}
