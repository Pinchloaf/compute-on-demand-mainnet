// Agent client SDK for the buying side: discover -> verify on-chain -> quote -> lock escrow ->
// send job over libp2p -> verify the result hash against the on-chain commit -> release.
// Hosting: open a session escrow, pay per minute with signed vouchers, stop -> provider claims.
import { pullChunks } from "./delivery.js";
import { ethers } from "ethers";
import { TOPICS, PROTO, orderBidAddrs } from "./p2p.js";
import * as SEAL from "./seal.js";
import { contracts, usd, units, specHash, JOB_STATUS, chainNow, capBitForTool, RESOLUTION, logs } from "./chain.js";
import { verifyOfferSig, signOffer } from "./sig.js";
import { cleanOffer } from "./offer-shape.js";
import { peerIdFromBytes, jobRoot } from "./provider.js";
import { S, loadPricing } from "./shared.js";
import { MarketBook, reference, newBidId, fetchMarketSnapshot, chainFillVerifier, publicArgs, stableKey, askFreshMsFor } from "./market.js";
import { BUNDLE_TOOL, normalizeBundleTasks, bundleSpecHash, verifyBundleEnvelope, capBitForJob, evaluateBundleEconomics, recheckOrRefillBundle, maxBundleTasks, MAX_BUNDLE_JOB_USD } from "./bundle.js";
import { commitCost, gasCostCheckEnabled } from "./gas-cost.js";
import { GasRouter } from "./gas.js";
import { gpuClaimCheck, modelKind, normalizeWant, unmet, slug } from "./models.js";
import { QualityBook, QualityPrefs, rankAccepts, rankFactor } from "./quality.js";
import { rpcUrlsOf } from "./chain.js";
import { disputeState, pendingDraw, callDraw, sendAppeal, jobAt, MAX_DRAW_AGE, staleDrawHarmful, isSequencerGrace } from "./dispute-adapter.js";
import { AuditBook } from "./audit.js";
import fs from "node:fs";

const JOB_DEADLINE_MIN_SEC = 120;
// Audit #4: gas of the buyer-sent dispute path (USDC approve ~50k + challenge estimate + 150k headroom), for the ETH check.
const CHALLENGE_GAS_UNITS = 450_000n;
const JOB_DEADLINE_MAX_SEC = 3600; // funds of a no-show provider come back within the hour
/**
 * Phase2 L-25: the deadline starts from max(latest block time, wall clock), not the latest block alone. A stale "latest" (idle
 * automine chain, a lagging or fallback RPC) mined the createJob minutes after that timestamp: the provider then saw < 30 s
 * left ("deadline too close", escrow left Funded) or createJob reverted ("deadline"). The wall-clock lead is capped at 1 h so
 * a badly skewed PC clock cannot push deadlines far out (the contract allows up to 30 days; L-8 warns about skew).
 */
/** Availability readings are re-announced about every 10 s; older than this (3 missed announcements) = stale. */
export const AVAIL_FRESH_MS = Number(process.env.COD_AVAIL_FRESH_MS) > 0 ? Number(process.env.COD_AVAIL_FRESH_MS) : 35000;
/** Gossip offers older than this are ignored by Buyer.start ingest and by discover()'s gossip fallback (5 min). */
export const OFFER_FRESH_MS = Number(process.env.COD_OFFER_FRESH_MS) > 0 ? Number(process.env.COD_OFFER_FRESH_MS) : 5 * 60000;

const uniqAddrs = (addrs) => {
  const out = [];
  for (const a of addrs || []) {
    const s = String(a || "");
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
};

/** True when a signed gossip offer advertises the DHT capability key discover() was asked for. */
export function offerMatchesCapability(offer, capability) {
  if (!offer || typeof capability !== "string" || !capability) return false;
  const caps = Array.isArray(offer.capabilities) ? offer.capabilities : [];
  if (caps.includes(capability)) return true;
  if (capability.startsWith("/cod/tool/")) {
    const tool = capability.slice("/cod/tool/".length);
    return Array.isArray(offer.tools) && offer.tools.includes(tool);
  }
  const model = /^\/cod\/(llm|image|audio)\/(.+)$/.exec(capability);
  if (model) {
    const list = (offer.models && offer.models[model[1]]) || [];
    return list.some((m) => m && slug(m.id) === model[2]);
  }
  if (capability === "/cod/host") return !!offer.hosting || (Array.isArray(offer.tools) && offer.tools.includes("host"));
  const classTool = { "/cod/llm": "llm_chat", "/cod/cpu": "run_cpu_task", "/cod/audio": "transcribe_audio" }[capability];
  if (classTool) return Array.isArray(offer.tools) && offer.tools.includes(classTool);
  if (capability === "/cod/image") return Array.isArray(offer.tools) && offer.tools.some((t) => t === "generate_image" || t === "upscale_image" || t === "remove_background");
  const gpu = /^\/cod\/gpu\/(\d+)gb$/.exec(capability);
  if (gpu) {
    const need = Number(gpu[1]);
    return (offer.gpus || []).some((g) => {
      const vram = g && g.vramFreeGb != null && Number.isFinite(Number(g.vramFreeGb)) ? Number(g.vramFreeGb) : Number(g && g.vramGb) || 0;
      return vram >= need;
    });
  }
  return false;
}

export function deadlineBase(chainSec, wallSec = Math.floor(Date.now() / 1000)) {
  return chainSec + Math.min(3600, Math.max(0, wallSec - chainSec));
}
/** Default cap on a result the buyer accepts (chunked delivery makes big results practical). COD_MAX_RESULT_BYTES / node.json maxResultBytes / run_job max_result_mb override it. */
export const DEFAULT_MAX_RESULT_BYTES = 256 * 1024 * 1024;
export function resultLimit(v, d = DEFAULT_MAX_RESULT_BYTES) {
  if (v == null || v === "") return d;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1024 || n > 16 * 1024 ** 3) throw Object.assign(new Error("max result size must be between 1 KiB and 16 GiB"), { code: "bad_limit" });
  return n;
}
const validPrice = (x) => typeof x === "number" && Number.isFinite(x) && x > 0 && x < 1e9;

const VOUCHER_TYPES = { SessionVoucher: [{ name: "sessionId", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] };

/**
 * llm_chat is priced UP FRONT on max_tokens (the escrow has no partial release), and a job can buy at most
 * LLM_MAX_TOKENS_CAP. The old behavior silently clamped a bigger request to the cap and then locked the
 * price of the whole cap (about 4x a normal job for a 1k-token answer). Refuse before any bid or lock instead.
 */
export const LLM_MAX_TOKENS_CAP = 4096;
/** How long runJob keeps retrying providers that accepted but are busy (issue #19) before it reports unfilled. */
export const BUSY_WAIT_MS = Number(process.env.COD_BUSY_WAIT_MS) > 0 ? Number(process.env.COD_BUSY_WAIT_MS) : 30000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function assertLlmBudget(tool, args = {}) {
  if (tool !== "llm_chat" || !args || args.max_tokens == null || args.max_tokens === "") return;
  const n = Number(args.max_tokens);
  if (!Number.isFinite(n) || n < 1) throw Object.assign(new Error(`max_tokens must be a number between 1 and ${LLM_MAX_TOKENS_CAP}, got ${JSON.stringify(args.max_tokens)}`), { code: "bad_max_tokens" });
  if (n > LLM_MAX_TOKENS_CAP) throw Object.assign(new Error(`max_tokens ${n} is over the ${LLM_MAX_TOKENS_CAP} per-job cap. A job is paid for up front on max_tokens (the whole budget is locked even if the answer is shorter), so it is not silently clamped: send max_tokens <= ${LLM_MAX_TOKENS_CAP} (omit it for the ${S.DEFAULT_LLM_MAX_TOKENS} default) and split longer outputs into several jobs. Nothing was bid or locked.`), { code: "max_tokens_too_large", maxTokens: LLM_MAX_TOKENS_CAP });
}
/** What the buyer paid for versus what the model produced (the budget is locked up front; unused tokens are not refunded). */
export function llmBilling(args = {}, result = {}, priceUsd = null) {
  const u = (result && result.usage) || {};
  const priced = Number(args.max_tokens) || null;
  const used = Number(u.completion_tokens);
  if (!priced || !Number.isFinite(used)) return undefined;
  const out = { pricedMaxTokens: priced, completionTokens: used, promptTokens: Number(u.prompt_tokens) || null, priceUsd };
  if (used < priced * 0.25 && priced > 512) out.note = `You pay up front for the max_tokens budget (${priced}); this answer used ${used}. Lower max_tokens to pay less next time (unused budget is not refunded).`;
  return out;
}
const TRUNCATED_LLM_NOTE = "The provider's time limit ended the generation before max_tokens: this is the partial answer it had produced (at least 25% of max_tokens; finish_reason time_limit). The job is paid on the max_tokens budget up front and the escrow has no pro-rata refund, so the full price was released unless you set release=false. Use a smaller max_tokens or a faster provider next time.";
const EMPTY_LLM_NOTE = "Payment was not released; the dispute window is open (status Committed). challenge_job is usually a poor fit: a verifier re-runs the same spec (including max_tokens) and may also get an empty completion, which would count as the provider being correct. If the window ends unchallenged the provider can finalize and be paid. Prefer a new run_job with max_tokens >= 1024 (2048 recommended). New providers refuse to commit empty text, so the escrow stays Funded and you can refund(jobId) after the deadline.";

/** True when an llm_chat result has no usable completion text (truncated / reasoning-only). */
export function isEmptyLlmText(result) {
  if (!result || typeof result !== "object") return true;
  if (S.validateToolCalls(result.tool_calls)) return false;
  return typeof result.text !== "string" || !result.text.trim();
}

/**
 * Auto-release only for a usable result. An empty llm_chat completion is not paid automatically:
 * we keep the job Committed (dispute window open) rather than challenging. See EMPTY_LLM_NOTE.
 */
export function shouldRelease(tool, result, release = true) {
  if (!release) return false;
  if (tool === "llm_chat" && isEmptyLlmText(result)) return false;
  return true;
}

/**
 * Wait for accepts: always `collectMs` (so competing asks can arrive). After that, keep waiting (up to
 * `maxMs`) while `cheaperPending(accepts)` says a provider whose public ask beats the best accept so far
 * has not answered yet, or - when nothing arrived - until the first accept plus `graceMs`.
 * A provider behind NAT reaches a buyer behind NAT through a relay; its first accept needs a fresh relayed
 * connection (several round trips), which often takes > 2 s. A fixed 2 s window turned those bids into
 * "unfilled", or let a faster public provider with a higher ask win over the cheapest one.
 */
export async function collectAccepts(pb, { collectMs = 2000, maxMs = collectMs, graceMs = 750, stepMs = 100, cheaperPending = () => false, allDeclined = () => false } = {}) {
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, collectMs));
  let first = pb.accepts.length ? t0 : 0;
  while (Date.now() - t0 < maxMs) {
    if (pb.accepts.length && !first) first = Date.now();
    if (first && Date.now() - first >= graceMs && !cheaperPending(pb.accepts)) break;
    if (!pb.accepts.length && allDeclined()) break; // every provider we expected said "busy": no point waiting out the bid
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
/** Peers in the order book whose ask for this job is <= max, with their expected price (USD). */
export function expectedAcceptors(book, tool, refUsd, max, { trustedOnly = false, model = null, self = null } = {}) {
  const out = new Map();
  for (const [peerId, a] of book.asks) {
    if (peerId === self || (trustedOnly && !a.trusted) || a.ratios[tool] == null) continue;
    if (model && !((a.models || {})[tool] || []).includes(model)) continue;
    const ratios = model ? [a.ratios[`${tool}@${model}`] ?? a.ratios[tool]] : Object.entries(a.ratios).filter(([k]) => k === tool || k.startsWith(tool + "@")).map(([, r]) => r);
    const est = refUsd * Math.min(...ratios.filter((r) => typeof r === "number" && r > 0));
    if (Number.isFinite(est) && est <= max) out.set(peerId, est);
  }
  return out;
}
/**
 * Launch L-19 (COD-31 agent-chain run): the book keeps an ask for up to 10 minutes, also from providers that went offline
 * (and a new node gets old asks in the starter's market snapshot). A cheaper expected acceptor that never answers keeps
 * cheaperPending() true, so every bid waited the full collect window (+6 s) while any such dead ask existed: ~12 s instead of
 * ~4 s per hop in an agent chain, and in a network with churn almost every bid would pay it. A peer that stayed silent on a
 * bid is not waited for again until it announces a newer ask (a live provider re-announces; a dead one does not).
 */
/** L-19: providers re-announce every max(10 s, min(240 s, 0.5 s x known providers)) (L-17); two intervals + 10 s of slack. */
export function askFreshMs(book) {
  return askFreshMsFor(book && book.asks ? book.asks.size : 0);
}
export function markSilent(silent, expect, pb, now = Date.now()) {
  const answered = new Set([...pb.accepts, ...pb.declines].map((x) => x.peerId));
  for (const peer of expect.keys()) if (!answered.has(peer)) silent.set(peer, now);
  for (const peer of answered) silent.delete(peer);
  if (silent.size > 5000) for (const k of silent.keys()) { silent.delete(k); if (silent.size <= 4000) break; }
}
export function dropSilent(silent, expect, book, now = Date.now(), freshMs = askFreshMs(book)) {
  // also: an ask not refreshed within two announce intervals is not waited for (it can still accept and be picked)
  for (const peer of [...expect.keys()]) { const at = silent.get(peer); const ts = book.asks.get(peer)?.ts || 0; if ((at && !(ts > at)) || now - ts > freshMs) expect.delete(peer); }
}
/** Peer-supplied labels (provider names): printable, one line, short. */
export function cleanLabel(v, max = 64) {
  if (v == null) return v;
  return [...String(v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("");
}

export class Buyer {
  /**
   * Addresses to put in a bid: if we depend on a relay and have no /p2p-circuit address yet, wait briefly for the
   * reservation first; then order relayed and public addresses ahead of private LAN / loopback ones before the
   * 8-address slice, so providers can always dial us back.
   */
  async bidSelfAddrs() {
    if (typeof this.p2p.waitForRelayAddr === "function") await this.p2p.waitForRelayAddr().catch(() => {});
    return orderBidAddrs(this.p2p.addrs()).slice(0, 8);
  }
  constructor({ p2p, wallet, chain, cfg, log = () => {}, pricing, relayer = null, prefsFile = null, maxResultBytes = null, disputableDefault = null, requireEncryption = process.env.COD_REQUIRE_ENCRYPTION !== "0", attestationVerifier = null, stateFile = null }) {
    Object.assign(this, { p2p, wallet, chain, cfg, log, pricing: pricing || loadPricing(), relayerPeer: relayer });
    // Lane N1 (C-05, V-05, C-17, W-03, V-02): disputes this buyer opened are driven to the end by disputeTick() (draws,
    // evidence, timeouts, auto-appeal), results are checked for finality on every configured RPC before a release, and
    // non-disputable results are audited. State (open disputes, audit stats) persists in stateFile.
    this.stateFile = stateFile;
    this.disputes = new Map(); // jobId -> { reason, objective, at, appealed, done }
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(stateFile, "utf8")).disputes || {})) this.disputes.set(k, v); } catch {}
    this.audit = new AuditBook({ file: stateFile });
    this.autoAppeal = String(process.env.COD_BUYER_AUTO_APPEAL || "objective"); // objective | always | off
    this.autoAppealMaxUsd = Number(process.env.COD_BUYER_AUTO_APPEAL_MAX_USD ?? 5);
    this.disputeLoop = process.env.COD_BUYER_DISPUTE_LOOP !== "0";
    this.silentPeers = new Map(); // L-19: peerId -> when it last ignored a bid it was expected to answer
    this.providerGasCache = new Map(); // wallet -> { ok, eth, at }
    this.failedProviders = new Map(); // wallet|peerId -> { until, reason }
    this.minProviderEth = ethers.parseEther(String(process.env.COD_MIN_PROVIDER_ETH || process.env.COD_MIN_ETH || (cfg && cfg.minEth) || "0.000005"));
    this.prefs = new QualityPrefs(prefsFile); // min quality score + personal blocklist
    this.maxResultBytes = resultLimit(maxResultBytes);
    // End-to-end encryption (docs/privacy.md): job arguments are encrypted to a single-use key the provider publishes in its
    // signed accept / quote, and the result comes back encrypted to a key derived from this wallet. With requireEncryption
    // (default) a provider that offers no job key (an older version) is NOT hired; requireEncryption:false (per job
    // `require_encryption: false`, or COD_REQUIRE_ENCRYPTION=0) explicitly allows the old plaintext protocol for those.
    this.requireEncryption = requireEncryption !== false;
    // confidential_only: hire only providers whose TEE attestation passes this verifier ({attestation, jobKey, peerId, wallet}) => {ok, reason}.
    // None is bundled (stub): without confidential-compute hardware and a vendor verifier, confidential_only jobs stay unfilled.
    this.attestationVerifier = attestationVerifier;
    // Jobs are disputable by default: only providers whose deposit covers the dispute requirement are hired
    // (JobEscrow refuses challenges on jobs to providers without one). disputable: false / COD_DISPUTABLE_DEFAULT=0
    // also hires unstaked providers, but such a job can never be challenged.
    this.disputableDefault = disputableDefault ?? process.env.COD_DISPUTABLE_DEFAULT !== "0";
    this.undisputableFallbackUsd = Number(process.env.COD_UNDISPUTABLE_FALLBACK_USD ?? 0.01); // launch L-12 (0 = never)
    // Launch X-4 (COD-31 agent chains): when this node is also a provider, a job it posts while serving one is a sub-job.
    // It inherits the chain id (root) and hop+1 from the served job (signed into the bid, so providers can refuse a loop or a
    // chain deeper than COD_MAX_HOP). With an explicit parent job (run_job parent_job_id) the sub-jobs of that job may lock at
    // most COD_SUBJOB_BUDGET_RATIO x its price in total (default 1: an injected or looping agent cannot spend more than the
    // job pays), and their escrow deadlines end 30 s before the parent's, so an inner job cannot outlive the outer one.
    this.chainCtx = () => [];
    this.maxHop = Math.max(1, Number(process.env.COD_MAX_HOP) || 10);
    this.subJobBudgetRatio = Number(process.env.COD_SUBJOB_BUDGET_RATIO ?? 1);
    this.subSpent = new Map(); // parent jobId -> USD locked by its sub-jobs
    this.ownRoots = new Map(); // chain id -> when this node last bid in it
    this.quality = new QualityBook(); // enabled in start() when the network has a ratings contract
    this.offers = new Map(); // peerId -> latest verified offer
    this.avail = new Map();
    this.availSeenAt = new Map(); // peerId -> local time the stored availability reading arrived
    this.offerUpdates = 0; // accepted offer announcements (updates), as opposed to distinct publishers
    // VC9Cool (BUG-010): peers that were connected and then disconnected; their last load reading is "last_seen", not live.
    // (Offers relayed through gossip from peers we never connected to directly are judged by age only.)
    this.lostPeers = new Set();
    try {
      p2p.node.addEventListener("peer:connect", (e) => this.lostPeers.delete(e.detail.toString()));
      p2p.node.addEventListener("peer:disconnect", (e) => this.lostPeers.add(e.detail.toString()));
    } catch {}
    this.sessions = new Map();
    this.jobs = new Map();
    // Fills on gossip only count toward prices once they match a real escrow on-chain.
    this.book = new MarketBook({ pricing: this.pricing, chainId: cfg.chainId, verifyFill: chainFillVerifier(() => contracts(this.cfg, this.chain), this.pricing) });
    this.pendingBids = new Map(); // bidId -> { accepts: [] }
  }
  async start() {
    this.signer = await this.wallet.signer(this.chain);
    this.p2p.enableRedial?.(); // a provider connection that drops is dialed again (backoff), not lost until a restart
    this.c = contracts(this.cfg, this.signer);
    this.gas = new GasRouter({ chain: this.chain, cfg: this.cfg, signer: this.signer, p2p: this.p2p, relayer: this.relayerPeer, log: this.log });
    if (this.c.ratings) this.quality = new QualityBook({ contract: this.c.ratings });
    const onOffer = (o, from) => {
      if (!o || o.peerId !== from || !verifyOfferSig(o) || Date.now() - o.ts > OFFER_FRESH_MS || o.chainId !== this.cfg.chainId) return;
      if (o.kind === "offer" || o.kind === "avail") o = cleanOffer(o); // audit t346 #11: signed, but the fields are peer-written
      if (!o) return;
      if (o.kind === "offer") {
        // oppo2357 (BUG-009): a replayed older snapshot must not overwrite a newer offer (it resurrected a removed model)
        const prev = this.offers.get(o.peerId);
        if (prev && Number(o.ts) < Number(prev.ts)) return;
        this.offers.set(o.peerId, { ...o, name: cleanLabel(o.name) }); // a peer-chosen name ends up in the agent's context
        this.offerUpdates++;
      }
      if (o.kind === "avail") {
        const prev = this.avail.get(o.peerId);
        if (prev && Number(o.ts) < Number(prev.ts)) return;
        this.avail.set(o.peerId, o);
        this.availSeenAt.set(o.peerId, Date.now());
      }
      if (o.kind === "prices" && this.offers.has(o.peerId)) Object.assign(this.offers.get(o.peerId).prices, o.prices);
    };
    for (const t of [TOPICS.offers, TOPICS.avail, TOPICS.prices]) this.p2p.subscribe(t, onOffer);
    this.p2p.subscribe(TOPICS.market, (m, from) => this.book.ingest(m, from));
    if (this.snapshot !== false) fetchMarketSnapshot(this.p2p, this.book).catch(() => {}); // best effort, background
    // Providers that accept one of our bids message us directly (signed by their wallet).
    if (!this.p2p.marketHandler) {
      this.p2p.marketHandler = true;
      await this.p2p.handle(PROTO.market, (acc, from) => this.onAccept(acc, from), { maxBytes: 256 * 1024 });
    }
    if (this.disputeLoop && !this.disputeTimer) {
      this.disputeTimer = setInterval(() => this.disputeTick().catch((e) => this.log("[buyer] disputes: " + (e.shortMessage || e.message))), Number(process.env.COD_DISPUTE_TICK_MS ?? 15000));
      this.disputeTimer.unref?.();
    }
    return { wallet: this.signer.address, peerId: this.p2p.peerId };
  }
  /** A provider's direct answer to one of our bids: a signed accept, or (issue #22) a signed "busy" decline. */
  onAccept(acc, from) {
    const pb = this.pendingBids.get(acc && acc.bidId);
    if (!pb || (acc.kind !== "accept" && acc.kind !== "decline") || acc.peerId !== from || !verifyOfferSig(acc) || acc.chainId !== this.cfg.chainId) return { ok: false };
    if (acc.kind === "decline") {
      // explicit "busy" from a provider that would have taken the bid: not a failure, a reason to wait and bid again
      // "daily_limit": the owner's daily job cap is spent; waiting won't help, but the buyer can say why nothing came back
      // "no_deposit" (launch L-12): would take it, but only as a non-disputable job (its dispute deposit is too small)
      if ((acc.reason === "busy" || acc.reason === "daily_limit" || acc.reason === "no_deposit" || acc.reason === "no_gas" || acc.reason === "below_gas_cost" || acc.reason === "loop" || acc.reason === "max_hop") && !(pb.declines || (pb.declines = [])).some((d) => d.peerId === acc.peerId)) pb.declines.push({ peerId: acc.peerId, wallet: acc.wallet, reason: acc.reason, running: Number(acc.running) || 0, held: Number(acc.held) || 0, max: Number(acc.max) || null });
      return { ok: true };
    }
    // R2-5: accepts are signed but peer ids are free. One accept per peer and at most 256 per bid; each one costs a registry
    // lookup when the bid closes.
    if (pb.accepts.some((x) => x.peerId === acc.peerId) || pb.accepts.length >= 256) return { ok: false };
    pb.accepts.push(acc);
    return { ok: true };
  }
  domain() {
    return { name: "CodJobEscrow", version: "1", chainId: this.cfg.chainId, verifyingContract: this.cfg.escrow };
  }
  /** verifyPeer with a cache: registered peers 60 s, unregistered 2 min, RPC errors 30 s (R2-5). */
  async verifyPeerCached(peerId) {
    this.peerCache = this.peerCache || new Map();
    const hit = this.peerCache.get(peerId);
    if (hit && Date.now() - hit.t < (hit.v ? 60e3 : hit.err ? 30e3 : 120e3)) return hit.v;
    let v = null, err = false;
    try { v = await this.verifyPeer(peerId); } catch { err = true; }
    if (this.peerCache.size > 10000) this.peerCache.clear();
    this.peerCache.set(peerId, { t: Date.now(), v, err });
    return v;
  }
  /** Sybil anchor: the peer must be registered on-chain (wallet <-> peer id) and active. */
  async verifyPeer(peerId) {
    const pidBytes = (await import("@libp2p/peer-id")).peerIdFromString(peerId).toMultihash().bytes;
    const wallet = await this.c.registry.walletForPeer(pidBytes);
    if (wallet === ethers.ZeroAddress) return null;
    const [active, p, score, rep] = await Promise.all([this.c.registry.isActive(wallet), this.c.registry.getProvider(wallet), this.c.reputation.score(wallet), this.c.reputation.reps(wallet)]);
    if (!active) return null;
    const quality = await this.quality.get(wallet).catch(() => null);
    const peerProven = this.c.registry.peerProven ? await this.c.registry.peerProven(ethers.keccak256(pidBytes)).catch(() => false) : false; // RT4-01
    return { wallet, peerProven, stake: p.stake, stakeUsd: usd(p.stake), trusted: p.stake > 0n, score: Number(score) / 10000, completed: Number(rep.completed), failed: Number(rep.failed), disputesLost: Number(rep.disputesLost), quality, blocked: this.prefs.blocked(wallet, peerId) };
  }
  /** Live dial addresses for a peer: offer addrs, open connections, then the peer store (incl. /p2p-circuit). */
  async livePeerAddrs(peerId, offer) {
    const addrs = [];
    const add = (a) => {
      const s = a && typeof a.toString === "function" ? a.toString() : String(a || "");
      if (s && !addrs.includes(s)) addrs.push(s);
    };
    for (const a of (offer && offer.addrs) || []) add(a);
    const node = this.p2p && this.p2p.node;
    if (!node) return addrs;
    let pid = peerId;
    try {
      pid = (await import("@libp2p/peer-id")).peerIdFromString(peerId);
    } catch {}
    try {
      for (const c of node.getConnections?.(pid) || []) add(c.remoteAddr);
    } catch {}
    try {
      const rec = await node.peerStore?.get?.(pid);
      for (const x of rec?.addresses || []) add(x.multiaddr);
    } catch {}
    return addrs;
  }
  /** Fresh, signature-verified gossip offer that matches the requested capability (discover fallback). */
  gossipOfferForDiscover(offer, capability, now = Date.now(), freshMs = OFFER_FRESH_MS) {
    if (!offer || typeof offer.peerId !== "string") return false;
    if (!verifyOfferSig(offer)) return false;
    if (offer.chainId != null && this.cfg && offer.chainId !== this.cfg.chainId) return false;
    const ts = Number(offer.ts);
    if (!Number.isFinite(ts) || now - ts > freshMs) return false;
    return offerMatchesCapability(offer, capability);
  }
  /** DHT provider records for a capability key (e.g. /cod/gpu/12gb, /cod/llm, /cod/host), merged with gossip offers. */
  async discover(capability, { timeoutMs = 8000, trustedOnly = false, offerFreshMs = OFFER_FRESH_MS } = {}) {
    let found = [];
    try {
      found = (await this.p2p.findProviders(capability, { timeoutMs })) || [];
    } catch {
      found = [];
    }
    const byPeer = new Map();
    for (const f of found) {
      if (!f || !f.peerId) continue;
      byPeer.set(f.peerId, { peerId: f.peerId, addrs: uniqAddrs(f.addrs), viaDht: true, viaGossip: false });
    }
    const now = Date.now();
    for (const offer of this.offers.values()) {
      if (!this.gossipOfferForDiscover(offer, capability, now, offerFreshMs)) continue;
      const live = await this.livePeerAddrs(offer.peerId, offer);
      const prev = byPeer.get(offer.peerId);
      if (prev) {
        prev.addrs = uniqAddrs([...prev.addrs, ...live]);
        prev.viaGossip = true;
      } else {
        byPeer.set(offer.peerId, { peerId: offer.peerId, addrs: live, viaDht: false, viaGossip: true });
      }
    }
    for (const f of byPeer.values()) {
      if (f.viaGossip) continue; // already merged live addrs above
      f.addrs = uniqAddrs([...f.addrs, ...(await this.livePeerAddrs(f.peerId, this.offers.get(f.peerId)))]);
    }
    const out = [];
    for (const f of byPeer.values()) {
      const chain = await this.verifyPeer(f.peerId);
      if (!chain) continue; // not registered / inactive: ignore (Sybil spam)
      if (trustedOnly && !chain.trusted) continue;
      const offer = this.offers.get(f.peerId);
      if (offer && offer.wallet && chain.wallet && offer.wallet.toLowerCase() !== chain.wallet.toLowerCase()) continue; // gossip lies about wallet
      const via = f.viaDht && (f.viaGossip || offer) ? "dht+gossip" : f.viaDht ? "dht" : "gossip";
      out.push({ peerId: f.peerId, addrs: f.addrs, ...chain, name: offer && offer.name, tools: offer && offer.tools, models: offer && offer.models, gpus: offer && offer.gpus, gpuClaim: offer ? gpuClaimCheck(offer) : undefined, hosting: offer && offer.hosting, available: this.avail.get(f.peerId) || null, load: this.loadState(f.peerId), via });
    }
    // not blocklisted first, then quality (buyer ratings), then reputation (completed / failed / disputes)
    return out.sort((a, b) => a.blocked - b.blocked || rankFactor(a.quality) - rankFactor(b.quality) || b.score - a.score || b.completed - a.completed);
  }
  /**
   * VC9Cool (BUG-010): availability state of a provider, so busyJobs 0 is never confused with "no reading yet" or a
   * stale reading from a provider that disconnected.
   *  - checking: an offer is known but no availability reading has arrived yet
   *  - live: a fresh availability reading from a currently connected provider
   *  - stale: the last reading is older than the freshness window, or the provider is no longer connected (last seen)
   *  - unknown: neither an offer nor an availability reading
   */
  loadState(peerId, now = Date.now()) {
    const a = this.avail.get(peerId);
    if (!a) return this.offers.has(peerId) ? { loadStatus: "checking", busyJobs: null, loadUpdatedAt: null, loadAgeMs: null } : { loadStatus: "unknown", busyJobs: null, loadUpdatedAt: null, loadAgeMs: null };
    const at = this.availSeenAt.get(peerId) ?? Number(a.ts);
    const age = Math.max(0, now - at);
    const connected = !this.lostPeers.has(peerId);
    const fresh = age <= AVAIL_FRESH_MS && connected;
    return {
      loadStatus: fresh ? "live" : "stale",
      ...(fresh ? {} : { loadNote: connected ? "last_seen" : "last_seen (provider disconnected)" }),
      busyJobs: fresh ? (a.busyJobs ?? null) : null,
      lastSeenBusyJobs: a.busyJobs ?? null,
      loadUpdatedAt: new Date(at).toISOString(),
      loadAgeMs: age,
    };
  }
  capabilityFor(tool, args = {}) {
    if (tool === "generate_image" || tool === "upscale_image" || tool === "remove_background") return "/cod/tool/" + tool;
    return "/cod/tool/" + tool;
  }
  /** Is this provider's TEE attestation present and accepted by the configured verifier? (stub: no verifier => never) */
  async checkAttestation(a) {
    if (!a || !a.attestation || typeof a.attestation !== "object") return { ok: false, reason: "the provider reports no TEE attestation" };
    if (!this.attestationVerifier) return { ok: false, reason: "no attestation verifier is configured (stub: needs confidential-compute hardware and a vendor verifier)" };
    try {
      const r = await this.attestationVerifier({ attestation: a.attestation, jobKey: a.jobKey, peerId: a.peerId, wallet: a.wallet });
      return r && r.ok === true ? { ok: true } : { ok: false, reason: (r && r.reason) || "the attestation verifier rejected it" };
    } catch (e) {
      return { ok: false, reason: "attestation check failed: " + String(e && e.message).slice(0, 80) };
    }
  }
  /** Sealed quote: only the public (priced) fields leave this node; the provider answers with its single-use job key. */
  async quoteSealed(peer, tool, ref, want = {}) {
    return this.p2p.request(peer.peerId, PROTO.job, { type: "quote", tool, price: publicArgs(tool, ref.args), ...(Object.keys(want).length ? { want } : {}) }, { addrs: peer.addrs });
  }
  async quote(peer, tool, args) {
    return this.p2p.request(peer.peerId, PROTO.job, { type: "quote", tool, args }, { addrs: peer.addrs });
  }
  // ------------------------------------------------------------ market
  marketQuote(tool, args, o) {
    return this.book.quote(tool, args, o);
  }
  /** market_stats plus, per provider asking, its quality score (buyer ratings) and ranking factor. */
  async marketStats(tool, o) {
    const stats = this.book.stats(tool, o);
    if (!this.quality.enabled) return stats;
    const model = o && o.model ? o.model : null;
    const live = tool ? this.book.asksFor(tool, { model }) : [...this.book.asks.entries()].map(([peerId, a]) => ({ ...a, peerId }));
    const qs = await this.quality.many(live.map((a) => a.wallet));
    const providers = live.map((a) => {
      const q = qs.get(String(a.wallet).toLowerCase()) || null;
      const askRatio = tool ? (a.ratio ?? (model && a.ratios[`${tool}@${model}`]) ?? a.ratios[tool]) : undefined;
      return { peerId: a.peerId, wallet: a.wallet, trusted: !!a.trusted, askRatio, quality: q, rankFactor: Math.round(rankFactor(q) * 1000) / 1000, blocked: this.prefs.blocked(a.wallet, a.peerId) };
    }).sort((x, y) => x.blocked - y.blocked || x.rankFactor - y.rankFactor);
    return { ...stats, quality: { prefs: this.prefs.get(), params: await this.quality.params().catch(() => null), providers } };
  }
  /** Quality preferences: min score (1-5, soft unless strict) and the personal blocklist. */
  qualityPrefs(update) {
    return update ? this.prefs.set(update) : this.prefs.get();
  }
  /**
   * Rate a job we paid for (1-5 stars). The ratings contract enforces: our wallet is the job's buyer,
   * the job is Paid, it was not rated yet, within the rating window, above the dust floor.
   */
  async rateJob(jobId, stars, note = "") {
    if (!this.c.ratings) throw Object.assign(new Error("this network has no ratings contract (chain.json: ratings)"), { code: "no_ratings" });
    const n = Number(stars);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw Object.assign(new Error("stars must be an integer 1-5"), { code: "bad_stars" });
    const j = await this.c.escrow.jobs(jobId);
    if (j.buyer.toLowerCase() !== this.signer.address.toLowerCase()) throw Object.assign(new Error("only the buyer who paid for this job can rate it"), { code: "not_buyer" });
    if (JOB_STATUS[Number(j.status)] !== "Paid") throw Object.assign(new Error(`job is ${JOB_STATUS[Number(j.status)]}; only Paid jobs can be rated`), { code: "not_paid" });
    if (Number(await this.c.ratings.ratingOf(jobId)) !== 0) throw Object.assign(new Error("this job was already rated"), { code: "already_rated" });
    const noteHash = note ? ethers.keccak256(ethers.toUtf8Bytes(String(note).slice(0, 2000))) : ethers.ZeroHash;
    const tx = await this.gas.rate(jobId, n, noteHash);
    const ev = (tx.logs || []).map((l) => { try { return this.c.ratings.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Rated");
    const quality = await this.quality.get(j.provider, { fresh: true }).catch(() => null);
    return { jobId: String(jobId), stars: n, provider: j.provider, paidUsd: usd(j.amount), weightUsd: ev ? usd(ev.args.weight) : null, counted: ev ? ev.args.weight > 0n : null, tx: tx.hash, relayed: !!tx.relayed, providerQuality: quality, note: ev && ev.args.weight === 0n ? "recorded, but not counted (your wallet is a registered provider, or you reached the per-provider weight cap)" : undefined };
  }
  /** Bid constraint -> args.model (exact) + want (family / minParamsB / minContext / quant / minResolution / lora). */
  modelRequest(tool, args = {}, want = {}) {
    assertLlmBudget(tool, args);
    if (!modelKind(tool)) return { args, want: {} };
    const w = normalizeWant(want);
    const a = { ...args };
    if (w.model && !a.model) a.model = w.model;
    if (a.model) w.model = a.model;
    return { args: a, want: w };
  }
  /** Check a provider's pinned job against what we asked for. Returns pinned {args, specHash, refUsd} or null. */
  /**
   * The provider only saw the bid's public parameters, so it signs those back (acc.price) instead of a spec
   * hash; we pin the full job locally and require that the provider priced exactly its public projection.
   */
  pinned(tool, ref, model, { price: priceClaimed = null, specHash: specHashClaimed = null, bundleModels = null } = {}, want) {
    // a direct quote (the provider saw the full args) names the spec hash; a market accept names the public price params
    const same = (pin) => (priceClaimed && typeof priceClaimed === "object" && tool !== "host" ? stableKey(priceClaimed) === stableKey(publicArgs(tool, pin.args)) : !!specHashClaimed && specHashClaimed === pin.specHash);
    if (tool === BUNDLE_TOOL) {
      let curRef = ref;
      if (Array.isArray(bundleModels) && Array.isArray(ref.args?.tasks) && bundleModels.length === ref.args.tasks.length) {
        const tasksPinned = ref.args.tasks.map((t, i) => (bundleModels[i] ? { tool: t.tool, args: { ...t.args, model: bundleModels[i] } } : t));
        curRef = reference(this.pricing, BUNDLE_TOOL, { v: 1, tasks: tasksPinned });
      }
      return same(curRef) ? { args: curRef.args, specHash: curRef.specHash, refUsd: curRef.refUsd, model: null, bundleModels: bundleModels || null } : null;
    }
    if (!modelKind(tool)) return same(ref) ? { args: ref.args, specHash: ref.specHash, refUsd: ref.refUsd, model: null } : null;
    if (!model || typeof model.id !== "string" || unmet(model, { ...want, ...(ref.args.model ? { model: ref.args.model } : {}) })) return null;
    const pin = reference(this.pricing, tool, { ...ref.args, model: model.id });
    return same(pin) ? { args: pin.args, specHash: pin.specHash, refUsd: pin.refUsd, model } : null;
  }
  /**
   * Post a bid and wait for providers whose ask <= our max price. Nothing is locked here.
   * Returns { bidId, accepts (verified, cheapest first), ref } or throws/returns unfilled.
   */
  async postBid(tool, args, { maxPriceUsd, ttlSec = 20, collectMs = 2000, trustedOnly = false, disputable = false, want = {}, meshWaitMs = 15000, exclude = null, prefs = null, requireEncryption = this.requireEncryption, confidentialOnly = false, chain = null, deadlineSec = null } = {}) {
    ({ args, want } = this.modelRequest(tool, args, want));
    this.silentPeers ||= new Map(); this.ownRoots ||= new Map(); // (tests build buyers without the constructor)
    const sub = chain || this.subJobContext(); // X-4: hop / chain id signed into the bid
    this.ownRoots.set(sub.root, Date.now()); // X-4: chains this node posted into (a provider here refuses to be hired back into them)
    for (const [k, t] of this.ownRoots) { if (this.ownRoots.size <= 2000 && Date.now() - t < 3600e3) break; this.ownRoots.delete(k); }
    const prefsUse = prefs || this.prefs; // a batch can carry its own quality preferences
    const excl = new Set([...(exclude || [])].map((x) => String(x).toLowerCase())); // wallets / peer ids this caller will not use (e.g. failed this piece)
    const isExcl = (wallet, peer) => excl.has(String(wallet || "").toLowerCase()) || excl.has(String(peer || "").toLowerCase());
    const ref = reference(this.pricing, tool, args);
    const max = maxPriceUsd ?? this.book.quote(tool, args, { trustedOnly }).bidUsd; // L-14: headroom over the cheapest ask
    const bidId = newBidId();
    const bid = await signOffer(this.signer, { v: 1, kind: "bid", bidId, peerId: this.p2p.peerId, wallet: this.signer.address, chainId: this.cfg.chainId, tool, ...(tool === "host" ? { args: ref.args, specHash: ref.specHash } : { price: publicArgs(tool, ref.args) }), ...(Object.keys(want).length ? { want } : {}), maxPriceUsd: max, trustedOnly, ...(disputable ? { disputable: true } : {}), ...(deadlineSec ? { deadlineSec } : {}), addrs: await this.bidSelfAddrs(), hop: sub.hop, root: sub.root, expiresAt: Date.now() + ttlSec * 1000, ts: Date.now() });
    const pb = { accepts: [], declines: [] };
    this.pendingBids.set(bidId, pb);
    this.book.ingest(bid, this.p2p.peerId);
    if (!(await (this.p2p.ensureTopicPeers || this.p2p.waitForTopicPeers).call(this.p2p, TOPICS.market, meshWaitMs))) this.log("[buyer] no market peers seen yet (still joining the network); bidding anyway");
    await this.paceBid(); // L-22
    await this.p2p.publish(TOPICS.market, bid);
    this.log(`[buyer] bid ${bidId} ${tool} max $${max} (ref $${ref.refUsd})`);
    const expect = expectedAcceptors(this.book, tool, ref.refUsd, max, { trustedOnly: trustedOnly || disputable, model: ref.args.model || null, self: this.p2p.peerId });
    // quality-adjusted expectations: skip blocklisted asks, scale the rest by their ranking factor
    const askWallet = (peer) => this.book.asks.get(peer)?.wallet;
    await this.quality.many([...expect.keys()].map(askWallet)).catch(() => {});
    for (const [peer, est] of expect) {
      if (prefsUse.blocked(askWallet(peer), peer) || isExcl(askWallet(peer), peer) || this.providerCooldown(askWallet(peer), peer)) expect.delete(peer);
      else expect.set(peer, est * rankFactor(this.quality.cached(askWallet(peer))));
    }
    dropSilent(this.silentPeers, expect, this.book); // L-19: don't wait for peers that ignored the last bid and have not announced since
    const cheaperPending = (acc) => {
      const best = Math.min(...acc.filter((x) => !prefsUse.blocked(x.wallet, x.peerId) && !isExcl(x.wallet, x.peerId)).map((x) => (validPrice(x.priceUsd) ? x.priceUsd * rankFactor(this.quality.cached(x.wallet)) : Infinity)));
      const seen = new Set([...acc, ...(pb.declines || [])].map((x) => x.peerId));
      for (const [peer, est] of expect) if (!seen.has(peer) && est < best * 0.999) return true;
      return false;
    };
    const allDeclined = () => expect.size > 0 && [...expect.keys()].every((peer) => pb.declines.some((d) => d.peerId === peer));
    await collectAccepts(pb, { collectMs: Math.min(collectMs, ttlSec * 1000), maxMs: Math.min(ttlSec * 1000, collectMs + 6000), cheaperPending, allDeclined });
    this.pendingBids.delete(bidId);
    markSilent(this.silentPeers, expect, pb);
    const ok = [];
    const excluded = [];
    // R2-5: peers we know (an ask in the book, or verified recently) are checked first; unknown peers that turn out to be
    // unregistered cost one RPC each, so at most 32 such failures per bid (sybil accepts cannot stall the bid or burn RPC quota).
    this.peerCache = this.peerCache || new Map();
    const known = (a) => expect.has(a.peerId) || !!this.peerCache.get(a.peerId)?.v;
    let unknownFails = 0;
    for (const a of [...pb.accepts].sort((x, y) => known(y) - known(x))) {
      if (!known(a) && unknownFails >= 32) break;
      if (isExcl(a.wallet, a.peerId)) {
        excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: "excluded (failed earlier for this piece)" });
        continue;
      }
      const pin = this.pinned(tool, ref, a.model, { price: a.price, specHash: a.specHash, bundleModels: a.bundleModels }, want); // exact model pinned in the spec + meets our constraint
      if (!pin || !validPrice(a.priceUsd) || !(a.priceUsd <= max) || a.wallet.toLowerCase() === this.signer.address.toLowerCase()) continue;
      const wasKnown = known(a);
      const cool = this.providerCooldown(a.wallet, a.peerId);
      if (cool) {
        excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: `provider in cooldown after recent failure (${cool})` });
        continue;
      }
      const chain = await this.verifyPeerCached(a.peerId);
      if (!chain || chain.wallet.toLowerCase() !== a.wallet.toLowerCase()) { if (!wasKnown) unknownFails++; continue; } // unregistered / lying
      if (!(await this.providerHasGas(a.wallet))) {
        excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: "no_gas: provider wallet has insufficient ETH to commit results on-chain" });
        if (!pb.declines.some((d) => d.peerId === a.peerId)) pb.declines.push({ peerId: a.peerId, wallet: a.wallet, reason: "no_gas", running: 0, held: 0, max: null });
        continue;
      }
      if (trustedOnly && !chain.trusted) continue;
      if (disputable && !(await this.canDispute(chain, a.priceUsd, tool))) {
        // name the actual cause: a missing verifier is not fixed by re-bidding non-disputable on the provider's behalf
        const depOk = await this.disputeDepositOk(chain, a.priceUsd).catch(() => false);
        excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: depOk ? "not disputable: no eligible verifier for this job type" : "not disputable: no dispute deposit (unstaked or too small for this price)" });
        continue;
      }
      if (tool === "llm_chat" && S.isLlmV11(args)) {
        const offer = this.offers && this.offers.get(a.peerId);
        const proto = a.llmProto || (offer && offer.llmProto);
        if (proto !== "1.1") {
          excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: "provider does not support llm_chat v1.1 (tools/streaming)" });
          continue;
        }
      }
      if ((requireEncryption || confidentialOnly) && tool !== "host" && !SEAL.isPubHex(a.jobKey)) {
        excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: "provider offers no encrypted jobs (older version); you require encryption (pass require_encryption: false to allow plaintext)" });
        continue;
      }
      if (confidentialOnly) {
        const att = await this.checkAttestation(a);
        if (!att.ok) {
          excluded.push({ peerId: a.peerId, wallet: a.wallet, reason: "confidential_only: " + att.reason });
          continue;
        }
      }
      ok.push({ ...a, chain, pin, signed: a });
    }
    // best quality-adjusted price (buyer ratings), then reputation; blocklist / strict minimum drop offers
    const { ranked, dropped } = rankAccepts(ok, { qualityOf: (w) => this.quality.cached(w), prefs: prefsUse, penaltyOf: (w) => this.audit.penalty(w) });
    return { bidId, bid, ref, maxPriceUsd: max, accepts: ranked, dropped: [...dropped, ...excluded], declines: pb.declines };
  }
  /** Would a job at `priceUsd` to this provider be disputable? Mirrors JobEscrow.disputeStakeFor (deposit >= max(min, verifier fee)). */
  /**
   * Would a job at `priceUsd` to this provider be challengeable? Its deposit must cover the dispute
   * requirement and (outside audit #9) a verifier other than the two parties must exist for the job's
   * capability, else a challenge would be refused and the "disputable" job could never be disputed.
   */
  /**
   * E-1: the most USDC this buyer signs for a relayer's fee on one gasless request: the router's cap
   * (COD_MAX_RELAY_FEE_USDC), but never more than the wallet holds beyond the amount itself. 0 when it pays its own gas.
   */
  async relayFeeMax(amount) {
    if (!this.gas || typeof this.gas.gasless !== "function" || !(await this.gas.gasless())) return 0n;
    const cap = BigInt(this.gas.maxRelayFee ?? 0n);
    if (cap === 0n) return 0n;
    if (!this.c || !this.c.usdc) return cap;
    const bal = BigInt(await this.c.usdc.balanceOf(this.signer.address).catch(() => 0n));
    const room = bal > BigInt(amount) ? bal - BigInt(amount) : 0n;
    return cap < room ? cap : room;
  }
  /** Does this provider's free dispute deposit cover a disputable job at `priceUsd` (verifier availability aside)? */
  async disputeDepositOk(chain, priceUsd) {
    if (!chain || chain.stake == null) return false;
    const minAmt = await this.c.escrow.minDisputableAmount?.().catch(() => 0n);
    if (minAmt && units(priceUsd) < BigInt(minAmt)) return false; // SWEEP: dust jobs are never disputable
    const need = await this.c.escrow.disputeStakeFor(this.signer.address, units(priceUsd)).catch(() => null);
    if (need == null) return chain.stake > 0n;
    const free = chain.wallet && this.c.registry && this.c.registry.freeStake ? await this.c.registry.freeStake(chain.wallet).catch(() => null) : null;
    return (free ?? BigInt(chain.stake)) >= need;
  }
  async canDispute(chain, priceUsd, tool = null) {
    if (!chain || chain.stake == null) return false;
    const minAmt = await this.c.escrow.minDisputableAmount?.().catch(() => 0n);
    if (minAmt && units(priceUsd) < BigInt(minAmt)) return false; // SWEEP: dust jobs are never disputable
    const need = await this.c.escrow.disputeStakeFor(this.signer.address, units(priceUsd)).catch(() => null);
    if (need == null) return chain.stake > 0n; // escrow without the rule (pre-2026-12-03 deployment)
    // The provider's FREE stake counts: each open disputable job locks its deposit (external review F-1).
    const free = chain.wallet && this.c.registry && this.c.registry.freeStake ? await this.c.registry.freeStake(chain.wallet).catch(() => null) : null;
    if ((free ?? BigInt(chain.stake)) < need) return false;
    if (!tool || !chain.wallet) return true;
    const ok = await this.c.escrow.verifierAvailable(capBitForJob(tool, null), this.signer.address, chain.wallet).catch((e) => (/verifierAvailable|no matching|could not decode|missing revert/i.test(String(e && e.message)) ? null : false));
    return ok !== false; // null: escrow deployed before the view existed
  }
  async closeBid(bidId, reason) {
    const m = await signOffer(this.signer, { v: 1, kind: "cancel", bidId, reason, peerId: this.p2p.peerId, wallet: this.signer.address, chainId: this.cfg.chainId, ts: Date.now() });
    this.book.ingest(m, this.p2p.peerId);
    await this.p2p.publish(TOPICS.market, m).catch(() => {});
  }
  /**
   * Gossip a fill. Jobs carry the provider-signed accept (its priced public parameters) so every peer can
   * recompute the reference price and check it against the escrow; never the job args (outside audit #7/#8).
   * Hosting fills carry the session spec (machine size, not private), checked against the session's specHash.
   */
  async publishFill(bidId, tool, priceUsd, provider, jobId, { model = null, accept = null, spec = null } = {}) {
    const m = await signOffer(this.signer, { v: 1, kind: "fill", bidId, tool, ...(model ? { model } : {}), ...(tool === "host" ? { args: spec } : { accept }), priceUsd, provider, jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, chainId: this.cfg.chainId, ts: Date.now() });
    this.book.ingest(m, this.p2p.peerId, { trusted: true }); // our own fill: we just created the escrow
    await this.p2p.publish(TOPICS.market, m).catch(() => {});
  }
  /**
   * The escrow pulls USDC with transferFrom, which only fails with a bare "transferFrom failed". Check the
   * wallet's USDC balance (and, once approved, the escrow allowance) first and say what is actually wrong.
   */
  /**
   * Before bidding: refuse when the wallet cannot pay even the cheapest legal ask (providers may not ask below 0.1x the
   * list price), instead of bidding, waiting for accepts and only then failing to lock. A wallet that can pay some
   * asks but less than `max` bids no more than it holds, so no provider accepts a price we could not lock.
   * Balance unknown (no RPC answer) = no change.
   */
  async fundsForBid(tool, args, max) {
    const me = this.signer && this.signer.address;
    if (!me || !(max > 0)) return max;
    const have = await Promise.resolve().then(() => this.c.usdc.balanceOf(me)).catch(() => null);
    if (have == null) return max;
    let floor = 0;
    try {
      floor = reference(this.pricing, tool, args).refUsd * 0.1;
    } catch {}
    const floorUnits = floor > 0 ? units(floor) : 1n;
    if (have < floorUnits) throw Object.assign(new Error(`insufficient USDC: wallet ${me} holds $${usd(have)} and the cheapest possible ${tool} job needs about $${usd(floorUnits)}; add USDC to the wallet (nothing was bid or locked)`), { code: "insufficient_usdc", haveUsd: usd(have), needUsd: usd(floorUnits) });
    return have < units(max) ? Math.max(Number(usd(have)), Number(usd(floorUnits))) : max;
  }
  async assertFunds(amount, what = "job", { allowance = false } = {}) {
    const me = this.signer.address;
    const have = await Promise.resolve().then(() => this.c.usdc.balanceOf(me)).catch(() => null);
    if (have != null && have < amount) throw Object.assign(new Error(`insufficient USDC: wallet ${me} holds $${usd(have)} and this ${what} needs $${usd(amount)}; add USDC to the wallet (nothing was locked)`), { code: "insufficient_usdc", haveUsd: usd(have), needUsd: usd(amount) });
    if (allowance) {
      const al = await Promise.resolve().then(() => this.c.usdc.allowance(me, this.cfg.escrow)).catch(() => null);
      if (al != null && al < amount) throw Object.assign(new Error(`insufficient USDC allowance: the escrow may spend $${usd(al)} of your USDC and this ${what} needs $${usd(amount)} (raise the allowance cap with set_spend_caps); nothing was locked`), { code: "insufficient_usdc_allowance", allowanceUsd: usd(al), needUsd: usd(amount) });
    }
  }
  /**
   * True when this wallet pays gas itself, or can fall back to self-pay if a relayer is missing.
   * Gasless + 0 ETH stays permit-only; gasless + any ETH may send createJob / openSession directly.
   */
  async maySelfPayGas() {
    if (!this.gas || typeof this.gas.gasless !== "function" || !(await this.gas.gasless())) return true;
    if (!this.chain || typeof this.chain.getBalance !== "function" || !this.signer) return false;
    const bal = BigInt(await this.chain.getBalance(this.signer.address).catch(() => 0n));
    return bal > 0n;
  }
  /**
   * Launch L-12 small-job rule: a dispute costs at least the minimum challenge bond, so a job no bigger than
   * undisputableFallbackUsd may be bought non-disputable from a provider without a dispute deposit.
   * "Small" is judged on the job itself (its reference price, or the price a provider quoted), not only on the bid
   * ceiling: a caller that passes a generous max_price_usd (the OpenClaw proxy passes its per-request cap) used to
   * push a sub-cent job over the threshold, so the fallback never ran and zero-stake providers left it unfilled.
   */
  smallJobForUndisputableFallback(tool, args, max, priceUsd = null) {
    const lim = Number(this.undisputableFallbackUsd);
    if (!(lim > 0)) return false;
    if (Number(max) <= lim) return true;
    if (priceUsd != null && Number(priceUsd) > 0 && Number(priceUsd) <= lim) return true;
    try {
      const ref = reference(this.pricing, tool, args).refUsd;
      if (Number(ref) > 0 && Number(ref) <= lim) return true;
    } catch {}
    return false;
  }
  unfilled(b, tool, args, trustedOnly) {
    const out = this._unfilled(b, tool, args, trustedOnly);
    if (b.declines && b.declines.length && !out.declines) return { ...out, declines: b.declines };
    return out;
  }
  _unfilled(b, tool, args, trustedOnly) {
    const dropped = b.dropped && b.dropped.length ? b.dropped : undefined;
    if (!dropped && b.declines && b.declines.length && b.declines.every((d) => d.reason === "daily_limit")) {
      return { status: "unfilled", dailyLimit: true, bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: `every provider that would take the job has reached its daily job limit (${b.declines.length} answered); try again tomorrow or with another provider; nothing was locked`, declines: b.declines, suggestion: this.book.quote(tool, args, { trustedOnly }) };
    }
    if (!dropped && b.declines && b.declines.length && b.declines.every((d) => d.reason === "no_deposit")) {
      return { status: "unfilled", noDeposit: true, bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: `${b.declines.length} provider(s) would take the job, but only as non-disputable (no dispute deposit). Pass disputable: false to hire one (the job then cannot be challenged); nothing was locked`, declines: b.declines, suggestion: this.book.quote(tool, args, { trustedOnly }) };
    }
    if (!dropped && b.declines && b.declines.length && b.declines.every((d) => d.reason === "busy")) {
      const q = b.declines.map((d) => `${String(d.peerId).slice(-6)}: ${d.running} running${d.held ? ` + ${d.held} held` : ""} of ${d.max ?? "?"}`).join("; ");
      return { status: "unfilled", busy: true, bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: `every provider that would take the job is busy (${q}); nothing was locked`, declines: b.declines, suggestion: this.book.quote(tool, args, { trustedOnly }) };
    }
    if (!dropped && b.declines && b.declines.length && b.declines.every((d) => d.reason === "below_gas_cost")) {
      return { status: "unfilled", bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: "below_gas_cost", declines: b.declines, note: "Providers declined because the payout after the tip is less than the gas needed to commit the result; nothing was locked.", suggestion: this.book.quote(tool, args, { trustedOnly }) };
    }
    if (!dropped && b.declines && b.declines.length) {
      const counts = {};
      for (const d of b.declines) counts[d.reason || "unknown"] = (counts[d.reason || "unknown"] || 0) + 1;
      const summary = Object.entries(counts).map(([reason, n]) => `${n} ${reason}`).join(", ");
      return { status: "unfilled", busy: b.declines.some((d) => d.reason === "busy"), bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: `providers declined the job (${summary}); nothing was locked`, declines: b.declines, suggestion: this.book.quote(tool, args, { trustedOnly }) };
    }
    return { status: "unfilled", bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: dropped ? `every provider that accepted was excluded (${dropped.map((d) => d.reason).join("; ")}); nothing was locked` : `no ${trustedOnly ? "trusted (staked) " : ""}provider accepted $${b.maxPriceUsd} before the bid expired; nothing was locked`, dropped, suggestion: this.book.quote(tool, args, { trustedOnly }) };
  }
  /**
   * Full job through the market: bid -> accepts -> lock escrow at the best accepted price ->
   * run -> verify hash -> release (or challenge). With `peer`, skip the market and take that
   * provider's ask directly.
   */
  /**
   * Launch L-22 (COD-31 swarm, 25 parallel pieces): providers take at most 10 bids per bidding peer in a burst, then 1/s
   * (bid-griefing limit), and drop the rest in silence. A 25-way fan-out sent 25 bids at once; every provider took the same
   * first ~10, so 11 of 25 pieces came back unfilled after the full collect window. The buyer now paces its own bids to that
   * budget (burst COD_BID_BURST=8, then COD_BID_RATE=1 per second): the burst waits a little and every piece gets accepts.
   */
  async paceBid() {
    const burst = Number(process.env.COD_BID_BURST || 8), rate = Number(process.env.COD_BID_RATE || 1);
    if (!(burst > 0 && rate > 0)) return;
    const now = Date.now();
    const b = (this._bidBucket ||= { tokens: burst, t: now, queue: Promise.resolve() });
    const turn = b.queue.then(async () => {
      for (;;) {
        const t = Date.now();
        b.tokens = Math.min(burst, b.tokens + ((t - b.t) / 1000) * rate); b.t = t;
        if (b.tokens >= 1) { b.tokens -= 1; return; }
        await sleep(Math.ceil(((1 - b.tokens) / rate) * 1000));
      }
    });
    b.queue = turn.catch(() => {});
    await turn;
  }
  /** X-4: the agent-chain position of a job posted now: { hop, root, parent } (parent = served job, explicit or inferred). */
  subJobContext(parent = null) {
    let serving = [];
    try { serving = (this.chainCtx && this.chainCtx()) || []; } catch { serving = []; }
    let par = null;
    if (parent != null && parent !== "") {
      par = serving.find((x) => String(x.jobId) === String(parent));
      if (!par) throw Object.assign(new Error(`parent_job_id ${parent} is not a job this node is serving right now`), { code: "bad_parent" });
      par = { ...par, explicit: true };
    } else if (serving.length) par = serving.reduce((a, b) => (b.hop > a.hop ? b : a));
    const hop = par ? par.hop + 1 : 1;
    this.maxHop ||= 10;
    if (hop > this.maxHop) throw Object.assign(new Error(`agent-chain depth limit: this would be hop ${hop}, more than COD_MAX_HOP=${this.maxHop} (a job inside a job inside a job...). Refusing to post it.`), { code: "max_hop" });
    return { hop, root: par ? par.root || jobRoot(par.jobId) : ethers.hexlify(ethers.randomBytes(8)).slice(2), parent: par };
  }
  /** X-4: did this node post into chain `root` recently (COD_LOOP_WINDOW_SEC, default 1800)? */
  inChain(root) { const t = root && this.ownRoots && this.ownRoots.get(root); return !!t && Date.now() - t < Number(process.env.COD_LOOP_WINDOW_SEC || 1800) * 1000; }
  /** X-4: explicit parent: sub-job budget and deadline budget. Returns the deadlineSec to use. */
  async subJobBudget(par, max, deadlineSec) {
    if (!par || !par.explicit) return deadlineSec;
    this.subSpent ||= new Map();
    const spent = this.subSpent.get(par.jobId) || 0;
    const cap = par.priceUsd * this.subJobBudgetRatio;
    if (spent + max > cap + 1e-9) throw Object.assign(new Error(`sub-job budget: job #${par.jobId} pays $${par.priceUsd}; its sub-jobs may lock at most $${+cap.toFixed(6)} (COD_SUBJOB_BUDGET_RATIO=${this.subJobBudgetRatio}), $${+spent.toFixed(6)} already locked, this one needs up to $${max}`), { code: "sub_job_budget" });
    const left = Number(par.deadline) - (await chainNow(this.chain)) - 30;
    if (left < JOB_DEADLINE_MIN_SEC) throw Object.assign(new Error(`deadline budget: job #${par.jobId} expires in ${left + 30}s; a sub-job needs at least ${JOB_DEADLINE_MIN_SEC}s and must end before it`), { code: "deadline_budget" });
    this.subSpent.set(par.jobId, spent + max);
    if (this.subSpent.size > 1000) for (const k of this.subSpent.keys()) { this.subSpent.delete(k); if (this.subSpent.size <= 800) break; }
    return Math.min(deadlineSec || 600, left);
  }
  /**
   * Launch L-21 (COD-31 swarm): K parallel run_job calls from one buyer each ranked the same accepts and all picked the
   * cheapest provider (5 pieces -> 2 providers, 3 on one; Jain fairness 0.39), so a fan-out ran serially on one GPU.
   * Without a caller pick (run_batch has its own), prefer the best-ranked accept this buyer is not already running a job
   * with; every accept is within the buyer's max price. COD_SPREAD_PICKS=0 turns it off.
   */
  /**
   * COD-198: automatic retry on another provider. A funded job that stalls (no progress heartbeat for ~45 s on a
   * streamed llm_chat), is not delivered, or ends with no result committed is posted again, excluding the provider(s)
   * that failed it. Default 2 retries; opts.retries or COD_JOB_RETRIES sets the count, 0 disables.
   * The failed escrow cannot be refunded early: it stays Funded until its deadline and is then refunded by the usual
   * refund / auto-refund sweep (it is kept in `retries`). If that provider commits a result after the retry was posted,
   * the original job follows the normal rules (Committed, then paid at release or finalize, or challenged): the buyer
   * can then have paid for both jobs. Only jobs still Funded with nothing committed are retried.
   */
  /** Live/known providers advertising bundle capability (bundleProto). */
  bundleCapableProviders() {
    const out = new Map();
    for (const [peerId, o] of (this.offers || new Map())) {
      if (o && o.bundleProto) out.set(peerId, { peerId, wallet: o.wallet, bundleProto: o.bundleProto, bundleMaxTasks: o.bundleMaxTasks || maxBundleTasks() });
    }
    for (const [peerId, a] of (this.book?.asks || new Map())) {
      if (a && a.bundleProto && !out.has(peerId)) out.set(peerId, { peerId, wallet: a.wallet, bundleProto: a.bundleProto, bundleMaxTasks: a.bundleMaxTasks || maxBundleTasks() });
    }
    return [...out.values()].filter((p) => !this.providerCooldown(p.wallet, p.peerId));
  }
  /**
   * Run multiple small tasks as ONE escrowed bundle job (all-or-nothing payout, one commit gas).
   * - Checks bundle economics against commit gas (and refills from opts.reserveTasks if provided).
   * - Uses runJob("bundle", ...) so providerHasGas, cooldown, and automatic requeue on task failure/expiry apply.
   * - Falls back to per-piece BatchRunner (opts.batchRunner) when no bundle-capable provider is available.
   */
  async runBundle(tasks, opts = {}) {
    const {
      maxPriceUsd = null,
      fallback = true,
      batchRunner = null,
      reserveTasks = [],
      commitCost: commitCostOpt = null,
      maxTasks = maxBundleTasks(),
      maxJobUsd = MAX_BUNDLE_JOB_USD,
      checkOffers = true,
      waitMs = 20000,
      ...jobOpts
    } = opts;
    let normTasks = normalizeBundleTasks(tasks, this.pricing, { maxTasks });
    const normReserve = Array.isArray(reserveTasks) && reserveTasks.length
      ? normalizeBundleTasks(reserveTasks, this.pricing, { maxTasks })
      : [];

    // Estimate commit gas cost when gas-cost checks apply (or caller passed an explicit commitCost)
    let cost = commitCostOpt;
    if (!cost && this.gas && gasCostCheckEnabled(this.cfg)) {
      cost = await commitCost(this.gas).catch(() => null);
    }

    // Price each task individually (6-decimal rounding) and check net-of-gas / refill if needed
    const priceTask = (t) => reference(this.pricing, t.tool, t.args).refUsd;
    const pricedBundle = normTasks.map((t) => ({ ...t, priceUsd: priceTask(t) }));
    const pricedReserve = normReserve.map((t) => ({ ...t, priceUsd: priceTask(t) }));
    const check = recheckOrRefillBundle(pricedBundle, pricedReserve, { commitCost: cost, maxTasks, maxJobUsd });
    if (check.status === "rejected") {
      return {
        status: "rejected",
        mode: "bundle",
        reason: check.reason,
        economics: check.economics,
        lockedUsd: 0,
        note: check.reason === "below_gas_cost"
          ? "Bundle net payout after the 2% tip is below estimated commit gas; add more tasks or raise task prices."
          : `Bundle rejected: ${check.reason}`,
      };
    }
    normTasks = check.tasks.map(({ tool, args }) => ({ tool, args }));
    const expectedSpecHash = bundleSpecHash(normTasks);
    const budget = maxPriceUsd != null ? Number(maxPriceUsd) : check.economics.grossUsd;

    const runFallback = async (why) => {
      if (!fallback || !batchRunner) {
        return { status: "unfilled", mode: "bundle", reason: why, lockedUsd: 0, economics: check.economics };
      }
      const st = batchRunner.start({
        pieces: normTasks.map((t) => ({ tool: t.tool, args: t.args })),
        budget_usd: Math.max(budget, check.economics.grossUsd * 1.25),
        trusted_only: jobOpts.trustedOnly,
        disputable: jobOpts.disputable,
        deadline_sec: jobOpts.deadlineSec,
        release: jobOpts.release,
      });
      if (waitMs > 0) await batchRunner.wait(st.batchId, waitMs);
      const rec = batchRunner.get(st.batchId);
      return { status: "fallback", mode: "batch", fallbackReason: why, batchId: st.batchId, batch: rec, economics: check.economics };
    };

    // If we already know the network's offers/asks and none support bundles, fall back immediately
    const hasKnownPeers = ((this.offers && this.offers.size > 0) || (this.book && this.book.asks && this.book.asks.size > 0));
    if (checkOffers && !jobOpts.peer && hasKnownPeers && this.bundleCapableProviders().length === 0) {
      return runFallback("no_bundle_providers");
    }

    const res = await this.runJob(BUNDLE_TOOL, { v: 1, tasks: normTasks }, {
      ...jobOpts,
      ...(maxPriceUsd != null ? { maxPriceUsd } : {}),
    });

    if (res && res.status === "unfilled" && res.reason !== "below_gas_cost") {
      return runFallback(res.reason || "unfilled");
    }
    if (!res || !res.result) return { ...res, mode: "bundle", economics: check.economics };

    const env = verifyBundleEnvelope(expectedSpecHash, normTasks.length, res.result);
    if (!env.ok) {
      throw Object.assign(new Error(`bundle result verification failed: ${env.reason}`), { code: "bad_bundle_result", jobId: res.jobId });
    }
    return {
      ...res,
      mode: "bundle",
      specHash: expectedSpecHash,
      taskCount: normTasks.length,
      results: res.result.results,
      digest: res.result.digest,
      refilled: check.refilled,
      economics: check.economics,
    };
  }

  /** Check whether a provider wallet has enough ETH to commit a result on-chain (cached 60s; fails open on RPC error or stub chains). */
  async providerHasGas(wallet) {
    if (!wallet || process.env.COD_CHECK_PROVIDER_GAS === "0") return true;
    if (!this.chain || typeof this.chain.getBalance !== "function") return true;
    const key = String(wallet).toLowerCase();
    const ttlMs = Number(process.env.COD_PROVIDER_GAS_CACHE_MS) > 0 ? Number(process.env.COD_PROVIDER_GAS_CACHE_MS) : 60_000;
    this.providerGasCache ||= new Map();
    const now = Date.now();
    const hit = this.providerGasCache.get(key);
    if (hit && now - hit.at < ttlMs) return hit.ok;
    const minEth = this.minProviderEth ?? ethers.parseEther(String(process.env.COD_MIN_PROVIDER_ETH || process.env.COD_MIN_ETH || "0.000005"));
    try {
      const bal = await this.chain.getBalance(wallet);
      const ok = BigInt(bal) >= minEth;
      this.providerGasCache.set(key, { ok, eth: bal, at: now });
      if (this.providerGasCache.size > 500) {
        for (const [k, v] of this.providerGasCache) { if (now - v.at >= ttlMs || this.providerGasCache.size > 400) this.providerGasCache.delete(k); else break; }
      }
      if (!ok) this.log(`[buyer] skipping provider ${String(wallet).slice(0, 10)}…: wallet has ${ethers.formatEther(bal)} ETH (< ${ethers.formatEther(minEth)} ETH needed for commit gas)`);
      return ok;
    } catch {
      return true; // transient RPC failure: fail open
    }
  }
  /** Put a provider that failed to deliver/commit in temporary cooldown so subsequent jobs route elsewhere. */
  markProviderFailed(wallet, peerId, reason) {
    const cooldownMs = Number(process.env.COD_PROVIDER_COOLDOWN_MS) >= 0 ? Number(process.env.COD_PROVIDER_COOLDOWN_MS) : 300_000;
    if (cooldownMs <= 0) return;
    this.failedProviders ||= new Map();
    const until = Date.now() + cooldownMs;
    const entry = { until, reason: String(reason || "failed") };
    for (const k of [wallet, peerId]) if (k) this.failedProviders.set(String(k).toLowerCase(), entry);
    if (this.failedProviders.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.failedProviders) { if (v.until <= now || this.failedProviders.size > 400) this.failedProviders.delete(k); else break; }
    }
  }
  /** Active cooldown reason for a provider, or null. */
  providerCooldown(wallet, peerId) {
    if (!this.failedProviders || !this.failedProviders.size) return null;
    const now = Date.now();
    for (const k of [wallet, peerId]) {
      if (!k) continue;
      const key = String(k).toLowerCase();
      const hit = this.failedProviders.get(key);
      if (hit) {
        if (hit.until > now) return hit.reason;
        this.failedProviders.delete(key);
      }
    }
    return null;
  }
  async runJob(tool, args, opts = {}) {
    const raw = opts.retries ?? process.env.COD_JOB_RETRIES;
    let max = raw == null || raw === "" ? 2 : Math.floor(Number(raw));
    if (!Number.isFinite(max) || max < 0) max = 2;
    max = Math.min(max, 6);
    if (opts.peer || max === 0 || tool === "host") return this._runJobSpread(tool, args, opts);
    const rawDl = opts.requeueDeadlineMs ?? process.env.COD_REQUEUE_DEADLINE_MS;
    const dlMs = rawDl != null && rawDl !== "" && Number(rawDl) > 0 ? Number(rawDl) : 180_000;
    const capDl = opts.deadlineSec && Number(opts.deadlineSec) > 0 ? Math.min(dlMs, Number(opts.deadlineSec) * 1000) : dlMs;
    const requeueUntil = Date.now() + capDl;
    const rawBackoff = opts.backoffMs ?? process.env.COD_REQUEUE_BACKOFF_MS;
    const backoffBaseMs = rawBackoff != null && rawBackoff !== "" && Number(rawBackoff) >= 0 ? Number(rawBackoff) : 1000;
    const exclude = [...(opts.exclude || [])];
    const retries = [];
    const RETRYABLE_ERR_CODES = new Set(["provider_busy", "provider_unreachable", "provider_refused", "no_gas", "timeout"]);
    const finalizeOut = (out) => {
      if (!retries.length || !out || typeof out !== "object") return out;
      const retryNote = `requeued ${retries.length} time(s) on another provider; each earlier funded job stays in escrow until its deadline and is refunded then (automatically where auto-refund is on) unless that provider commits a result late, in which case the normal payment / dispute rules apply to it`;
      if (out.status === "unfilled") {
        // Issue #9 (#62): do not hide earlier funded failure(s) behind "nothing was locked"
        const lockedUsd = Math.round(retries.reduce((s, r) => s + (Number(r.priceUsd) || 0), 0) * 1e6) / 1e6;
        const origSummary = retries.map((r) => `job #${r.jobId} (${r.provider ? String(r.provider).slice(0, 10) + "…" : "unknown"}: ${r.reason})`).join("; ");
        return {
          ...out,
          lockedUsd: lockedUsd || out.lockedUsd || 0,
          reason: `earlier attempt(s) failed [${origSummary}] and requeue found no other available provider (${String(out.reason || "unfilled").replace(/;?s*nothing was locked.?/gi, "")})`,
          retries,
          retryNote,
        };
      }
      return { ...out, retries, retryNote };
    };
    for (let attempt = 0; ; attempt++) {
      const left = max - attempt;
      // Revocable per-attempt onDelta wrapper (Issue #9 8232183125): a late chunk from a stalled attempt can never mix into a retry
      let attemptActive = true;
      const attemptOnDelta = typeof opts.onDelta === "function" ? (d) => { if (attemptActive) opts.onDelta(d); } : opts.onDelta;
      const attemptOnProgress = typeof opts.onProgress === "function" ? (p) => { if (attemptActive) opts.onProgress(p); } : opts.onProgress;
      let out = null;
      let thrown = null;
      try {
        out = await this._runJobSpread(tool, args, { ...opts, onDelta: attemptOnDelta, onProgress: attemptOnProgress, exclude: [...exclude], abortOnStall: left > 0 });
      } catch (e) {
        thrown = e;
      } finally {
        attemptActive = false;
      }
      const canRetry = typeof opts.canRetry === "function" ? Boolean(opts.canRetry()) : true;
      const timeRemaining = requeueUntil - Date.now();
      if (thrown) {
        const code = thrown && thrown.code;
        if (left <= 0 || !canRetry || timeRemaining <= 0 || !RETRYABLE_ERR_CODES.has(code)) throw thrown;
        const why = String(thrown.message || code);
        this.log(`[buyer] attempt ${attempt + 1} failed (${code}: ${why.slice(0, 120)}); requeuing on another provider (${left} retr${left === 1 ? "y" : "ies"} left)`);
        opts.onUpdate?.({ status: "Retrying", reason: why, retries: retries.length + 1 });
        const delay = backoffBaseMs > 0 ? Math.min(timeRemaining, Math.min(15_000, backoffBaseMs * (2 ** attempt)) + Math.floor(Math.random() * Math.min(500, backoffBaseMs))) : 0;
        if (delay > 0) await sleep(delay);
        continue;
      }
      const why = left > 0 && canRetry && timeRemaining > 0 && out && out.jobId ? await this.retryReason(out) : null;
      if (!why) return finalizeOut(out);
      const rec = this.jobs && this.jobs.get(out.jobId);
      const peer = (rec && rec.peer) || {};
      for (const x of [peer.peerId, peer.wallet]) if (x) exclude.push(String(x));
      this.markProviderFailed(peer.wallet, peer.peerId, why);
      retries.push({ jobId: String(out.jobId), status: out.status, reason: why, provider: peer.wallet || peer.peerId || null, priceUsd: out.priceUsd ?? (out.market && out.market.filledUsd) ?? null, deadline: out.deadline ?? null, refund: "not refundable before its deadline; refunded at the deadline (call job_refund / refund after it, or let auto-refund do it)" });
      this.log(`[buyer] job #${out.jobId} ${why}; requeuing on another provider (${left} retr${left === 1 ? "y" : "ies"} left). The original escrow is refunded at its deadline.`);
      opts.onUpdate?.({ status: "Retrying", retryOf: String(out.jobId), reason: why, retries: retries.length });
      const delay = backoffBaseMs > 0 ? Math.min(timeRemaining, Math.min(15_000, backoffBaseMs * (2 ** attempt)) + Math.floor(Math.random() * Math.min(500, backoffBaseMs))) : 0;
      if (delay > 0) await sleep(delay);
    }
  }
  /** Why a finished attempt should be retried elsewhere, or null. Only a job still Funded with nothing committed. */
  async retryReason(out) {
    if (!out || typeof out !== "object" || out.verified || out.result !== undefined) return null;
    if (out.status !== "Funded" && out.status !== "Stalled") return null;
    const j = await this.c.escrow.jobs(out.jobId).catch(() => null);
    if (!j || JOB_STATUS[Number(j.status)] !== "Funded" || (j.resultHash && j.resultHash !== ethers.ZeroHash)) return null;
    return out.status === "Stalled" ? "stalled (no progress heartbeat from the provider)" : "provider did not deliver and committed no result";
  }
  async _runJobSpread(tool, args, opts = {}) {
    if (opts.pick || process.env.COD_SPREAD_PICKS === "0") return this._runJob(tool, args, opts);
    this.activeWith ||= new Map();
    const held = [];
    const pick = (left) => {
      const load = (x) => this.activeWith.get(String(x.wallet || "").toLowerCase()) || 0;
      let best = left[0];
      for (const x of left) if (load(x) < load(best)) best = x;
      const w = String(best.wallet || "").toLowerCase();
      this.activeWith.set(w, load(best) + 1);
      held.push(w);
      return best;
    };
    try {
      return await this._runJob(tool, args, { ...opts, pick });
    } finally {
      for (const w of held) { const n = (this.activeWith.get(w) || 1) - 1; if (n > 0) this.activeWith.set(w, n); else this.activeWith.delete(w); }
    }
  }
  async _runJob(tool, args, { capability, peer, maxPriceUsd, release = true, asyncRelease = false, onReleaseError = null, onDelta = null, onProgress = null, stallTimeoutMs = null, trustedOnly = false, disputable = this.disputableDefault, ttlSec, collectMs, want = {}, onUpdate, maxResultBytes, exclude = null, pick = null, deadlineSec = null, prefs = null, busyWaitMs = BUSY_WAIT_MS, requireEncryption = this.requireEncryption, confidentialOnly = false, private: isPrivate = false, parent = null, abortOnStall = false } = {}) {
    if (confidentialOnly) requireEncryption = true; // a TEE job is meaningless without encrypted arguments
    const resultMax = resultLimit(maxResultBytes, this.maxResultBytes);
    ({ args, want } = this.modelRequest(tool, args, want));
    const sub = this.subJobContext(parent); // X-4: throws max_hop / bad_parent before anything is posted or locked
    if (sub.parent?.explicit) deadlineSec = await this.subJobBudget(sub.parent, maxPriceUsd ?? this.book.quote(tool, args, { trustedOnly }).bidUsd, deadlineSec);
    if (!peer) {
      let max = maxPriceUsd ?? this.book.quote(tool, args, { trustedOnly }).bidUsd; // L-14: headroom over the cheapest ask
      max = await this.fundsForBid(tool, args, max); // issue #24: an empty wallet is refused here, before any bid goes out
      this.wallet.authorizeSpend(max); // don't bid more than the owner lets us pay
      let b = await this.postBid(tool, args, { maxPriceUsd: max, trustedOnly, chain: sub, disputable, ttlSec, collectMs, want, exclude, prefs, requireEncryption, confidentialOnly, deadlineSec });
      onUpdate?.({ bidId: b.bidId, status: "bidding" });
      // Everyone who would take the job answered "busy" (issue #22): wait with backoff and bid again, within the same budget
      // as the busy retry below, instead of reporting an unexplained "no accept in time".
      for (let wait = 0, until = Date.now() + busyWaitMs; !b.accepts.length && b.declines && b.declines.some((d) => d.reason === "busy") && Date.now() < until; wait++) {
        this.log(`[buyer] ${b.declines.filter((d) => d.reason === "busy").length} provider(s) answered busy (${b.declines.filter((d) => d.reason === "busy").map((d) => `${d.running} running/${d.held} held of ${d.max}`).join("; ")}); nothing was locked; waiting to bid again`);
        await this.closeBid(b.bidId, "expired");
        await sleep(Math.min(until - Date.now(), 1500 + 1000 * wait + Math.floor(Math.random() * 800)));
        b = await this.postBid(tool, args, { maxPriceUsd: max, trustedOnly, chain: sub, disputable, ttlSec, collectMs, want, exclude, prefs, requireEncryption, confidentialOnly, deadlineSec });
        onUpdate?.({ bidId: b.bidId, status: "bidding" });
      }
      // Launch L-12: providers without a dispute deposit (every new gasless provider) used to ignore a disputable bid in silence,
      // so with any verifier on the network a default run_job found nobody. They now answer "no_deposit". Below the
      // minimum challenge bond a dispute costs more than the job, so such a job is re-bid once as non-disputable.
      const noDep = !b.accepts.length && disputable && b.declines ? b.declines.filter((d) => d.reason === "no_deposit").length : 0;
      // A zero-stake provider that predates the signed "no_deposit" decline still accepts; postBid then drops that accept
      // as "not disputable: no dispute deposit". Count those too, or the fallback never sees them.
      const noDepDropped = !b.accepts.length && disputable && Array.isArray(b.dropped) ? b.dropped.filter((d) => /no dispute deposit/.test(String(d && d.reason || ""))).length : 0;
      if ((noDep || noDepDropped) && this.smallJobForUndisputableFallback(tool, args, max)) {
        this.log(`[buyer] ${noDep + noDepDropped} provider(s) would take this $${max} job only as non-disputable (no dispute deposit); a dispute would cost more than the job, re-bidding as non-disputable`);
        await this.closeBid(b.bidId, "expired");
        disputable = false;
        b = await this.postBid(tool, args, { maxPriceUsd: max, trustedOnly, chain: sub, disputable, ttlSec, collectMs, want, exclude, prefs, requireEncryption, confidentialOnly, deadlineSec });
        onUpdate?.({ bidId: b.bidId, status: "bidding" });
      }
      if (!b.accepts.length) {
        await this.closeBid(b.bidId, "expired");
        const out = this.unfilled(b, tool, args, trustedOnly);
        onUpdate?.(out);
        return out;
      }
      // pick (sync, so concurrent callers cannot choose before the caller has recorded the choice): batch spreading
      const failed = new Set();
      const tried = [];
      const deadlineAt = Date.now() + busyWaitMs;
      let a, res, round = 0;
      for (;;) {
        const left = b.accepts.filter((x) => !failed.has(x.peerId));
        a = left.length ? (pick ? pick(left) : left[0]) : null;
        if (!a) {
          if (!tried.length) break; // pick refused every accept
          // everyone who accepted is busy / unreachable right now: back off, then ask again until the wait budget is spent
          if (!tried.some((t) => t.code === "provider_busy") || Date.now() >= deadlineAt) break;
          await sleep(Math.min(deadlineAt - Date.now(), 1500 + 1000 * round++ + Math.floor(Math.random() * 800)));
          failed.clear();
          continue;
        }
        const offerForPeer = this.offers && this.offers.get(a.peerId);
        const q = { tool, args: a.pin.args, model: a.pin.model, priceUsd: a.priceUsd, priceUnits: units(a.priceUsd).toString(), wallet: a.wallet, specHash: a.pin.specHash, deadlineSec: deadlineSec || 600, bidId: b.bidId, referenceUsd: a.pin.refUsd, maxResultBytes: resultMax, jobKey: SEAL.isPubHex(a.jobKey) ? a.jobKey : undefined, requireEncryption, llmProto: a.llmProto || (offerForPeer && offerForPeer.llmProto) || null, llmStream: Boolean(a.llmStream || (offerForPeer && offerForPeer.llmStream)), ...(isPrivate ? { private: true } : {}) };
        const notify = (info) => onUpdate?.({ bidId: b.bidId, ...info });
        try {
          res = await this.payAndRun({ peerId: a.peerId, addrs: a.addrs, wallet: a.wallet }, q, { release, asyncRelease, onReleaseError, onDelta, onProgress, stallTimeoutMs, onUpdate: notify, disputable, abortOnStall });
          break;
        } catch (e) {
          if (!["provider_busy", "provider_unreachable", "provider_refused"].includes(e && e.code)) throw e;
          this.log(`[buyer] ${e.message}; trying the next provider`);
          failed.add(a.peerId);
          tried.push({ peerId: a.peerId, wallet: a.wallet, reason: e.message, code: e.code });
          a = null;
        }
      }
      if (!res) {
        await this.closeBid(b.bidId, "expired");
        const busy = tried.filter((t) => t.code === "provider_busy").length;
        const out = tried.length
          ? { status: "unfilled", ...(b.declines?.length ? { declines: b.declines } : {}), bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, lockedUsd: 0, reason: `${busy ? "every provider that accepted is busy" : "no provider that accepted could take the job"} (${[...new Set(tried.map((t) => String(t.reason).replace(/;?\s*nothing was locked\.?/gi, "")))].slice(0, 4).join("; ")}); nothing was locked, retry shortly`, busy: busy > 0 || undefined, dropped: tried.map((t) => ({ peerId: t.peerId, wallet: t.wallet, reason: t.reason })), suggestion: this.book.quote(tool, args, { trustedOnly }) }
          : { ...this.unfilled({ ...b, dropped: [...(b.dropped || []), ...b.accepts.map((x) => ({ peerId: x.peerId, wallet: x.wallet, reason: "not usable for this piece" }))] }, tool, args, trustedOnly) };
        onUpdate?.(out);
        return out;
      }
      if (res.jobId) await this.publishFill(b.bidId, tool, a.priceUsd, a.wallet, res.jobId, { model: a.pin.model && a.pin.model.id, accept: a.signed });
      const out = { ...res, ...(b.declines?.length ? { declines: b.declines } : {}), market: { bidId: b.bidId, maxPriceUsd: b.maxPriceUsd, filledUsd: a.priceUsd, referenceUsd: a.pin.refUsd, want: Object.keys(want).length ? want : undefined, accepts: b.accepts.map((x) => ({ peerId: x.peerId, priceUsd: x.priceUsd, effectiveUsd: Math.round(x.effectiveUsd * 1e6) / 1e6, quality: x.quality ? x.quality.stars : null, ratings: x.quality ? x.quality.ratings : 0, meetsMin: x.meetsMin, model: x.pin.model ? x.pin.model.id : undefined, trusted: x.chain.trusted, score: x.chain.score })), dropped: b.dropped && b.dropped.length ? b.dropped : undefined, busySkipped: tried.length ? tried.map((t) => ({ peerId: t.peerId, reason: t.reason })) : undefined } };
      onUpdate?.(out);
      return out;
    }
    const cands = [peer];
    if (!cands.length) throw Object.assign(new Error(`No registered provider found for ${capability || tool}`), { code: "no_providers" });
    const errors = [];
    for (const p of cands) {
      if (p.wallet && p.wallet.toLowerCase() === this.signer.address.toLowerCase()) continue; // don't buy from yourself
      let q;
      const ref = reference(this.pricing, tool, args); // normalize once (fixes the seed) so the quote can be checked
      let sealedQuote = false;
      try {
        if (tool !== "host") {
          // sealed quote first: the prompt/args never leave this node until the job key is known
          q = await this.quoteSealed(p, tool, ref, want).catch((e) => {
            if (requireEncryption) throw e;
            return null;
          });
          sealedQuote = !!(q && SEAL.isPubHex(q.jobKey));
          if (q && !sealedQuote) q = null; // an older provider answered the legacy shape
          if (!q && requireEncryption) throw Object.assign(new Error("provider offers no encrypted jobs (older version); you require encryption (pass require_encryption: false to allow plaintext)"), { code: "no_encryption" });
        }
        if (!q) q = await this.quote(p, tool, ref.args);
      } catch (e) {
        errors.push(`${p.peerId.slice(-6)}: ${e.message}`);
        continue;
      }
      if (q.wallet.toLowerCase() !== p.wallet.toLowerCase()) continue;
      if (maxPriceUsd != null && q.priceUsd > maxPriceUsd) continue;
      if (confidentialOnly) {
        const att = await this.checkAttestation({ ...q, peerId: p.peerId });
        if (!att.ok) {
          errors.push(`${p.peerId.slice(-6)}: confidential_only: ${att.reason}`);
          continue;
        }
      }
      if (tool === "llm_chat" && S.isLlmV11(args)) {
        const offer = this.offers && this.offers.get(p.peerId);
        const proto = q.llmProto || (offer && offer.llmProto);
        if (proto !== "1.1") {
          errors.push(`${p.peerId.slice(-6)}: provider does not support llm_chat v1.1 (tools)`);
          continue;
        }
      }
      const pin = this.pinned(tool, ref, q.model, sealedQuote ? { price: q.price, bundleModels: q.bundleModels } : { specHash: q.specHash, bundleModels: q.bundleModels }, want); // same job (only the model pinned) + constraint met
      if (sealedQuote && pin) q = { ...q, args: pin.args, specHash: pin.specHash }; // we pinned the full job locally; the provider only saw the public fields
      const expectedHash = q.tool === BUNDLE_TOOL ? bundleSpecHash(q.args.tasks) : specHash({ tool: q.tool, args: q.args });
      if (!pin || q.tool !== tool || q.specHash !== expectedHash) {
        errors.push(`${p.peerId.slice(-6)}: quote does not match the request${modelKind(tool) ? " / model constraint" : ""}`);
        continue;
      }
      if (this.prefs.blocked(p.wallet, p.peerId)) {
        errors.push(`${p.peerId.slice(-6)}: on your blocklist`);
        continue;
      }
      const directChain = disputable ? await this.verifyPeer(p.peerId).catch(() => null) : null;
      if (disputable && !(await this.canDispute(directChain, q.priceUsd, tool))) {
        // Direct-peer jobs (sticky host routing in the OpenClaw proxy) never post a bid, so the L-12 re-bid cannot run
        // here: a small job to a zero-stake provider is hired non-disputable on this first attempt instead.
        // only when the deposit is the problem: a missing verifier keeps the explicit refusal
        if (!(await this.disputeDepositOk(directChain, q.priceUsd).catch(() => false)) && this.smallJobForUndisputableFallback(tool, args, maxPriceUsd ?? q.priceUsd, q.priceUsd)) {
          this.log(`[buyer] provider ${p.peerId.slice(-6)} would take this $${q.priceUsd} job only as non-disputable (no dispute deposit); a dispute would cost more than the job, hiring it non-disputable`);
          disputable = false;
        } else {
          errors.push(`${p.peerId.slice(-6)}: no dispute deposit (pass disputable: false to hire it anyway; the job could not be challenged)`);
          continue;
        }
      }
      if (!(await this.providerHasGas(p.wallet))) {
        errors.push(`${p.peerId.slice(-6)}: no_gas: provider wallet has insufficient ETH to commit results on-chain`);
        continue;
      }
      const offerDirect = this.offers && this.offers.get(p.peerId);
      return this.payAndRun(p, { ...q, ...(deadlineSec ? { deadlineSec } : {}), maxResultBytes: resultMax, jobKey: sealedQuote ? q.jobKey : undefined, requireEncryption, llmProto: q.llmProto || (offerDirect && offerDirect.llmProto) || null, llmStream: Boolean(q.llmStream || (offerDirect && offerDirect.llmStream)), ...(isPrivate ? { private: true } : {}) }, { release, asyncRelease, onReleaseError, onDelta, onProgress, stallTimeoutMs, onUpdate, disputable });
    }
    throw Object.assign(new Error("No provider accepted: " + errors.join("; ")), { code: "no_providers" });
  }
  /**
   * Ask the provider to hold a capacity slot for this job BEFORE any USDC is locked. A provider accepts many
   * bids at once, so an accept is not a promise of capacity: with a busy provider the job used to be funded and
   * then refused ("not accepting: busy"), leaving the escrow Funded until the deadline. Providers that predate
   * the hold ("unknown request") are used as before. Throws code provider_busy / provider_unreachable.
   */
  async reserveCapacity(p, q) {
    if (q.tool === "host") return;
    try {
      // a direct quote (no accepted bid) proves its wallet with a signed hold_auth, else the provider holds no slot (R1-1)
      const auth = q.bidId ? undefined : await signOffer(this.signer, { v: 1, kind: "hold_auth", jobId: String(q.specHash).toLowerCase(), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
      await this.p2p.request(p.peerId, PROTO.job, { type: "reserve", tool: q.tool, specHash: q.specHash, bidId: q.bidId || undefined, ...(!q.bidId && q.priceUsd != null ? { priceUsd: q.priceUsd } : {}), ...(auth ? { auth } : {}), ...(q.tool === "llm_chat" && q.args ? (SEAL.isPubHex(q.jobKey) ? { sealedArgs: SEAL.seal({ args: q.args }, q.jobKey, SEAL.reserveAad(q.tool, q.specHash)) } : { args: q.args }) : {}) }, { addrs: p.addrs, timeoutMs: 20000 });
    } catch (e) {
      const m = String(e && e.message);
      if (/unknown request/i.test(m)) return;
      if (/not accepting|busy/i.test(m)) throw Object.assign(new Error(`provider ${String(p.peerId).slice(-8)} is busy (${m.replace(/^.*?not accepting:\s*/i, "").slice(0, 80)}); nothing was locked`), { code: "provider_busy", cause: e });
      if (e && e.remote) throw Object.assign(new Error(`provider ${String(p.peerId).slice(-8)} refused the job before payment: ${m.slice(0, 160)}; nothing was locked`), { code: "provider_refused", cause: e });
      throw Object.assign(new Error(`provider ${String(p.peerId).slice(-8)} is unreachable: ${m.slice(0, 120)}; nothing was locked`), { code: "provider_unreachable", cause: e });
    }
  }
  /** Ask the provider to refund a funded job we will not run (signed cancel_auth; the provider refunds if it pays its own gas). */
  async cancelUnrun(p, jobId) {
    const auth = await signOffer(this.signer, { v: 1, kind: "cancel_auth", jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
    return this.p2p.request(p.peerId, PROTO.job, { type: "cancel", jobId: String(jobId), auth }, { addrs: p.addrs, timeoutMs: 15000 });
  }
  async payAndRun(p, q, { release = true, asyncRelease = false, onReleaseError = null, onDelta = null, onProgress = null, stallTimeoutMs = null, onUpdate, disputable = false, abortOnStall = false } = {}) {
    const done = (out) => {
      onUpdate?.(out);
      return out;
    };
    // The amount locked is derived from the price we check against the caps, never from a
    // provider-supplied priceUnits/deadline (a quote could otherwise say $0.01 and lock $5 for a month).
    if (!validPrice(q.priceUsd)) throw Object.assign(new Error(`invalid quote price ${String(q.priceUsd)}`), { code: "bad_quote" });
    const amount = units(q.priceUsd);
    if (amount <= 0n) throw Object.assign(new Error("quote price rounds to 0 USDC"), { code: "bad_quote" });
    if (q.tool !== "host" && q.requireEncryption !== false && !SEAL.isPubHex(q.jobKey)) throw Object.assign(new Error("provider offered no job key: refusing to send the job in plaintext (require_encryption)"), { code: "provider_refused" });
    const priceUsd = usd(amount);
    const deadlineSec = Math.min(JOB_DEADLINE_MAX_SEC, Math.max(JOB_DEADLINE_MIN_SEC, Number.isFinite(Number(q.deadlineSec)) ? Math.floor(Number(q.deadlineSec)) : 600));
    await this.reserveCapacity(p, q); // issue #19: a busy provider refuses HERE (nothing locked), not after the escrow is Funded
    // E-1: a relayed job may also pay the relayer up to the buyer-signed maxRelayFee in USDC; it counts against the caps.
    const relayMax = await this.relayFeeMax(amount);
    const hold = this.wallet.reserveSpend(usd(amount + relayMax)); // client-side owner caps, reserved so parallel jobs can't race past them
    let tx, now, jobReq;
    try {
      await this.assertFunds(amount + relayMax, "job"); // a clear "insufficient USDC" instead of the contract's bare "transferFrom failed"
      // Gasless uses an exact-amount permit, but a wallet with any ETH can fall back to self-pay
      // (relayOrSelf / createJob) and then needs the ERC-20 allowance. Approve whenever self-pay is possible.
      if (await this.maySelfPayGas()) {
        await this.wallet.ensureAllowance(this.chain, this.cfg, priceUsd);
        await this.assertFunds(amount, "job", { allowance: true });
      }
      const chainTs = await chainNow(this.chain);
      // L-25: start from max(chain, wall clock); never more than JOB_DEADLINE_MAX_SEC past chain time (funds back within the hour)
      now = Math.min(deadlineBase(chainTs) + deadlineSec, chainTs + JOB_DEADLINE_MAX_SEC) - deadlineSec;
      // audit #3: a buyer that asked for dispute protection signs requireDisputable; the escrow reverts instead of downgrading
      jobReq = { provider: q.wallet, amount, deadline: now + deadlineSec, specHash: q.specHash, capBit: capBitForJob(q.tool, q.args), requireDisputable: !!disputable, maxRelayFee: relayMax };
      tx = await this.gas.createJob(jobReq).catch(async (e) => {
      const why = await this.c.escrow.createJob.staticCall(jobReq.provider, jobReq.amount, jobReq.deadline, jobReq.specHash, jobReq.capBit, jobReq.requireDisputable).then(() => "simulates fine now").catch((x) => x.shortMessage || x.reason || x.message);
      if (/would not be disputable/.test(String(why))) throw Object.assign(new Error(`escrow refused: the job would not be disputable now (provider deposit or verifier pool short); nothing was locked`), { code: "not_disputable", cause: e });
      const al = await this.c.usdc.allowance(this.signer.address, this.cfg.escrow);
      throw Object.assign(new Error(`escrow lock failed: ${why}; allowance $${usd(al)}, chain time ${await chainNow(this.chain)}, deadline ${jobReq.deadline}`), { cause: e });
      });
    } catch (e) {
      hold.cancel();
      this.p2p.request(p.peerId, PROTO.job, { type: "unreserve", specHash: q.specHash, bidId: q.bidId || undefined }, { addrs: p.addrs, timeoutMs: 5000 }).catch(() => {}); // give the slot back
      throw e;
    }
    const rc = tx;
    const ev = rc.logs.map((l) => { try { return this.c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated");
    if (!ev || ev.args.amount !== amount || ev.args.provider.toLowerCase() !== q.wallet.toLowerCase() || ev.args.specHash !== q.specHash) {
      hold.commit(); // something was sent; count it
      throw new Error("escrow receipt does not show the job we asked for");
    }
    const jobId = ev.args.id.toString();
    hold.commit();
    const dEv = rc.logs.map((l) => { try { return this.c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobDisputable");
    q = { ...q, disputable: dEv ? !!dEv.args.disputable : null };
    // Audit #3 (node side): the escrow still creates the job when, at that moment, the provider's free deposit or the verifier
    // pool cannot back a dispute (the pre-bid check can race a deposit withdrawal / verifier exit). A buyer that asked for a
    // disputable job never sends the job in that case: it asks the provider to refund now and otherwise reclaims the escrow
    // after the deadline (`refund`). An older escrow without the event is asked directly.
    if (disputable && q.disputable !== true) {
      const onChain = q.disputable === false ? false : await this.c.escrow.disputable(jobId).catch(() => null);
      if (onChain !== true) {
        this.jobs.set(jobId, { peer: p, quote: q, aborted: "not_disputable", deadline: now + deadlineSec });
        const cancel = await this.cancelUnrun(p, jobId).catch((e) => ({ ok: false, error: String(e && e.message).slice(0, 160) }));
        const msg = `job #${jobId} was created WITHOUT dispute protection (${onChain === false ? "JobDisputable(false)" : "disputability unknown"}: the provider's free deposit or the eligible verifiers fell short when the escrow was funded). The job was NOT sent. ${cancel && cancel.refunding ? "The provider was asked to refund the escrow now; if it does not, " : ""}$${priceUsd} can be reclaimed with refund(${jobId}) after the deadline (${new Date((now + deadlineSec) * 1000).toISOString()}).`;
        this.log(`[buyer] ${msg}`);
        const out = { jobId, status: "Aborted", reason: "not_disputable", disputable: false, refundAfter: now + deadlineSec, providerRefund: !!(cancel && cancel.refunding), createTx: tx.hash || null };
        onUpdate?.(out);
        throw Object.assign(new Error(msg), { code: "not_disputable", jobId, refundAfter: now + deadlineSec });
      }
      q = { ...q, disputable: true };
    }
    // Audit #4 (disclosure): a disputable job bought gaslessly can only be challenged from a wallet that holds ETH.
    let disputeNeedsEth = null;
    if (q.disputable === true && (await this.gas.gasless().catch(() => false))) {
      const g = await this.challengeEthCheck().catch(() => null);
      if (g && !g.ok) {
        disputeNeedsEth = `to challenge job #${jobId} this wallet needs ~${ethers.formatEther(g.needWei)} ETH for gas (it has ${ethers.formatEther(g.balanceWei)}); disputes are not gasless`;
        this.log(`[buyer] note: ${disputeNeedsEth}`);
      }
    }
    if (disputeNeedsEth) q = { ...q, disputeNeedsEth };
    this.jobs.set(jobId, { peer: p, quote: q });
    this.log(`[buyer] locked $${priceUsd} in escrow job #${jobId} for ${p.peerId.slice(-8)}`);
    onUpdate?.({ jobId, bidId: q.bidId, status: "Funded", peer: { peerId: p.peerId, addrs: p.addrs, wallet: p.wallet || q.wallet }, quote: { tool: q.tool, args: q.args, model: q.model || null, priceUsd, wallet: q.wallet, specHash: q.specHash, bidId: q.bidId || null, maxResultBytes: q.maxResultBytes, jobKey: q.jobKey, requireEncryption: q.requireEncryption, private: q.private }, deadline: now + deadlineSec, createTx: tx.hash || null });
    const out = await this.deliver(p, q, jobId, { release, asyncRelease, onReleaseError, onDelta, onProgress, stallTimeoutMs, onUpdate, deadline: now + deadlineSec, createTx: tx.hash || null, abortOnStall });
    return out && typeof out === "object" && q.disputable != null ? { ...out, disputable: q.disputable, ...(q.disputeNeedsEth ? { disputeNeedsEth: q.disputeNeedsEth } : {}) } : out;
  }
  /**
   * Everything after the escrow is funded: run on the provider (or, with resume, pick up a job whose run was
   * started before this process restarted), verify the result hash against the on-chain commitment, check the
   * receipt and the result, then release (or challenge). Shared by payAndRun and the batch resume path.
   */
  async deliver(p, q, jobId, { release = true, asyncRelease = false, onReleaseError = null, onDelta = null, onProgress = null, stallTimeoutMs = null, onUpdate, deadline, resume = false, createTx = null, abortOnStall = false } = {}) {
    const done = (out) => {
      onUpdate?.(out);
      return out;
    };
    const priceUsd = usd(units(q.priceUsd));
    let res;
    try {
      // run_auth proves to the provider that this peer controls the escrow's buyer wallet (no result theft by a stranger).
      const auth = await signOffer(this.signer, { v: 1, kind: "run_auth", jobId, peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
      let runReq;
      if (SEAL.isPubHex(q.jobKey) && q.tool !== "host") {
        const rk = await this.resultKey(jobId); // the provider encrypts the result to this key; only this wallet can re-derive it
        runReq = { type: "run", jobId, tool: q.tool, specHash: q.specHash, bidId: q.bidId, auth, ...(q.private ? { private: true } : {}), sealed: SEAL.seal({ args: q.args, resultKey: rk.pub }, q.jobKey, SEAL.argsAad(q.tool, q.specHash)) };
      } else if (q.tool !== "host" && q.requireEncryption !== false) {
        throw Object.assign(new Error("no job key for this job (the quote predates encryption or the provider restarted): not sending it in plaintext"), { noKey: true, notDelivered: true });
      } else runReq = { type: "run", jobId, tool: q.tool, args: q.args, bidId: q.bidId, auth, ...(q.private ? { private: true } : {}) };
      const rpcTimeoutMs = Number.isFinite(Number(deadline)) && Number(deadline) > 0
        ? Math.max(300000, Math.min(3600000, (Number(deadline) - Math.floor(Date.now() / 1000) + 30) * 1000))
        : 300000;
      const canStream = (typeof onDelta === "function" || typeof onProgress === "function") && q.tool === "llm_chat" && typeof this.p2p.requestStream === "function" && Boolean(q.llmStream || (this.offers && this.offers.get(p.peerId)?.llmStream));
      if (canStream) {
        const rk = SEAL.isPubHex(q.jobKey) ? await this.resultKey(jobId) : null;
        const stallMsRaw = stallTimeoutMs != null ? Number(stallTimeoutMs) : Number(process.env.COD_STALL_TIMEOUT_MS);
        const stallMs = Number.isFinite(stallMsRaw) && stallMsRaw > 0 ? stallMsRaw : 45000;
        let lastFrameAt = Date.now();
        let stalled = false;
        const stallCheckEvery = Math.max(50, Math.min(5000, Math.floor(stallMs / 3)));
        let stallReject = null;
        const stallAbort = abortOnStall ? new Promise((_, rej) => { stallReject = rej; }) : null;
        stallAbort?.catch(() => {});
        const stallTimer = setInterval(() => {
          const gap = Date.now() - lastFrameAt;
          if (!stalled && gap >= stallMs) {
            stalled = true;
            const stalledSec = Math.round(gap / 1000);
            onProgress?.({ type: "stall", stalledSec, deadline });
            onUpdate?.({ jobId, status: "Stalled", stalledSec, deadline, note: "No progress heartbeat from provider; escrow remains Funded until the on-chain deadline." });
            if (stallReject) stallReject(Object.assign(new Error(`no progress heartbeat from provider for ${stalledSec}s`), { stalled: true }));
          }
        }, stallCheckEvery);
        if (typeof stallTimer.unref === "function") stallTimer.unref();
        try {
          const streamP = this.p2p.requestStream(p.peerId, PROTO.jobStream, runReq, {
            addrs: p.addrs,
            timeoutMs: rpcTimeoutMs,
            onFrame: (frame) => {
              lastFrameAt = Date.now();
              stalled = false;
              let delta = frame.delta;
              if (!delta && frame.sealed && rk) {
                try { delta = SEAL.open(frame.sealed, rk.priv, SEAL.resultAad(String(jobId), "delta:" + String(frame.seq ?? ""))); } catch { return; }
              }
              if (delta && typeof delta === "object") {
                if (delta.type === "progress") {
                  onProgress?.(delta);
                  onUpdate?.({ jobId, status: "Running", progress: delta });
                } else if (typeof onDelta === "function") {
                  onDelta(delta);
                }
              }
            },
          });
          streamP.catch(() => {});
          res = stallAbort ? await Promise.race([streamP, stallAbort]) : await streamP;
        } catch (se) {
          if (se && (se.name === "UnsupportedProtocolError" || /unsupported protocol/i.test(String(se.message)))) {
            res = await this.p2p.request(p.peerId, PROTO.job, runReq, { addrs: p.addrs, timeoutMs: rpcTimeoutMs });
          } else throw se;
        } finally {
          clearInterval(stallTimer);
        }
      } else {
        res = await this.p2p.request(p.peerId, PROTO.job, runReq, { addrs: p.addrs, timeoutMs: rpcTimeoutMs });
      }
      if (res && res.chunked) res = await this.pullResult(p, jobId, res, null, q.maxResultBytes);
    } catch (e0) {
      let e = e0;
      if (e && e.stalled) {
        const js = await this.c.escrow.jobs(jobId).catch(() => null);
        if (js && JOB_STATUS[Number(js.status)] === "Funded") return done({ jobId, status: "Stalled", error: e.message, deadline, note: "No progress heartbeat from the provider; the job is retried on another provider when retries are left. This escrow stays Funded until its deadline and is refunded then." });
      }
      if (e.code !== "result_too_large") {
      // The response can be lost after the provider committed (relay data/time limit, reset, our network):
      // fetch it again. If the provider refused the job outright (remote error), it won't commit: stop.
      res = await this.awaitDelivery(p, jobId, { untilSec: deadline, waitForCommit: (resume && (e.noKey || /already running or delivered/.test(String(e.message)))) || (!e.remote && !e.notDelivered), maxResultBytes: q.maxResultBytes }).catch((x) => {
        if (x && x.code === "result_too_large") e = x;
        return null;
      });
      }
      if (e.code === "result_too_large") {
        // Not the provider's fault (it did the job): don't challenge; leave it Committed (it finalizes to the provider after the window).
        return done({ jobId, status: "Committed", error: e.message, code: e.code, note: "The result is bigger than your limit, so it was not downloaded or released. Raise the limit (run_job max_result_mb, or COD_MAX_RESULT_BYTES) and call job_fetch with this jobId inside the dispute window." });
      }
      if (!res) {
        // A provider that committed a hash on-chain but kept the bytes would be paid at finalize: challenge instead.
        const js = await this.c.escrow.jobs(jobId).catch(() => null);
        if (js && JOB_STATUS[Number(js.status)] === "Committed") {
          const ch = await this.challenge(jobId, { reason: "not_delivered", objective: true }).catch((x) => ({ error: x.shortMessage || x.message }));
          return done({ jobId, status: ch.error ? "Committed" : "Challenged", error: e.message, reason: "provider committed a result on-chain but did not deliver it", challenge: ch, note: ch.error ? "Challenge failed; retry challenge(jobId) before the dispute window ends or the provider is paid." : undefined });
        }
        // L-20 (COD-31 chain runs): since L-6 a provider that cannot run the job refunds the escrow itself; reporting
        // "Funded, call refund after the deadline" then sent agents to wait and call a refund that was already done.
        let st = js && JOB_STATUS[Number(js.status)];
        for (let i = 0; st === "Funded" && i < Number(process.env.COD_REFUND_WAIT_SEC ?? 6); i++) { await sleep(1000); st = await this.c.escrow.jobs(jobId).then((x) => JOB_STATUS[Number(x.status)]).catch(() => st); }
        if (st === "Refunded") return done({ jobId, status: "Refunded", error: e.message, note: "The provider could not run the job and refunded your escrow; nothing was spent. Run it again (another provider may be picked)." });
        return done({ jobId, status: "Funded", error: e.message, note: "Provider did not deliver. Call refund(jobId) after the deadline; funds stay in escrow until then.", deadline });
      }
    }
    // Verify: the bytes we got hash to what the provider committed on-chain.
    // The provider returns only after its commit is mined, but this buyer's RPC can still show Funded /
    // ZeroHash for a moment (Job #25 on Base: same resultHash as the passing Job #20, yet hash_mismatch).
    const j = await this.waitForCommittedJob(jobId);
    try {
      res = await this.openDelivery(res, jobId); // encrypted result -> plaintext (the AEAD binds it to this job and result hash)
    } catch (e) {
      return done(await this.objectiveFailure(jobId, q, null, "undecryptable", "result could not be decrypted or authenticated: " + e.message));
    }
    const localHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(res.result)));
    this.jobs.get(jobId).result = res.result;
    if (!this.commitmentVisible(j)) {
      return done({ jobId, status: JOB_STATUS[Number(j.status)] || "Funded", result: res.result, code: "not_final", reason: "the provider delivered a result, but the on-chain commitment is not visible yet", note: "Retry job_fetch / job_status in a few seconds. Payment was not released." });
    }
    if (localHash !== j.resultHash) {
      return done(await this.objectiveFailure(jobId, q, null, "hash_mismatch", "result does not match the on-chain commitment"));
    }
    // Signed receipt: exact model id + provider wallet signature over (job, spec, result hash).
    const r = res.receipt;
    const receiptOk = !!(r && r.kind === "receipt" && verifyOfferSig(r) && r.wallet.toLowerCase() === q.wallet.toLowerCase() && r.jobId === String(jobId) && r.specHash === q.specHash && r.resultHash === j.resultHash && r.chainId === this.cfg.chainId && (r.model || null) === (q.args.model || null));
    this.jobs.get(jobId).receipt = r;
    if (q.args.model && res.result && res.result.model && res.result.model !== q.args.model) {
      return done(await this.objectiveFailure(jobId, q, res.result, "model_label_mismatch", `result is labelled ${res.result.model}, job pinned ${q.args.model}`));
    }
    const check = S.validateResult(q.tool, q.args, res.result, this.pricingFor(q.maxResultBytes));
    if (!check.ok) {
      return done(await this.objectiveFailure(jobId, q, res.result, "validation_failed", "result failed validation: " + check.reason));
    }
    const emptyLlm = q.tool === "llm_chat" && isEmptyLlmText(res.result);
    let willRelease = shouldRelease(q.tool, res.result, release);
    // Phase 2 async release: return the hash-verified result immediately and settle payment in the background.
    let finality = null;
    let audit;
    let releaseTx = null;
    let releasePromise = null;
    let releasing = false;
    if (willRelease && asyncRelease) {
      releasing = true;
      this._pendingReleases ||= new Set();
      this._releaseErrors ||= [];
      const bg = (async () => {
        try {
          const fin = await this.jobStateChecked(jobId, localHash).catch((e) => ({ ok: false, code: "not_final", detail: String(e.shortMessage || e.message).slice(0, 120) }));
          if (!fin.ok) {
            const err = Object.assign(new Error(fin.detail || "commitment not final"), { code: fin.code || "not_final", jobId });
            this.log(`[buyer] async release skipped for job #${jobId}: ${err.message}`);
            this._releaseErrors.push({ jobId, at: Date.now(), error: err.message, code: err.code });
            if (this._releaseErrors.length > 100) this._releaseErrors.shift();
            onReleaseError?.(err);
            return { ok: false, jobId, code: err.code, reason: err.message };
          }
          if ((await this.c.escrow.disputable(jobId).catch(() => true)) === false) {
            const au = this.auditDelivery(q, res.result);
            if (!au.ok) {
              this.log(`[buyer] async release skipped for job #${jobId}: audit failed (${au.reason})`);
              return { ok: false, jobId, code: "audit_failed", reason: au.reason };
            }
          }
          const t = await this.gas.release(jobId);
          if (res.wasSealed) this.ackResult(p, jobId);
          return { ok: true, jobId, releaseTx: t.hash };
        } catch (e) {
          const msg = String(e && (e.shortMessage || e.message) || e);
          this.log(`[buyer] async release failed for job #${jobId}: ${msg}`);
          this._releaseErrors.push({ jobId, at: Date.now(), error: msg });
          if (this._releaseErrors.length > 100) this._releaseErrors.shift();
          onReleaseError?.(e);
          return { ok: false, jobId, error: msg };
        }
      })();
      this._pendingReleases.add(bg);
      bg.finally(() => this._pendingReleases.delete(bg));
      releasePromise = bg;
    } else {
      // C-17 / W-03: pay only against a commitment that is final and the same on a second RPC
      if (willRelease) {
        finality = await this.jobStateChecked(jobId, localHash).catch((e) => ({ ok: false, code: "not_final", detail: String(e.shortMessage || e.message).slice(0, 120) }));
        if (!finality.ok) willRelease = false;
      }
      // V-02: a non-disputable job cannot be challenged, so this buyer audits it (affects only its own ranking); junk is not
      // released early (the provider still gets it at finalize: without a dispute deposit nothing else can stop that)
      if ((await this.c.escrow.disputable(jobId).catch(() => true)) === false) {
        audit = this.auditDelivery(q, res.result);
        if (!audit.ok) willRelease = false;
      }
      if (willRelease) {
        const t = await this.gas.release(jobId);
        releaseTx = t.hash;
        if (res.wasSealed) this.ackResult(p, jobId); // verified and paid: the provider may drop its stored ciphertext now
      }
    }
    const tipBps = Number(j.tipBps);
    const tip = usd((j.amount * BigInt(tipBps) + 9999n) / 10000n); // same (round-up) rounding as the contract's tipOf
    return done({
      jobId, status: willRelease && !releasing ? "Paid" : "Committed", ...(releasing ? { releasing: true, releasePromise } : {}), result: res.result, resultHash: j.resultHash, verified: true, provider: { peerId: p.peerId, wallet: q.wallet },
      model: q.model || undefined,
      ...(finality && !finality.ok ? { code: finality.code, warning: "not_released", reason: finality.detail, note: "The result matches what the provider committed on your RPC, but the commitment is not final or another RPC disagrees, so payment was NOT released. Check job_status later; challenge_job if the second RPC shows a different result." } : {}),
      ...(audit ? { audit: audit.ok ? audit : { ...audit, note: "This job was not disputable. The result failed this buyer's audit; the provider is ranked lower for you from now on. Consider rate_job with a low score." } } : {}),
      ...(emptyLlm ? { warning: "empty_result", reason: "llm_chat returned empty text (often a thinking model spent the token budget on reasoning).", note: EMPTY_LLM_NOTE } : {}),
      ...(q.tool === "llm_chat" && res.result && res.result.truncated === true ? { warning: "truncated_result", reason: "the provider's time limit cut the answer short (finish_reason time_limit)", note: TRUNCATED_LLM_NOTE } : {}),
      ...(q.tool === "llm_chat" && llmBilling(q.args, res.result, priceUsd) ? { billing: llmBilling(q.args, res.result, priceUsd) } : {}),
      receipt: { priceUsd, model: q.args.model || null, specHash: q.specHash, providerSignature: r ? r.walletSig : null, providerReceipt: r || null, receiptVerified: receiptOk, lines: [{ label: "compute (paid to the provider wallet)", usd: usd(j.amount - units(tip)) }, { label: `tip ${tipBps / 100}% to ${await this.c.escrow.tipRecipient()} (enforced by the escrow contract)`, usd: tip }], txs: { create: createTx || null, commit: res.commitTx, release: releaseTx } },
    });
  }
  /** Wait for all in-flight background async releases to settle (used by proxy shutdown and tests). */
  async flushReleases() {
    if (!this._pendingReleases || !this._pendingReleases.size) return [];
    return Promise.all([...this._pendingReleases]);
  }
  /** This wallet's result key for one job (deterministic: re-derivable after a restart). */
  async resultKey(jobId) {
    this.resultKeys = this.resultKeys || new Map();
    const k = String(jobId);
    if (!this.resultKeys.has(k)) {
      if (this.resultKeys.size > 2000) this.resultKeys.clear();
      this.resultKeys.set(k, await SEAL.deriveResultKey(this.signer, { chainId: this.cfg.chainId, escrow: this.cfg.escrow, jobId: k }));
    }
    return this.resultKeys.get(k);
  }
  /** Turn a delivery with an encrypted result into one with the plaintext result (a plaintext delivery passes through). */
  async openDelivery(res, jobId) {
    if (!res || !res.sealed) return res;
    const rk = await this.resultKey(jobId);
    const result = SEAL.open(res.sealed, rk.priv, SEAL.resultAad(String(jobId), res.resultHash));
    const { sealed, ...rest } = res;
    return { ...rest, result, wasSealed: true };
  }
  /** Tell the provider we hold the verified result (best effort); it drops the ciphertext it stored. */
  ackResult(p, jobId) {
    signOffer(this.signer, { v: 1, kind: "fetch_auth", jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() })
      .then((auth) => this.p2p.request(p.peerId, PROTO.job, { type: "ack", jobId: String(jobId), auth }, { addrs: p.addrs, timeoutMs: 15000 }))
      .catch(() => {});
  }
  /** Re-register a job this process did not start (batch resume after a restart): provider peer + the pinned quote. */
  adoptJob(jobId, peer, quote) {
    const k = String(jobId);
    if (!this.jobs.has(k)) this.jobs.set(k, { peer, quote });
    return this.jobs.get(k);
  }
  /** pricing with this buyer's result size limit (validateResult checks limits.maxResultBytes). */
  pricingFor(maxResultBytes) {
    const m = maxResultBytes ?? this.maxResultBytes;
    return { ...this.pricing, limits: { ...this.pricing.limits, maxResultBytes: m } };
  }
  /** Pull a big result in resumable chunks (see delivery.js); the bytes must hash to what the provider committed. */
  async pullResult(p, jobId, meta, onAlive, maxResultBytes) {
    const limit = maxResultBytes ?? this.maxResultBytes;
    const total = Number(meta?.chunked?.bytes);
    if (!Number.isSafeInteger(total) || total < 0) throw new Error("bad chunked result size");
    if (total > limit) throw Object.assign(new Error(`result is ${Math.round(total / 1048576)} MiB, over your limit of ${Math.round(limit / 1048576)} MiB`), { code: "result_too_large" });
    const bytes = await pullChunks(async (offset) => {
      const auth = await signOffer(this.signer, { v: 1, kind: "fetch_auth", jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
      return this.p2p.request(p.peerId, PROTO.job, { type: "fetch", jobId: String(jobId), offset, auth }, { addrs: p.addrs, timeoutMs: 120000 });
    }, meta.chunked.bytes, { onProgress: (d, t) => (onAlive?.(), this.log(`[buyer] job #${jobId}: result ${Math.round((d / t) * 100)}% (${Math.round(d / 1048576)}/${Math.round(t / 1048576)} MiB)`)) });
    const { chunked, ...rest } = meta;
    if (meta.sealed) return { ...rest, sealed: JSON.parse(bytes.toString("utf8")) }; // ciphertext: authenticated by the AEAD; the plaintext hash is checked against the chain after decrypting
    if (ethers.keccak256(bytes) !== meta.resultHash) throw new Error("assembled result does not match the committed hash");
    return { ...rest, result: JSON.parse(bytes.toString("utf8")) };
  }
  /**
   * After a lost run response: while the job is Funded, ask the provider (signed fetch_auth) whether it is
   * still running it and wait for its commit, up to the deadline; once Committed, fetch the result a few
   * times. Gives up when the provider says it is not running the job, or stays unreachable for ~1 minute.
   * Returns the provider's delivery { result, receipt, commitTx } or null.
   */
  async awaitDelivery(p, jobId, { untilSec, waitForCommit = true, pollMs = 5000, unreachableMs = 60000, maxResultBytes } = {}) {
    let lastSeen = Date.now(), committedTries = 0;
    for (;;) {
      const js = await this.c.escrow.jobs(jobId).catch(() => null);
      const st = js && JOB_STATUS[Number(js.status)];
      const fetchable = st === "Committed" || st === "Paid"; // a released job can still be fetched (batch resume after a restart)
      if (!fetchable && (st !== "Funded" || !waitForCommit || (await chainNow(this.chain)) > untilSec)) return null;
      try {
        const auth = await signOffer(this.signer, { v: 1, kind: "fetch_auth", jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
        let res = await this.p2p.request(p.peerId, PROTO.job, { type: "fetch", jobId: String(jobId), auth }, { addrs: p.addrs, timeoutMs: 120000 });
        if (res && res.chunked) res = await this.pullResult(p, jobId, res, () => (lastSeen = Date.now()), maxResultBytes);
        if (res && (res.result !== undefined || res.sealed)) {
          this.log(`[buyer] job #${jobId}: run response was lost; fetched the committed result again`);
          return res;
        }
      } catch (e) {
        if (e.code === "result_too_large") throw e;
        this.log(`[buyer] job #${jobId}: fetch attempt failed: ${String(e.message || e).slice(0, 120)}`);
        if (e.remote) {
          lastSeen = Date.now();
          if (!/still running/.test(e.message) && st === "Funded") return null; // provider isn't running it
        } else if (Date.now() - lastSeen > unreachableMs) return null;
      }
      if (fetchable && ++committedTries >= 4) return null;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  /** True once the escrow shows a usable result commitment (Committed / later, with a non-zero hash). */
  commitmentVisible(j) {
    if (!j) return false;
    const st = JOB_STATUS[Number(j.status)];
    return (st === "Committed" || st === "Paid" || st === "Challenged" || st === "Resolved") && j.resultHash && j.resultHash !== ethers.ZeroHash;
  }
  /**
   * After a provider returns a delivery, wait until this RPC shows the commit. A single latest jobs()
   * read can still be Funded / ZeroHash (Job #25), which used to be reported as hash_mismatch.
   */
  async waitForCommittedJob(jobId, { waitSec = Number(process.env.COD_COMMIT_WAIT_SEC ?? process.env.COD_FINALITY_WAIT_SEC ?? 30) } = {}) {
    const end = Date.now() + Math.max(0, waitSec) * 1000;
    let j = await this.c.escrow.jobs(jobId);
    while (!this.commitmentVisible(j) && Date.now() < end) {
      await sleep(250);
      j = await this.c.escrow.jobs(jobId).catch(() => j);
    }
    return j;
  }
  /** Download (again) the committed result of one of our jobs, e.g. after raising the size limit. Verifies the on-chain hash. */
  async fetchResult(jobId, { maxResultBytes } = {}) {
    const rec = this.jobs.get(String(jobId));
    if (!rec) throw Object.assign(new Error("unknown job for this session (fetch works for jobs started by this node since it started)"), { code: "unknown_job" });
    const j = await this.waitForCommittedJob(jobId);
    const st = JOB_STATUS[Number(j.status)];
    if (st !== "Committed" && st !== "Paid") throw new Error(`job is ${st}; nothing to fetch`);
    let res = await this.awaitDelivery(rec.peer, String(jobId), { waitForCommit: false, untilSec: 0, maxResultBytes: resultLimit(maxResultBytes, this.maxResultBytes) });
    if (!res) throw new Error("provider did not deliver the result");
    res = await this.openDelivery(res, jobId).catch((e) => { throw new Error("result could not be decrypted or authenticated: " + e.message); });
    if (ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(res.result))) !== j.resultHash) throw new Error("result does not match the on-chain commitment");
    rec.result = res.result;
    return { jobId: String(jobId), status: st, result: res.result, resultHash: j.resultHash, verified: true, note: st === "Committed" ? "Not released: the provider is paid at finalize after the dispute window, or challenge_job if the result is wrong." : undefined };
  }
  // ------------------------------------------------------------ challenges (agent-to-agent disputes)
  /** Bond needed to challenge a job right now (grows with our lost challenges). */
  async challengeBond(jobId) {
    const j = await this.c.escrow.jobs(jobId);
    return usd(await this.c.escrow.bondFor(this.signer.address, j.amount));
  }
  /**
   * Challenge a committed job inside the dispute window: post the bond; the contract picks a
   * random registered provider with the same capability to re-run it. We send it the job spec
   * and the result we received as evidence.
   */
  /**
   * Audit #4: ETH a challenge costs this wallet (approve + challenge, ~CHALLENGE_GAS_UNITS gas at today's max fee, x2 margin;
   * COD_CHALLENGE_ETH_RESERVE overrides, in ETH). { ok, balanceWei, needWei }.
   */
  async challengeEthCheck() {
    const [bal, fee] = await Promise.all([this.chain.getBalance(this.signer.address), this.chain.getFeeData().catch(() => ({}))]);
    const fixed = Number(process.env.COD_CHALLENGE_ETH_RESERVE);
    const price = BigInt(fee.maxFeePerGas || fee.gasPrice || 0n);
    const needWei = fixed > 0 ? ethers.parseEther(String(fixed)) : price * CHALLENGE_GAS_UNITS * 2n;
    return { ok: BigInt(bal) >= needWei, balanceWei: BigInt(bal), needWei };
  }
  async challenge(jobId, { reason = "challenge_job", objective = false } = {}) {
    const j = await this.c.escrow.jobs(jobId);
    if (JOB_STATUS[Number(j.status)] !== "Committed") throw new Error("job is " + JOB_STATUS[Number(j.status)] + "; only committed jobs inside the window can be challenged");
    const d = await this.c.escrow.disputable(jobId).catch(() => null);
    if (d === false) throw Object.assign(new Error("job #" + jobId + " is not disputable: when it was created the provider had no free deposit large enough, or fewer third-party verifiers than the escrow requires were eligible. Use disputable: true (the default) so only providers with a deposit are hired."), { code: "not_disputable" });
    // Audit #4 (won't fix, Darren 2026-12-12): there is no challengeWithSig; buyers pay dispute gas in ETH, so the buyer's
    // own wallet sends the USDC approval + challenge and pays the gas. A gasless buyer (USDC, no ETH) gets a clear error here instead of a raw
    // "insufficient funds" from the RPC.
    const g = await this.challengeEthCheck().catch(() => null);
    if (g && !g.ok) throw Object.assign(new Error(`challenge_job needs ETH for gas on ${this.cfg.chainName || "this chain"}: disputes are NOT gasless (the buyer's wallet sends the approval + challenge itself). This wallet holds ${ethers.formatEther(g.balanceWei)} ETH; keep at least ~${ethers.formatEther(g.needWei)} ETH (CHALLENGE_ETH_RESERVE) in ${this.signer.address} while a job's dispute window is open.`), { code: "needs_eth", needWei: g.needWei.toString(), balanceWei: g.balanceWei.toString() });
    const bond = await this.c.escrow.bondFor(this.signer.address, j.amount);
    const hold = this.wallet.reserveSpend(usd(bond));
    let tx;
    try {
      await this.wallet.ensureAllowance(this.chain, this.cfg, usd(bond));
      const est = await this.c.escrow.challenge.estimateGas(jobId);
      tx = await this.c.escrow.challenge(jobId, { gasLimit: est + 150000n });
      await tx.wait();
    } catch (e) {
      hold.cancel();
      throw e;
    }
    hold.commit();
    // C-05 / V-05: from here on disputeTick() keeps this dispute moving (draw, evidence, timeouts, appeal), across restarts
    this.disputes.set(String(jobId), { reason: String(reason).slice(0, 200), objective: !!objective, at: Date.now(), appealed: false });
    this.saveBuyerState();
    // The verifier is drawn from a LATER block's hash (commit-reveal), so nobody can retry the challenge until a friendly verifier comes up.
    await this.drawVerifier(jobId).catch((e) => this.log("[buyer] draw for #" + jobId + " not done yet (" + (e.shortMessage || e.message) + "); the dispute keeper retries"));
    const c = await this.c.escrow.challenges(jobId);
    const out = { jobId: String(jobId), bondUsd: usd(bond), tx: tx.hash, verifier: c.verifier === ethers.ZeroAddress ? null : c.verifier };
    const st = JOB_STATUS[Number((await this.c.escrow.jobs(jobId)).status)];
    if (st !== "Challenged") return { ...out, ...(await this.challengeOutcome(jobId, { timeoutMs: 1 })) }; // no verifier available -> already split
    const sent = await this.pushEvidence(jobId, c.verifier);
    if (sent !== null) out.evidenceSent = sent;
    this.log(`[buyer] challenged job #${jobId} (bond $${out.bondUsd}); verifier ${out.verifier}`);
    return out;
  }
  /**
   * Send the job spec + the result we received to the assigned verifier. Called at challenge time and again
   * (at most once a minute) while the dispute is open: a verifier that restarted, or was re-drawn after a
   * timeout, has no evidence otherwise. Returns true / "failed: ..." / null (nothing to send).
   */
  async pushEvidence(jobId, verifier = null) {
    const known = this.jobs.get(String(jobId));
    if (!known || !known.quote) return null;
    this._evidenceAt = this._evidenceAt || new Map();
    const w = verifier || (await this.c.escrow.challenges(jobId)).verifier;
    if (!w || w === ethers.ZeroAddress) return null;
    this._evidenceAt.set(String(jobId) + ":" + w.toLowerCase(), Date.now());
    const evidence = { type: "evidence", jobId: String(jobId), tool: known.quote.tool, args: known.quote.args, result: known.result };
    try {
      const p = await this.c.registry.getProvider(w);
      // a verifier can register an unparseable peer id on purpose: that must not fail a challenge whose bond is already posted
      return await this.p2p.request(peerIdFromBytes(p.peerId).toString(), PROTO.verify, evidence, { timeoutMs: 15000 }).then(() => true).catch((e) => "failed: " + e.message);
    } catch (e) {
      return "failed: " + e.message;
    }
  }
  /**
   * SWEEP-N3: a provider that withheld the result but revealed it to the verifier: collect it from the verifier (sealed to our
   * result key, so only this wallet can open it; AAD binds it to the job and the committed result hash). Returns the result or null.
   */
  async fetchHandover(jobId, verifier = null) {
    const known = this.jobs.get(String(jobId));
    if (!known || known.result !== undefined) return known ? known.result ?? null : null;
    const j = await this.c.escrow.jobs(jobId);
    const w = verifier || (await this.c.escrow.challenges(jobId)).verifier;
    if (!w || w === ethers.ZeroAddress) return null;
    const p = await this.c.registry.getProvider(w);
    const auth = await signOffer(this.signer, { v: 1, kind: "fetch_auth", jobId: String(jobId), peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
    const res = await this.p2p.request(peerIdFromBytes(p.peerId).toString(), PROTO.verify, { type: "handover", jobId: String(jobId), auth }, { timeoutMs: 30000 }).catch(() => null);
    if (!res || (res.sealed === undefined && res.result === undefined)) return null;
    const opened = await this.openDelivery({ ...res, resultHash: j.resultHash }, jobId).catch(() => null);
    if (!opened || opened.result === undefined || ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(opened.result))) !== j.resultHash) return null;
    known.result = opened.result;
    known.viaVerifier = true;
    this.log(`[buyer] job #${jobId}: result collected from the verifier (the provider never delivered it)`);
    return opened.result;
  }
  async refreshEvidence(jobId) {
    if (!this.jobs.has(String(jobId))) return;
    const [j, c] = await Promise.all([this.c.escrow.jobs(jobId), this.c.escrow.challenges(jobId)]);
    if (this.jobs.get(String(jobId)).result === undefined && c.verifier !== ethers.ZeroAddress) await this.fetchHandover(jobId, c.verifier).catch(() => null);
    if (JOB_STATUS[Number(j.status)] !== "Challenged" || c.verifier === ethers.ZeroAddress) return;
    const last = (this._evidenceAt && this._evidenceAt.get(String(jobId) + ":" + c.verifier.toLowerCase())) || 0;
    if (Date.now() - last >= 60000) await this.pushEvidence(jobId, c.verifier);
  }
  /** Appeal (VerdictAppeals, 2-of-3): send the same evidence to the current appeal verifier (V2 or V3), at most once a minute. */
  async refreshAppealEvidence(jobId) {
    if (!this.jobs.has(String(jobId)) || !this.c.appeals) return null;
    const r = await this.c.appeals.rounds(jobId).catch(() => null);
    if (!r || Number(r.state) !== 1 || r.verifier === ethers.ZeroAddress) return null;
    const last = (this._evidenceAt && this._evidenceAt.get(String(jobId) + ":" + r.verifier.toLowerCase())) || 0;
    if (Date.now() - last < 60000) return null;
    return this.pushEvidence(jobId, r.verifier);
  }
  /** Wait for the JobResolved event and summarise who won. */
  /**
   * A block at or before the job's commit (its resolution comes after it). Scanning from deployBlock costs
   * one getLogs per 200 blocks on Base Sepolia's public RPC (~215 calls a day of chain history, growing).
   */
  async blockNear(jobId) {
    const base = this.cfg.deployBlock || 0;
    try {
      const j = await this.c.escrow.jobs(jobId);
      const at = Number(j.committedAt);
      if (!at) return base;
      const head = await this.chain.getBlock("latest");
      const prev = await this.chain.getBlock(Math.max(0, head.number - 1000));
      const spb = Math.max(0.05, (head.timestamp - prev.timestamp) / Math.max(1, head.number - prev.number)); // seconds per block
      return Math.max(base, head.number - Math.ceil((head.timestamp - at) / spb) - 600); // margin for block-time drift
    } catch {
      return base;
    }
  }
  async challengeOutcome(jobId, { timeoutMs = 60000 } = {}) {
    const end = Date.now() + timeoutMs;
    const from = await this.blockNear(jobId);
    for (;;) {
      const evs = await logs(this.c.escrow, this.c.escrow.filters.JobResolved(BigInt(jobId)), from, "latest");
      if (evs.length) {
        const a = evs[evs.length - 1].args;
        const outcome = RESOLUTION[Number(a.outcome)];
        if (Number(a.toBuyer) > 0) this.wallet.recordRefund(usd(a.toBuyer), "dispute:" + String(jobId));
        const v = (await logs(this.c.escrow, this.c.escrow.filters.Verdict(BigInt(jobId)), from, "latest")).pop();
        const known = this.jobs.get(String(jobId));
        if (v && known && known.result === undefined) await this.fetchHandover(jobId, v.args.verifier).catch(() => null); // SWEEP-N3
        return { jobId: String(jobId), outcome, ...(known && known.viaVerifier ? { resultFromVerifier: true } : {}), toProviderUsd: usd(a.toProvider), toBuyerUsd: usd(a.toBuyer), toVerifierUsd: usd(a.toVerifier), tipUsd: usd(a.tip), slashedUsd: usd(a.slashed), verifier: v ? v.args.verifier : null };
      }
      if (Date.now() > end) {
        await this.refreshEvidence(jobId).catch(() => {});
        return { jobId: String(jobId), outcome: "pending", note: "verifier has until verifyDeadline; then anyone can call verifierTimeout (reassign, then 50/50)" };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  /** Assign the verifier for a pending draw (anyone may; needs one block after the challenge/timeout). */
  async drawVerifier(jobId, { timeoutMs = 60000 } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const c = await this.c.escrow.challenges(jobId);
      const st = JOB_STATUS[Number((await this.c.escrow.jobs(jobId)).status)];
      if (st !== "Challenged" || c.verifier !== ethers.ZeroAddress) return c.verifier;
      try {
        const est = await this.c.escrow.assignVerifier.estimateGas(jobId);
        const tx = await this.c.escrow.assignVerifier(jobId, { gasLimit: est + 32n * 12000n + 150000n });
        await tx.wait();
      } catch (e) {
        if (Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 1000)); // seed block not mined yet
      }
    }
  }
  // ------------------------------------------------------------ lane N1: dispute keeper, finality, audits
  saveBuyerState() {
    if (!this.stateFile) return;
    try {
      let doc = {};
      try { doc = JSON.parse(fs.readFileSync(this.stateFile, "utf8")); } catch {}
      doc.disputes = Object.fromEntries(this.disputes);
      fs.writeFileSync(this.stateFile + ".tmp", JSON.stringify(doc), { mode: 0o600 });
      fs.renameSync(this.stateFile + ".tmp", this.stateFile);
    } catch (e) {
      this.log("[buyer] could not save dispute state: " + e.message);
    }
  }
  /**
   * C-05 + V-05: drive every dispute this buyer opened until it is over. Per job: complete a pending verifier draw while
   * the seed is fresh (a stale one withdraws the challenge and pays the provider), re-send evidence, time out a silent
   * verifier, and when the first verdict says "provider correct" on a challenge we raised for an OBJECTIVE reason (no
   * delivery, undecryptable, hash mismatch, wrong model label, failed validation, dissenting deterministic replica)
   * appeal it (2-of-3) within the bond cap; then keep the appeal moving the same way.
   * COD_BUYER_AUTO_APPEAL=objective (default) | always | off; COD_BUYER_AUTO_APPEAL_MAX_USD (default 5).
   */
  async disputeTick() {
    if (!this.c || this._ticking) return [];
    this._ticking = true;
    const out = [];
    try {
      const head = await this.chain.getBlockNumber();
      const now = await chainNow(this.chain);
      for (const [id, d] of [...this.disputes]) {
        const step = { jobId: id };
        try {
          const s = await disputeState(this.c, id);
          step.status = s.status;
          if (s.status === "Challenged") {
            const pd = await pendingDraw(this.c, "escrow", id);
            if (pd) {
              const age = head - pd.seedBlock;
              if (age >= 1 && !(staleDrawHarmful(this.c) && age > MAX_DRAW_AGE)) { await callDraw(this.c, this.gas, "escrow", id); step.drew = true; }
              else if (age > MAX_DRAW_AGE) step.stale = true;
            } else if (s.verifier) {
              await this.refreshEvidence(id).catch(() => {});
              if (s.verifyDeadline && now > s.verifyDeadline) {
                await this.c.escrow.verifierTimeout.staticCall(id);
                const tx = await this.c.escrow.verifierTimeout(id);
                await tx.wait();
                step.timedOut = true;
              }
            }
          } else if (s.status === "Resolved") {
            const a = s.appeal;
            if (s.verdict && s.verdict.providerCorrect && s.appealable && !d.appealed && this.shouldAppeal(d)) {
              const bondUsd = usd(await this.c.escrow.challenges(id).then((c) => c.bond));
              if (bondUsd <= this.autoAppealMaxUsd) {
                const hold = this.wallet.reserveSpend(bondUsd);
                try {
                  await sendAppeal(this.c, this.cfg, id);
                  hold.commit();
                } catch (e) {
                  hold.cancel();
                  throw e;
                }
                d.appealed = true;
                step.appealed = { bondUsd };
                this.log("[buyer] appealed the verdict on #" + id + " (" + d.reason + "), bond $" + bondUsd);
              } else step.appealSkipped = "bond $" + bondUsd + " over COD_BUYER_AUTO_APPEAL_MAX_USD";
            } else if (a && a.state === 1) {
              const pd = await pendingDraw(this.c, "appeal", id);
              if (pd) {
                const age = head - pd.seedBlock;
                if (age >= 1 && !(staleDrawHarmful(this.c) && age > MAX_DRAW_AGE)) { await callDraw(this.c, this.gas, "appeal", id); step.drewAppeal = true; }
              } else if (a.verifier) {
                await this.refreshAppealEvidence(id).catch(() => {});
                const r = await this.c.appeals.rounds(id);
                if (Number(r.verifyDeadline) && now > Number(r.verifyDeadline)) { await this.c.appeals.verifierTimeout.staticCall(id); await this.gas.appealTimeout(id); step.appealTimedOut = true; }
              }
            } else if (!s.appealable && (!a || a.state !== 1)) d.done = true; // over (no appeal possible / appeal closed)
          } else d.done = true; // Paid / Refunded (or never challenged): nothing to do
        } catch (e) {
          if (isSequencerGrace(e)) step.retryLater = "sequencer grace: deadlines paused after an L2 restart; retrying next tick";
          else step.error = String(e.shortMessage || e.message).slice(0, 160);
        }
        if (d.done) this.disputes.delete(id);
        out.push(step);
      }
      this.saveBuyerState();
      return out;
    } finally {
      this._ticking = false;
    }
  }
  shouldAppeal(d) {
    if (this.autoAppeal === "off" || !this.c.appeals) return false;
    return this.autoAppeal === "always" || !!d.objective;
  }
  /**
   * C-17 + W-03: before paying, the commit we verified the result against must be (a) at least N blocks deep and
   * (b) the same on a second, independent RPC (chain.json rpcUrls[0] / crossCheckRpc / COD_CROSSCHECK_RPC). A lying or
   * lagging RPC could otherwise show a commitment that matches junk, or one that a reorg removes.
   * N = cfg.confirmations ?? COD_CONFIRMATIONS ?? (2, 0 on a local anvil). Waits up to COD_FINALITY_WAIT_SEC (default 30).
   * Returns { ok: true, depth, rpcs } or { ok: false, code: "not_final" | "rpc_mismatch", detail }.
   */
  async jobStateChecked(jobId, resultHash, { waitSec = Number(process.env.COD_FINALITY_WAIT_SEC ?? 30) } = {}) {
    const n = Number(this.cfg.confirmations ?? process.env.COD_CONFIRMATIONS ?? (Number(this.cfg.chainId) === 31337 ? 0 : 2));
    const urls = rpcUrlsOf(this.cfg);
    const cross = this.cfg.crossCheckRpc || process.env.COD_CROSSCHECK_RPC || urls.find((u, i) => i > 0 && u !== urls[0]) || null;
    if (cross && !this._cross) this._cross = { url: cross, chain: new ethers.JsonRpcProvider(cross, Number(this.cfg.chainId), { staticNetwork: true }) };
    const views = [["primary", this.chain, this.c.escrow]];
    if (this._cross) views.push(["second", this._cross.chain, this.c.escrow.connect(this._cross.chain)]);
    const end = Date.now() + waitSec * 1000;
    for (;;) {
      let pendingDepth = null;
      for (const [name, chain, escrow] of views) {
        let head, j;
        try {
          head = await chain.getBlockNumber();
          j = await jobAt(escrow, jobId, Math.max(0, head - n));
        } catch (e) {
          if (name === "second") return { ok: false, code: "rpc_mismatch", detail: "second RPC did not answer: " + String(e.shortMessage || e.message).slice(0, 120) };
          throw e;
        }
        if (j.resultHash !== resultHash && j.status !== "None" && j.status !== "Funded") return { ok: false, code: "rpc_mismatch", detail: name + " RPC shows a different committed result for this job" };
        if (j.status === "None" && name === "second") return { ok: false, code: "rpc_mismatch", detail: "the second RPC does not know this job" };
        if (j.resultHash !== resultHash) pendingDepth = name;
      }
      if (!pendingDepth) return { ok: true, confirmations: n, rpcs: views.length };
      if (Date.now() > end) return { ok: false, code: "not_final", detail: "the commit is not " + n + " blocks deep on the " + pendingDepth + " RPC yet" };
      await sleep(1000);
    }
  }
  /**
   * An objective failure (bad hash, undecryptable, wrong model label, failed validation): challenge it. A non-disputable job
   * cannot be challenged (it used to throw not_disputable out of deliver): record it as a failed audit and leave it Committed.
   */
  async objectiveFailure(jobId, q, result, code, reason) {
    try {
      const ch = await this.challenge(jobId, { reason: code, objective: true });
      return { jobId, status: "Challenged", reason, challenge: ch };
    } catch (e) {
      if (e.code !== "not_disputable") throw e;
      const audit = this.audit.fail(q.wallet, code + ": " + reason);
      return { jobId, status: "Committed", reason, code: "not_disputable", audit, note: "This job was not disputable, so it could not be challenged. Payment was not released; the provider is ranked lower for you from now on. Consider rate_job with a low score." };
    }
  }
  /** V-02: audit a non-disputable job's result (free plausibility checks; a sample is recomputed). */
  auditDelivery(q, result) {
    return this.audit.check(q.wallet, q.tool, q.args, result);
  }
  async verifierTimeout(jobId) {
    const est = await this.c.escrow.verifierTimeout.estimateGas(jobId);
    const tx = await this.c.escrow.verifierTimeout(jobId, { gasLimit: est + 150000n });
    await tx.wait();
    await this.drawVerifier(jobId).catch(() => {});
    return { tx: tx.hash, ...(await this.challengeOutcome(jobId, { timeoutMs: 1 })) };
  }
  async refund(jobId) {
    const j = await this.c.escrow.jobs(jobId);
    if (JOB_STATUS[Number(j.status)] !== "Funded") throw new Error("job is " + JOB_STATUS[Number(j.status)]);
    const tx = await this.c.escrow.refund(jobId);
    await tx.wait();
    this.wallet.recordRefund(usd(j.amount), "refund:" + String(jobId));
    return { jobId: String(jobId), refundedUsd: usd(j.amount), tx: tx.hash };
  }
  async jobStatus(jobId) {
    const j = await this.c.escrow.jobs(jobId);
    const out = { jobId: String(jobId), status: JOB_STATUS[Number(j.status)], amountUsd: usd(j.amount), provider: j.provider, deadline: Number(j.deadline), committedAt: Number(j.committedAt), resultHash: j.resultHash };
    if (out.status === "Committed") {
      // per-job window (snapshotted at createJob since the 2026-12-03 external review); older escrows: the global one
      const w = await this.c.escrow.terms(jobId).then((t) => t.disputeWindow).catch(() => null);
      out.challengeWindowEnds = Number(j.committedAt) + Number(w ?? (await this.c.escrow.disputeWindow()));
    }
    if (out.status === "Challenged") {
      const c = await this.c.escrow.challenges(jobId);
      Object.assign(out, { verifier: c.verifier, verifyDeadline: Number(c.verifyDeadline), bondUsd: usd(c.bond), attempts: Number(c.attempts) });
    }
    if (out.status === "Resolved") out.resolution = await this.challengeOutcome(jobId, { timeoutMs: 1 });
    return out;
  }
  // ------------------------------------------------------------ hosting
  async hostOffers(spec = {}) {
    const peers = await this.discover("/cod/host");
    const out = [];
    for (const p of peers) {
      try {
        const q = await this.p2p.request(p.peerId, PROTO.host, { type: "host_quote", spec: { image: "node:22-bookworm-slim", ...spec } }, { addrs: p.addrs });
        out.push({ ...p, quote: q });
      } catch (e) {
        out.push({ ...p, unavailable: e.message });
      }
    }
    return out;
  }
  async signVoucher(sessionId, cumulative) {
    const sig = await this.signer.signTypedData(this.domain(), VOUCHER_TYPES, { sessionId: BigInt(sessionId), cumulativeAmount: BigInt(cumulative) });
    return { cumulative: cumulative.toString(), sig };
  }
  /**
   * Rent a sandbox. Default: per-minute bid on the market (max_usd_per_minute, else the suggested
   * price); the cheapest accepting provider gets the session at its accepted per-minute price.
   * With `peer`: take that provider's ask directly.
   */
  async hostStart(spec, { peer, maxUsdPerMinute, trustedOnly = false, ttlSec, collectMs } = {}) {
    let p, q, bidId, market;
    if (!peer) {
      const full = { image: "node:22-bookworm-slim", ...spec };
      const max = maxUsdPerMinute ?? this.book.quote("host", full, { trustedOnly }).suggestedUsd;
      const ref = reference(this.pricing, "host", full);
      this.wallet.authorizeSpend(max * ref.args.minutes);
      const b = await this.postBid("host", full, { maxPriceUsd: max, trustedOnly, ttlSec, collectMs });
      if (!b.accepts.length) {
        await this.closeBid(b.bidId, "expired");
        return this.unfilled(b, "host", full, trustedOnly);
      }
      const a = b.accepts[0];
      const perMinuteMicro = Math.round(a.priceUsd * 1e6);
      p = { peerId: a.peerId, addrs: a.addrs, wallet: a.wallet };
      q = { spec: b.ref.args, wallet: a.wallet, perMinuteMicro, usdPerMinute: perMinuteMicro / 1e6, usdPerHour: (perMinuteMicro * 60) / 1e6, holdUsd: (perMinuteMicro * b.ref.args.minutes) / 1e6, specHash: b.ref.specHash };
      bidId = b.bidId;
      market = { bidId, maxUsdPerMinute: max, filledUsdPerMinute: a.priceUsd, referenceUsdPerMinute: b.ref.refUsd };
    } else {
      p = peer;
      q = p.quote || (await this.p2p.request(p.peerId, PROTO.host, { type: "host_quote", spec }, { addrs: p.addrs }));
      // Never trust the provider's holdUsd/spec: recompute the hold from what we will actually lock.
      const ref = reference(this.pricing, "host", { image: "node:22-bookworm-slim", ...spec });
      if (!q || !Number.isSafeInteger(q.perMinuteMicro) || q.perMinuteMicro <= 0 || !q.spec || q.spec.minutes !== ref.args.minutes || q.specHash !== specHash(q.spec) || typeof q.wallet !== "string" || q.wallet.toLowerCase() !== String(p.wallet || q.wallet).toLowerCase()) throw Object.assign(new Error("host quote does not match the request"), { code: "bad_quote" });
      q = { ...q, holdUsd: (q.perMinuteMicro * q.spec.minutes) / 1e6 };
    }
    const hold = BigInt(q.perMinuteMicro) * BigInt(q.spec.minutes);
    // E-1: a buyer with no ETH opens the session through a relayer (signed SessionRequest + permit); the relayer's
    // USDC fee is bounded by the signed maxRelayFee and counted against the caps.
    const gaslessOpen = this.gas && typeof this.gas.openSession === "function" && (await this.gas.gasless());
    const relayMax = gaslessOpen ? await this.relayFeeMax(hold) : 0n;
    const holdRes = this.wallet.reserveSpend(usd(hold + relayMax));
    let tx, rc;
    try {
      await this.assertFunds(hold + relayMax, "hosting session");
      if (!gaslessOpen || (await this.maySelfPayGas())) {
        await this.wallet.ensureAllowance(this.chain, this.cfg, usd(hold));
      }
      if (gaslessOpen) {
        const r = await this.gas.openSession({ provider: q.wallet, hold, maxSeconds: q.spec.minutes * 60, specHash: q.specHash, maxRelayFee: relayMax });
        tx = { hash: r.hash };
        rc = { logs: r.logs.filter((l) => String(l.address).toLowerCase() === String(this.cfg.escrow).toLowerCase()) };
      } else {
        tx = await this.c.escrow.openSession(q.wallet, hold, q.spec.minutes * 60, q.specHash);
        rc = await tx.wait();
      }
    } catch (e) {
      holdRes.cancel();
      throw e;
    }
    holdRes.commit();
    const ev = rc.logs.map((l) => { try { return this.c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "SessionOpened");
    const sessionId = ev.args.id.toString();
    const auth = await signOffer(this.signer, { v: 1, kind: "host_auth", jobId: sessionId, peerId: this.p2p.peerId, wallet: this.signer.address, escrow: this.cfg.escrow, chainId: this.cfg.chainId, ts: Date.now() });
    const r = await this.p2p.request(p.peerId, PROTO.host, { type: "host_open", sessionId, spec: q.spec, bidId, auth }, { addrs: p.addrs });
    if (bidId) await this.publishFill(bidId, "host", q.usdPerMinute, q.wallet, "s" + sessionId, { spec: q.spec });
    const s = { peer: p, quote: q, sessionId, openedAt: Date.now(), cumulative: 0n, hold };
    this.sessions.set(sessionId, s);
    await this.payMinutes(s);
    s.timer = setInterval(() => this.heartbeat(sessionId).catch(() => {}), 30000);
    s.timer.unref?.();
    return { sessionId, status: r.status, provider: { peerId: p.peerId, wallet: q.wallet }, usdPerHour: q.usdPerHour, usdPerMinute: q.usdPerMinute, holdUsd: q.holdUsd, isolation: r.isolation, runtime: r.runtime, openTx: tx.hash, market };
  }
  minutesDue(s) {
    return Math.min(s.quote.spec.minutes, Math.max(1, Math.ceil((Date.now() + (this.clockSkewMs || 0) - s.openedAt) / 60000)));
  }
  async payMinutes(s) {
    const due = BigInt(this.minutesDue(s)) * BigInt(s.quote.perMinuteMicro);
    if (due > s.cumulative) s.cumulative = due;
    s.voucher = await this.signVoucher(s.sessionId, s.cumulative);
    return s.voucher;
  }
  async heartbeat(sessionId) {
    const s = this.sessions.get(String(sessionId));
    if (!s) return null;
    return this.p2p.request(s.peer.peerId, PROTO.host, { type: "host_heartbeat", sessionId, voucher: await this.payMinutes(s) }, { addrs: s.peer.addrs });
  }
  async hostExec(sessionId, { argv, command, stdin, timeout_sec } = {}) {
    const s = this.sessions.get(String(sessionId));
    if (!s) throw new Error("unknown session");
    return this.p2p.request(s.peer.peerId, PROTO.host, { type: "host_exec", sessionId, argv, command, stdin, timeout_sec, voucher: await this.payMinutes(s) }, { addrs: s.peer.addrs, timeoutMs: ((timeout_sec || 60) + 30) * 1000 });
  }
  async hostStop(sessionId) {
    const s = this.sessions.get(String(sessionId));
    if (!s) throw new Error("unknown session");
    clearInterval(s.timer);
    const r = await this.p2p.request(s.peer.peerId, PROTO.host, { type: "host_stop", sessionId, voucher: await this.payMinutes(s) }, { addrs: s.peer.addrs });
    this.sessions.delete(String(sessionId));
    const minutes = Number(s.cumulative / BigInt(s.quote.perMinuteMicro));
    const refunded = r.claim ? r.claim.refundedUsd : null;
    // the provider reports the refund: never count more than the hold we locked, and once per session
    if (refunded != null) this.wallet.recordRefund(Math.min(Number(refunded) || 0, s.hold != null && s.hold > s.cumulative ? Number(usd(s.hold - s.cumulative)) : 0), "session:" + String(sessionId));
    return { ...r, minutesPaid: minutes, paidUsd: usd(s.cumulative), note: r.claim ? "Provider claimed the latest voucher; rest of the hold refunded to your wallet in the same tx." : "Provider did not claim; call closeExpired after expiry + claim window to recover the hold." };
  }
}
