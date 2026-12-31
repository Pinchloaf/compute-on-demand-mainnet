// Self-sovereign worker: registers its wallet + peer id on-chain, announces capabilities on the
// DHT, gossips live offers/availability/prices, serves jobs and hosting sessions over libp2p,
// and gets paid by the escrow contract into its own wallet (which it can spend: earn-to-spend).
// Owner consent, limits, the hosting autonomy rule and sandboxing are the same as before.
import { seedMetaToken, addrClass } from "./seeds.js";
import { describeDelivery, sliceChunk } from "./delivery.js";
import crypto from "node:crypto";
import * as SEAL from "./seal.js";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { peerIdFromMultihash, peerIdFromString } from "@libp2p/peer-id";
import * as Digest from "multiformats/hashes/digest";
import { TOPICS, PROTO, capabilityKeys, sanitizeDialAddrs } from "./p2p.js";
import { contracts, usd, units, specHash, JOB_STATUS, chainNow, capsMaskFrom, capBitForTool, logs } from "./chain.js";
import { C, HW, BK, JOBS, H, S, ABUSE, PRIV, GM, MM, VU, loadPricing, hostRate, normalizeHostSpec, AdmissionGate } from "./shared.js";
import { signOffer, verifyOfferSig, canonicalVoucherSig } from "./sig.js";
import { MarketBook, reference, ceil6, chainFillVerifier, priceRef, publicArgs, stableKey } from "./market.js";
import { BUNDLE_PROTO, BUNDLE_TOOL, maxBundleTasks, normalizeBundleTasks, bundleSpecHash, buildBundleResult, bundlePrimaryTool, capBitForBundle, capBitForJob, sumTaskPricesUnits } from "./bundle.js";
import { judge, cappedTokens } from "./verify.js";
import { JudgeWindow, applyTextWindow } from "./judge-window.js";
import { isSequencerGrace } from "./dispute-adapter.js";
import { GasRouter } from "./gas.js";
import { belowGasCost } from "./gas-cost.js";
import { DrawKeeper } from "./keeper.js";
import { gpuClaimCheck, modelCatalog, modelKind, pickModel } from "./models.js";
// Audit #5: a session claim that keeps failing is retried with back-off (15 s .. 30 min) up to this many times.
const SESSION_CLAIM_MAX_ATTEMPTS = Math.max(1, Number(process.env.COD_SESSION_CLAIM_MAX_ATTEMPTS) || 40);

export { signOffer, verifyOfferSig };
/** Persist an ask ratio (market.json in the node home); a running worker re-reads it. */
export function saveAsk(file, tool, ratio) {
  if (!(ratio > 0 && ratio < 100)) throw new Error("ratio must be > 0 (1.0 = list price)");
  let m = {};
  try {
    m = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  if (tool === "host") m.hostAskRatio = ratio;
  else if (tool === "*") m.defaultAskRatio = ratio;
  else (m.askRatios = m.askRatios || {})[tool] = ratio;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(m, null, 2));
  return { file, ...m };
}
/** Canonical decimal id ("1"; never "01" / "0x1" / " 1", which would alias one escrow to many runs). */
export function canonId(x) {
  const s = typeof x === "bigint" ? x.toString() : typeof x === "number" && Number.isSafeInteger(x) ? String(x) : x;
  if (typeof s !== "string" || !/^(0|[1-9][0-9]{0,30})$/.test(s)) throw Object.assign(new Error("bad id"), { code: "bad_id" });
  return s;
}
export const AUTH_MAX_AGE_MS = 10 * 60e3;
/** How long a capacity hold (see ProviderNode.reserve) keeps a slot while the buyer locks its escrow. */
export const HOLD_MS = 90e3;
/**
 * The buyer's wallet signs { kind, jobId, peerId, escrow, chainId, ts }: proof that the libp2p peer
 * asking us to run/open a paid escrow is the escrow's buyer (otherwise anyone who saw JobCreated
 * could race the buyer, get the result, and leave the buyer paying for a job it never received).
 */
export function checkBuyerAuth(auth, { kind, id, from, buyer, cfg }) {
  const bad = (why) => {
    throw Object.assign(new Error("not authorized: " + why), { code: "forbidden" });
  };
  if (!auth || typeof auth !== "object" || auth.kind !== kind || auth.v !== 1) bad(`missing ${kind}`);
  if (!verifyOfferSig(auth)) bad("bad signature");
  if (String(auth.jobId) !== id) bad("different id");
  if (auth.peerId !== from) bad("signed for another peer");
  if (String(auth.wallet).toLowerCase() !== String(buyer).toLowerCase()) bad("signer is not the escrow buyer");
  if (String(auth.escrow).toLowerCase() !== String(cfg.escrow).toLowerCase() || auth.chainId !== cfg.chainId) bad("other escrow/chain");
  if (!(Math.abs(Date.now() - Number(auth.ts)) < AUTH_MAX_AGE_MS)) bad("stale");
}
export const peerIdFromBytes = (bytes) => peerIdFromMultihash(Digest.decode(ethers.getBytes(bytes)));

/** Token buckets keyed by string: take(key, burst, perSec) -> false when the key is over its rate. */
export class TokenBuckets {
  constructor(maxKeys = 10000) {
    this.m = new Map();
    this.maxKeys = maxKeys;
  }
  take(key, burst, perSec, now = Date.now()) {
    let b = this.m.get(key);
    if (!b) {
      // Full table: forget only buckets that have refilled completely (they hold no state). Clearing everything let a burst of
      // fresh keys reset every exhausted bucket, the attacker's included (R1-8). Still full: refuse new keys until some refill.
      if (this.m.size >= this.maxKeys) for (const [k, v] of this.m) if (v.tokens + ((now - v.t) / 1000) * (v.perSec || perSec) >= (v.burst || burst)) this.m.delete(k);
      // Sweep low: still full -> evict the tenth of buckets holding the MOST tokens (the least state: one-off sybil keys)
      // instead of refusing every new key (10k throwaway peer ids used to lock every new peer out, the assigned verifier
      // included). Exhausted buckets, an attacker's among them, are evicted last, so R1-8 still holds.
      if (this.m.size >= this.maxKeys) {
        const fill = [];
        for (const [k, v] of this.m) fill.push([k, Math.min(1, (v.tokens + ((now - v.t) / 1000) * (v.perSec || perSec)) / (v.burst || burst))]);
        fill.sort((a, b) => b[1] - a[1]);
        for (const [k] of fill.slice(0, Math.max(1, Math.floor(this.maxKeys / 10)))) this.m.delete(k);
      }
      b = { tokens: burst, t: now, burst, perSec };
      this.m.set(key, b);
    }
    b.tokens = Math.min(burst, b.tokens + ((now - b.t) / 1000) * perSec);
    b.t = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

/** X-4: a bid's agent-chain position (signed fields; absent on bids from older nodes = hop 1, no chain id). */
export function jobRoot(id) { return ethers.id("cod-chain-root:" + String(id)).slice(2, 18); }
export function bidChain(msg) {
  const hop = Number.isInteger(msg && msg.hop) && msg.hop >= 1 && msg.hop <= 1000 ? msg.hop : 1;
  const root = typeof (msg && msg.root) === "string" && /^[0-9a-f]{16,64}$/.test(msg.root) ? msg.root : null;
  return { hop, root };
}

export class ProviderNode {
  /**
   * @param o.p2p CodNode, o.wallet AgentWallet, o.chain ethers provider, o.cfg chain config,
   *        o.workerEnv env for the worker files (consent, hosting, autonomy), o.runtime sandbox runtime
   */
  /**
   * Market: askRatios {tool: ratio to the list price} (default 1.0), hostAskRatio; the provider
   * auto-accepts bids >= its ask. maxBuyerLostChallenges: ignore bids from buyers who lost more.
   * cheat: DEMO ONLY - return a bogus result instead of running the model (to show slashing).
   */
  constructor({ p2p, wallet, chain, cfg, workerEnv, runtime, pricing, name = "worker", log = () => {}, offerEverySec = 10, askRatios = {}, defaultAskRatio = 1, hostAskRatio = 1, maxBuyerLostChallenges = 3, cheat = false, askFile = null, relayer = null, stateDir = undefined, encrypt = true, refusePlaintext = process.env.COD_REFUSE_PLAINTEXT === "1", persistResults = true, resultTtlSec = Number(process.env.COD_RESULT_TTL_SEC) > 0 ? Number(process.env.COD_RESULT_TTL_SEC) : 3600, attestation = null, dhtProvideEveryMs = null, dhtReannounceDebounceMs = null, gamingMonitor = null }) {
    Object.assign(this, { askFile, relayerPeer: relayer, p2p, wallet, chain, cfg, workerEnv, pricing: pricing || loadPricing(), name, log, offerEverySec, askRatios: { ...askRatios }, defaultAskRatio, hostAskRatio, maxBuyerLostChallenges, cheat, dhtProvideEveryMs, dhtReannounceDebounceMs });
    // Privacy (see docs/privacy.md): job arguments arrive encrypted to a single-use job key held in memory only; results leave
    // encrypted to the buyer; only ciphertext (and no args/prompt) is ever written to disk.
    this.encrypt = encrypt !== false; // publish a job key (buyers that require encryption need it)
    this.refusePlaintext = !!refusePlaintext; // refuse legacy plaintext run / quote / reserve requests
    this.persistResults = persistResults !== false; // false: nothing but a content-free stub reaches the disk
    this.resultTtlMs = Math.max(1, resultTtlSec) * 1000; // how long ciphertext stays fetchable (memory and disk)
    this.attestationOpt = attestation;
    this.jobKeys = new SEAL.JobKeys();
    this.book = new MarketBook({ pricing: this.pricing, chainId: cfg.chainId, verifyFill: chainFillVerifier(() => contracts(this.cfg, this.chain), this.pricing) });
    this.inflight = new Set(); // job ids being executed right now (one escrow = one run)
    // Launch X-4 (COD-31 agent chains): hop / root of the bids we see and of the jobs we are serving, so a sub-job this node
    // posts while serving inherits them, a too-deep chain is declined (max_hop) and a chain that comes back to a node that is
    // already working on it is declined (loop: A -> B -> A would otherwise recurse until budgets or deadlines run out).
    this.maxHop = Math.max(1, Number(process.env.COD_MAX_HOP) || 10);
    this.bidCtx = new Map(); // bidId -> { hop, root }
    this.serving = new Map(); // jobId -> { jobId, hop, root, priceUsd, deadline }
    this.ownChain = () => false; // set by the runtime: did this node's buyer post into that chain (it started or forwarded it)?
    this.opening = new Set(); // session ids being opened
    this.accepted = new Map(); // bidId -> { priceUsd, specHash, buyer, tool, until }
    this.results = new Map(); // jobId -> { tool, args, result, sealed, bytes, delivery } in MEMORY ONLY, kept for the dispute window
    this.evidence = new Map(); // jobId -> evidence pushed by a challenging buyer (when we are the verifier)
    // Committed results survive a restart (a verifier may ask for them during the dispute window; settle() must still finalize).
    this.stateDir = stateDir !== undefined ? stateDir : askFile ? path.join(path.dirname(askFile), "provider-jobs") : null;
    this.verifyPending = new Map(); // jobId -> last reveal attempt (ms) for disputes we were drawn for and have not judged yet
    this.verdicts = new Map(); // jobId -> verdict we submitted as verifier
    this.appealPending = new Map(); // jobId -> last reveal attempt (ms) for appeals (VerdictAppeals V2 / V3) we were drawn for
    this.appealing = new Map(); // jobId -> { tool, args, result, pushed: Map } appeals we filed against a verdict on our own job
    this.coverHeld = new Map(); // jobId -> true: our first verdict's cover stays locked until its appeal window ends (we release it)
    // H1: appeal a verdict that ruled our honest result wrong (needs ETH; the bond is the job's challenge bond, capped here)
    this.autoAppeal = process.env.COD_AUTO_APPEAL !== "0";
    this.autoAppealMax = ethers.parseUnits(String(process.env.COD_AUTO_APPEAL_MAX_USDC || "5"), 6);
    this.stats = { bidsSeen: 0, accepted: 0, declinedLow: 0, declinedModel: 0 };
    this.perf = {}; // model id -> measured tokens/s (LLM), shown in offers
    this.decodePerf = {}; // GPU-3: model id -> backend-reported decode tokens/s (sizes max_tokens to the time limit)
    this.promptPerf = {}; // model id -> measured prompt-processing tokens/s (sizes prefill fit + quotes)
    this.jobs = new Map(); // jobId -> { committedAt }
    this.sessions = new Map(); // sessionId -> { buyer, spec, rateMicro, openedAt, voucher }
    this.pendingClaims = new Map(); // sessionId -> { cumulative, sig, attempts, nextAt } until the claim is confirmed (audit #5)
    this.filter = S.makeContentFilter(workerEnv);
    this.hosting = new H.HostingManager({ env: workerEnv, runtime: runtime || H.pickRuntime(workerEnv), log, post: async () => ({}) });
    // Owner limits (concurrency, daily jobs / GPU minutes, active hours, idle-only, pause) for every job this
    // node executes: paid runs and dispute re-runs. Same policy the hub daemon applies.
    this.gate = new AdmissionGate({ env: workerEnv });
    this.gaming = gamingMonitor || new GM.GamingMonitor({
      env: workerEnv,
      getRunningCount: () => Math.max((this.inflight && this.inflight.size) || 0, (this.gate && this.gate.running && this.gate.running.size) || 0),
      getHeldCount: () => this.heldCount(),
      getHostingCount: () => (this.sessions && this.sessions.size) || 0,
      getOfferedModels: () => {
        const lms = this.capsNow && this.capsNow.backends && this.capsNow.backends.lmstudio;
        if (!lms || !Array.isArray(lms.models) || !lms.models.length) return [];
        const parkedIds = new Set(lms.parked || []);
        return lms.models
          .filter((id) => !parkedIds.has(id))
          .map((id) => ({ publicId: id, backendId: BK.backendModelId(lms, id), details: (lms.details && lms.details[id]) || null }));
      },
      getLmsProbe: () => (this.capsNow && this.capsNow.backends && this.capsNow.backends.lmstudio) || null,
      log: (m) => this.log(`[${this.name}] ${m}`),
    });
    this.mining = new MM.MiningMode({
      env: workerEnv,
      log: (m) => this.log(`[${this.name}] ${m}`),
      unloadFn: () => this.unloadMiningModels(),
    });
    this.timers = [];
  }
  policy() {
    const p = C.effectivePolicy(this.workerEnv);
    if (!p) throw Object.assign(new Error("No owner consent on this PC"), { code: "no_consent" });
    return p;
  }
  async caps() {
    const config = C.loadConfig(this.workerEnv);
    const [hw, backends] = await Promise.all([HW.detect(config), BK.probeAll(config)]);
    const parked = this.gaming ? this.gaming.getParkedModels() : [];
    if (parked.length && backends.lmstudio && config.backends && config.backends.lmstudio && config.backends.lmstudio.enabled !== false) {
      const lms = backends.lmstudio;
      const cur = new Set(lms.models || []);
      lms.models = [...(lms.models || [])];
      lms.details = { ...(lms.details || {}) };
      for (const m of parked) {
        if (!cur.has(m.publicId)) { lms.models.push(m.publicId); cur.add(m.publicId); }
        if (m.details && !lms.details[m.publicId]) lms.details[m.publicId] = m.details;
        if (m.backendId && m.backendId !== m.publicId && !["__proto__", "constructor", "prototype"].includes(m.publicId)) {
          lms.aliases = { ...(lms.aliases || {}) };
          Object.defineProperty(lms.aliases, m.publicId, { value: m.backendId, enumerable: true, writable: true, configurable: true });
        }
      }
      if (lms.models.length > 0) lms.ok = true;
      lms.parked = parked.map((m) => m.publicId);
    }
    const runnable = BK.runnableTypes(backends).filter((t) => this.policy().allowedJobTypes.includes(t));
    const all = modelCatalog(backends, config, { ...this.perf, ...this.decodePerf }); // GPU-2/3: the backend-reported decode rate when there is one
    // only advertise models for tools the owner allows
    const models = { llm: runnable.includes("llm_chat") ? all.llm : [], image: runnable.includes("generate_image") ? all.image : [], audio: runnable.includes("transcribe_audio") ? all.audio : [] };
    return { gpus: hw.gpus.map(({ name, vramGb, vramFreeGb }) => ({ name, vramGb, ...(vramFreeGb != null ? { vramFreeGb } : {}) })), cpu: hw.cpu, ramGb: hw.ramGb, runnable, models, backends, config };
  }
  modelDefaults() {
    const b = (this.capsNow && this.capsNow.config.backends) || {};
    return { llm: BK.publicModelId(this.capsNow.backends && this.capsNow.backends.lmstudio, (b.lmstudio || {}).defaultModel), image: (b.comfyui || {}).defaultCheckpoint, audio: (b.whisper || {}).model };
  }
  /** Exact model this worker would run for (tool, args, constraint), or null. */
  modelFor(tool, args, want) {
    return pickModel(this.capsNow.models, tool, args, want, this.modelDefaults());
  }
  async start({ stakeUsd = 0, ownerPassphrase } = {}) {
    this.policy(); // refuses without owner consent
    this.signer = await this.wallet.signer(this.chain);
    this.c = contracts(this.cfg, this.signer);
    this.address = this.signer.address;
    this.gas = new GasRouter({ chain: this.chain, cfg: this.cfg, signer: this.signer, p2p: this.p2p, relayer: this.relayerPeer, log: this.log });
    // C-05: complete verifier draws for EVERY dispute on the network while their seed is fresh (not only our own jobs, which
    // the provider of a disputed job has no reason to do). COD_DRAW_KEEPER=0 turns it off.
    if (process.env.COD_DRAW_KEEPER !== "0") this.drawKeeper = new DrawKeeper({ chain: this.chain, c: this.c, gas: this.gas, address: this.signer.address, log: this.log });
    this.capsNow = await this.caps();
    for (const w of PRIV.backendWarnings(this.capsNow.config, this.capsNow.backends)) this.log(`[${this.name}] privacy warning: ${w}`);
    await this.registerOnChain(stakeUsd, { ownerPassphrase });
    await this.p2p.handle(PROTO.job, (req, from) => this.onJob(req, from));
    await this.p2p.handleStream(PROTO.jobStream, (req, from, io) => this.onJob(req, from, io));
    await this.p2p.handle(PROTO.host, (req, from) => this.onHost(req, from));
    await this.p2p.handle(PROTO.verify, (req, from) => this.onVerify(req, from));
    this.p2p.subscribe(TOPICS.market, (m, from) => this.onMarket(m, from));
    this.p2p.subscribe(TOPICS.offers, () => {});
    this.p2p.subscribe(TOPICS.avail, () => {});
    this.p2p.subscribe(TOPICS.prices, () => {});
    await this.announce();
    // a healthy DHT answers in well under a second: wait briefly for the first round, never for its timeouts
    if (this.providing) await Promise.race([this.providing, new Promise((r) => setTimeout(r, 2000).unref?.())]);
    // Launch L-17 (capacity): every provider re-announced (offer + avail + ask) every 10 s, so each node had to verify
    // 0.3 msg/s x N providers (pure-JS secp256k1 recovery, ~2 ms each): ~1 core per node at ~1,000 providers. The re-announce
    // interval now grows with the number of providers this node sees (N x 0.5 s, 10 s .. 4 min; asks live 10 min), which caps the
    // network-wide announce rate at ~2 per second. Changes (set_ask, startup) are still announced at once.
    this.timers.push(setInterval(() => { if (Date.now() - (this.lastAnnounceAt || 0) >= this.announceIntervalMs()) this.announce().catch(() => {}); }, this.offerEverySec * 1000));
    this.timers.push(setInterval(() => this.settle().catch(() => {}), 15000));
    this.timers.push(setInterval(() => this.sweepResults(), 30000));
    this.timers.push(setInterval(() => this.sessionWatchdog().catch(() => {}), 5000));
    await this.initStateKey();
    const restored = this.loadSavedJobs();
    const claims = this.loadPendingClaims();
    if (claims) this.log(`[${this.name}] ${claims} unsettled session claim(s) restored from disk; retrying`);
    if (restored) this.log(`[${this.name}] ${restored} committed job(s) restored from disk (reveal / finalize after a restart)`);
    this.verifyPending = this.verifyPending || new Map();
    // Look back one verify window: a draw assigned to us while we were down is still ours to judge.
    this.verifyFrom = await this.verifyLookback().catch(() => this.chain.getBlockNumber());
    this.timers.push(setInterval(() => this.verifierDuty().catch((e) => this.log(`[${this.name}] verifier: ${e.message}`)), 2000));
    this.timers.push(setInterval(() => this.revealDuty().catch((e) => this.log(`[${this.name}] reveal push: ${e.message}`)), 5000)); // SWEEP-N1
    this.startDhtReannounce();
    for (const t of this.timers) t.unref?.();
    if (this.gaming) this.gaming.start();
    if (this.mining) await this.mining.start();
    return { wallet: this.address, peerId: this.p2p.peerId, capabilities: this.capKeys };
  }
  async stop() {
    this.stopDhtReannounce();
    if (this.gaming) this.gaming.stop();
    if (this.mining) await this.mining.stop();
    for (const t of this.timers) clearInterval(t);
    for (const id of [...this.sessions.keys()]) await this.endSession(id, "worker shutting down").catch(() => {});
    await this.hosting.close();
  }
  // ------------------------------------------------------------ on-chain anchor (wallet + peer id + stake)
  // Sec-2 #1: a stake above the registry's protocol minimum is an owner action (passphrase, with the wallet's lockout), and
  // every deposit counts against the wallet's daily spend ledger. Before, any stake_usd an agent passed to worker_start /
  // start_earning went straight into the registry, outside the caps and with no passphrase.
  /** RT4-01: bind our libp2p peer id to this wallet with an Ed25519 signature from the peer key (ProviderRegistry.bindPeer).
   *  Best effort: needs a registry with a PeerKeyVerifier and a wallet that can pay gas (no relayed path). */
  async bindPeerProof(pidBytes) {
    try {
      const reg = this.c.registry;
      if (!reg.bindPeer || !this.p2p.signWithPeerKey) return { skipped: "unsupported" };
      if ((await reg.peerVerifier()) === ethers.ZeroAddress) return { skipped: "no peer verifier on this registry" };
      if (await reg.peerProven(ethers.keccak256(pidBytes)) && (await reg.walletForPeer(pidBytes)).toLowerCase() === this.address.toLowerCase()) return { already: true };
      if (await this.gas.gasless()) return { skipped: "bindPeer needs ETH for gas" };
      const sig = await this.p2p.signWithPeerKey(ethers.getBytes(await reg.peerBindMessage(this.address)));
      await (await reg.bindPeer(pidBytes, ethers.hexlify(sig.slice(0, 32)), ethers.hexlify(sig.slice(32, 64)))).wait();
      this.log(`[${this.name}] peer id bound on chain with a peer-key proof`);
      return { bound: true };
    } catch (e) {
      this.log(`[${this.name}] peer-key proof not recorded: ${String(e.shortMessage || e.message).slice(0, 160)}`);
      return { error: true };
    }
  }
  async registerOnChain(stakeUsd, { ownerPassphrase } = {}) {
    const pidBytes = this.p2p.node.peerId.toMultihash().bytes;
    const cur = await this.c.registry.getProvider(this.address);
    const seedTok = onchainSeedToken(this.p2p);
    const meta = [seedTok, ...capabilityKeys({ ...this.capsNow, models: null, hosting: !!H.localHosting(this.workerEnv) }).filter((k) => !k.startsWith("/cod/tool/"))].filter(Boolean).join(";").slice(0, 250);
    const minStake = await this.c.registry.minStake(); // 0 by default: the deposit is optional
    const stake = units(stakeUsd) > minStake ? units(stakeUsd) : minStake;
    const mask = capsMaskFrom({ ...this.capsNow, hosting: !!H.localHosting(this.workerEnv) });
    this.capsMask = mask;
    if (cur.registeredAt > 0n && cur.active && ethers.hexlify(cur.peerId) === ethers.hexlify(pidBytes)) {
      // seed token (opt-in COD_SEED_ONCHAIN=1) added or changed: update meta too; without the opt-in nothing new is written
      if (cur.capsMask !== mask || (seedTok && !String(cur.meta || "").split(";").includes(seedTok))) {
        // easy-install: a gasless wallet re-registers with a signature (registerWithSig, stake 0) instead of updatePeer,
        // which needs ETH; before, a gasless provider could never change its on-chain capabilities after the first start
        if (!(await this.gas.gasless())) await (await this.c.registry.updatePeer(pidBytes, meta, mask)).wait();
        else await this.gas.register(pidBytes, meta, 0n, mask);
      }
      this.capsMaskOnChain = mask;
      return { already: true };
    }
    const add = cur.stake >= stake ? 0n : stake - cur.stake;
    const beyondMinimum = units(stakeUsd) > minStake && add > 0n;
    if (beyondMinimum) this.wallet.requireOwner(ownerPassphrase, `A $${usd(units(stakeUsd))} stake deposit`);
    const refundStake = this.wallet.chargeStake(Number(usd(add)), { ownerApproved: beyondMinimum });
    await this.bindPeerProof(pidBytes); // RT4-01: prove the peer key first (evicts an unproven squatter of our peer id)
    let tx;
    try {
      tx = await this.gas.register(pidBytes, meta, add, mask); // relayed + permit when the wallet has no ETH
    } catch (e) {
      refundStake();
      throw e;
    }
    this.capsMaskOnChain = mask;
    this.registration = { tx: tx.hash, relayed: tx.relayed, stakeUsd: usd(stake), trusted: stake > 0n };
    this.checkClock().catch(() => {});
    this.log(`[${this.name}] registered on-chain wallet=${this.address} peer=${this.p2p.peerId} stake=$${usd(stake)}${stake > 0n ? " (trusted)" : " (no deposit)"}`);
    return { tx: tx.hash };
  }
  // ------------------------------------------------------------ discovery: DHT + gossip
  hostingOffer() {
    const h = H.localHosting(this.workerEnv);
    if (!h) return null;
    const P = this.pricing.hosting;
    return { limits: { maxSessions: h.maxSessions, maxCpus: h.maxCpus, maxRamGb: h.maxRamGb, maxGpus: h.maxGpus, maxDiskGb: h.maxDiskGb, hours: h.allowedHours }, networkPolicies: h.networkPolicies, images: h.allowedImages, rates: { usdPerHourBase: P.usdPerHourBase, usdPerVcpuHour: P.usdPerVcpuHour, usdPerGbRamHour: P.usdPerGbRamHour, usdPerGpuHour: P.usdPerGpuHour, usdPerGbDiskHour: P.usdPerGbDiskHour }, active: this.sessions.size };
  }
  // Launch L-13 (chaos C9): on a full disk libp2p cannot store a new peer, so every accept fails to send while the offers
  // kept going out (buyers wasted bids on a provider that could not answer). Stop offering until the disk has room.
  diskFull(e) {
    const m = `${e && e.message} ${e && e.cause && e.cause.message}`;
    if (!/ENOSPC|no space left/i.test(m)) return false;
    if (!this.diskFullAt || Date.now() - this.diskFullAt > 600e3) this.log(`[${this.name}] WARNING: the disk holding this worker's state is full (ENOSPC); no job can be taken and offers are paused until space is freed`);
    this.diskFullAt = Date.now();
    return true;
  }

  diskHasRoom() {
    if (!this.diskFullAt) return true;
    const f = path.join(C.home(this.workerEnv), `.space-probe-${process.pid}`);
    try { fs.writeFileSync(f, Buffer.alloc(256 * 1024)); fs.rmSync(f, { force: true }); } catch (e) { fs.rmSync(f, { force: true }); if (this.diskFull(e)) return false; }
    this.log(`[${this.name}] disk has room again; offers resumed`);
    this.diskFullAt = 0;
    return true;
  }

  announceIntervalMs() {
    const base = this.offerEverySec * 1000;
    const envMax = Number(process.env.COD_ANNOUNCE_MAX_SEC);
    const maxSec = process.env.COD_ANNOUNCE_MAX_SEC != null && Number.isFinite(envMax) && envMax > 0 ? envMax : 240;
    const maxMs = maxSec * 1000;
    const seen = (this.book && this.book.asks && this.book.asks.size) || 0;
    return Math.max(base, Math.min(maxMs, seen * 500));
  }

  async announce() {
    if (!this.diskHasRoom()) return;
    this.lastAnnounceAt = Date.now();
    this.capsNow = await this.caps();
    const hosting = this.hostingOffer();
    this.capKeys = capabilityKeys({ ...this.capsNow, hosting: !!hosting });
    this.widenCapsOnChain().catch((e) => this.log(`[${this.name}] could not add the new capabilities on-chain: ${e.shortMessage || e.message}`));
    this.provideInBackground();
    // GPU-2: say so when this worker advertises a GPU but its own measured LLM speed is CPU-class (llama-server fell back to the CPU)
    for (const m of gpuClaimCheck({ gpus: this.capsNow.gpus, models: this.capsNow.models }).suspect) {
      this.gpuWarned ||= new Set();
      if (this.gpuWarned.has(m.model)) continue;
      this.gpuWarned.add(m.model);
      this.log(`[${this.name}] WARNING: ${m.model} runs at ${m.tokensPerSec} tok/s, CPU speed for a ${m.paramsB}B model, while this worker advertises its GPU; buyers see this offer flagged (gpuClaim.suspect). Check that the model server really uses the GPU (llama-server built with CUDA, -ngl set, CUDA_VISIBLE_DEVICES not empty; nvidia-smi should list it).`);
    }
    const prices = Object.fromEntries(this.capsNow.runnable.map((t) => [t, { ...this.pricing.tools[t], askRatio: this.askRatio(t) }]));
    const base = { v: 1, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, escrow: this.cfg.escrow, name: this.name, ts: Date.now() };
    const att = this.attestationReport();
    await this.p2p.publish(TOPICS.offers, await signOffer(this.signer, { ...base, kind: "offer", capabilities: this.capKeys, gpus: this.capsNow.gpus, tools: this.capsNow.runnable, models: this.capsNow.models, prices, hosting, encryption: this.encrypt ? SEAL.SEAL_ALG : null, attestation: att ? { type: att.type } : null, llmProto: "1.1", llmStream: true, bundleProto: BUNDLE_PROTO, bundleMaxTasks: maxBundleTasks() }));
    await this.p2p.publish(TOPICS.avail, await signOffer(this.signer, { ...base, kind: "avail", busyJobs: this.running || 0, sessions: this.sessions.size, load: this.load() }));
    await this.publishAsk();
  }
  /**
   * easy-install (late LM Studio): the on-chain capability mask was fixed at registration, so a provider that started
   * before its LLM backend (LM Studio launched after login) announced llm offers that every escrow then refused with
   * "provider lacks capability". When a capability bit appears that is not on-chain yet, the mask is widened to the
   * union (never narrowed automatically: a backend that is restarting would otherwise cost a transaction each time;
   * offers already stop when it is gone). At most one attempt per minute.
   */
  async widenCapsOnChain({ minGapMs = 60000 } = {}) {
    if (this.capsMaskOnChain == null || !this.c || !this.p2p?.node) return false;
    const want = capsMaskFrom({ ...this.capsNow, hosting: !!H.localHosting(this.workerEnv) });
    if ((want & ~this.capsMaskOnChain) === 0n) return false;
    if (this.widening || Date.now() - (this.widenAt || 0) < minGapMs) return false;
    this.widening = true;
    this.widenAt = Date.now();
    try {
      const mask = want | this.capsMaskOnChain;
      const pidBytes = this.p2p.node.peerId.toMultihash().bytes;
      const meta = [onchainSeedToken(this.p2p), ...capabilityKeys({ ...this.capsNow, models: null, hosting: !!H.localHosting(this.workerEnv) }).filter((k) => !k.startsWith("/cod/tool/"))].filter(Boolean).join(";").slice(0, 250);
      if (!(await this.gas.gasless())) await (await this.c.registry.updatePeer(pidBytes, meta, mask)).wait();
      else await this.gas.register(pidBytes, meta, 0n, mask);
      this.capsMaskOnChain = mask;
      this.capsMask = mask;
      this.log(`[${this.name}] on-chain capabilities updated (new backend or model type available)`);
      return true;
    } finally {
      this.widening = false;
    }
  }
  /** DHT provider records are announced in the background (P-1): gossip offers and bids work without them, so a
   *  slow or empty DHT after a restart must not hold up start-earning. Keys that failed are retried on a later announce,
   *  at most once a minute; at most one announce round runs at a time. `force` re-provides every key even after a
   *  successful round, which is required after a relay/bootstrap restart wipes in-memory Kad-DHT records. */
  provideInBackground({ retryMs = 60000, force = false } = {}) {
    const keys = this.capKeys || [];
    if (!keys.length) return Promise.resolve();
    const want = keys.join();
    if (this.providing) {
      if (!force) return this.providing;
      return this.providing.then(() => this.provideInBackground({ retryMs, force: true }));
    }
    if (!force && this.providedKey === want) return Promise.resolve();
    if (!force && this.provideWant === want && Date.now() - (this.provideAt || 0) < retryMs) return Promise.resolve();
    if (force || this.provideWant !== want) this.provideDone = new Set();
    this.provideWant = want;
    this.provideAt = Date.now();
    const todo = force ? keys : keys.filter((k) => !this.provideDone.has(k));
    this.providing = this.p2p
      .provide(todo)
      .then((done) => {
        if (this.provideWant !== want) return;
        for (const k of done) this.provideDone.add(k);
        if (keys.every((k) => this.provideDone.has(k))) this.providedKey = want;
        else this.log(`[${this.name}] DHT announce: ${keys.length - this.provideDone.size}/${keys.length} key(s) not announced yet (retry in ${Math.round(retryMs / 1000)} s; gossip offers unaffected)`);
      })
      .catch((e) => {
        this.log(`[${this.name}] DHT announce failed: ${String((e && e.message) || e).slice(0, 160)}`);
      })
      .finally(() => {
        this.providing = null;
        this.provideAt = Date.now(); // the retry clock starts when a round ends
      });
    return this.providing;
  }
  /** How often a live provider re-puts its capability/tool DHT records (default 4 min). COD_DHT_PROVIDE_MS overrides. */
  dhtProvideIntervalMs() {
    if (this.dhtProvideEveryMs != null && Number.isFinite(Number(this.dhtProvideEveryMs))) return Math.max(0, Number(this.dhtProvideEveryMs));
    const env = Number(process.env.COD_DHT_PROVIDE_MS);
    if (process.env.COD_DHT_PROVIDE_MS != null && Number.isFinite(env) && env >= 0) return env;
    return 4 * 60e3;
  }
  dhtReannounceWaitMs() {
    if (this.dhtReannounceDebounceMs != null && Number.isFinite(Number(this.dhtReannounceDebounceMs))) return Math.max(0, Number(this.dhtReannounceDebounceMs));
    const env = Number(process.env.COD_DHT_REANNOUNCE_DEBOUNCE_MS);
    if (process.env.COD_DHT_REANNOUNCE_DEBOUNCE_MS != null && Number.isFinite(env) && env >= 0) return env;
    return 5000;
  }
  peerIdsFromAddrs(addrs) {
    const ids = new Set();
    for (const a of addrs || []) {
      const s = String(a);
      const i = s.lastIndexOf("/p2p/");
      if (i < 0) continue;
      const id = s.slice(i + 5).split("/")[0];
      if (id) ids.add(id);
    }
    return ids;
  }
  /** Bootstrap, configured relays, and relays learned by RelayNet: a reconnect to one of these is when the DHT is most
   *  likely to have been wiped (starter/relay restart). */
  isBootstrapOrRelay(peerId) {
    const id = String(peerId || "");
    if (!id) return false;
    const ids = this.peerIdsFromAddrs([...(this.p2p?.opts?.bootstrap || []), ...(this.p2p?.opts?.relays || [])]);
    const seen = this.p2p?.relayNet?.relaysSeen;
    if (seen && typeof seen.keys === "function") for (const k of seen.keys()) ids.add(String(k));
    return ids.has(id);
  }
  /** Re-put capability and tool DHT records. Errors are logged; a failed round must not crash the provider. */
  async reannounceDht(reason = "periodic") {
    if (this._dhtWatchStopped) return;
    try {
      if (!this.capKeys || !this.capKeys.length) return;
      await this.provideInBackground({ force: true, retryMs: 0 });
    } catch (e) {
      this.log(`[${this.name}] DHT re-announce (${reason}) failed: ${String((e && e.message) || e).slice(0, 160)}`);
    }
  }
  scheduleDhtReannounce(reason) {
    if (this._dhtWatchStopped) return;
    if (this._dhtReannounceTimer) return;
    const wait = this.dhtReannounceWaitMs();
    const run = () => {
      this._dhtReannounceTimer = null;
      this.reannounceDht(reason);
    };
    if (wait <= 0) {
      run();
      return;
    }
    this._dhtReannounceTimer = setTimeout(run, wait);
    this._dhtReannounceTimer.unref?.();
  }
  /** After start: re-announce DHT records on bootstrap/relay reconnect (debounced) and on a periodic timer. */
  startDhtReannounce() {
    this.stopDhtReannounce();
    this._dhtWatchStopped = false;
    const node = this.p2p?.node;
    if (node && typeof node.addEventListener === "function") {
      this._onDhtPeerConnect = (e) => {
        try {
          const id = e && e.detail != null ? String(e.detail) : "";
          if (this.isBootstrapOrRelay(id)) this.scheduleDhtReannounce("reconnect");
        } catch (err) {
          this.log(`[${this.name}] DHT reconnect watch: ${String((err && err.message) || err).slice(0, 160)}`);
        }
      };
      node.addEventListener("peer:connect", this._onDhtPeerConnect);
    }
    const every = this.dhtProvideIntervalMs();
    if (every > 0) {
      this._dhtProvideTimer = setInterval(() => {
        this.reannounceDht("periodic").catch((e) => this.log(`[${this.name}] DHT re-announce (periodic) failed: ${String((e && e.message) || e).slice(0, 160)}`));
      }, every);
      this._dhtProvideTimer.unref?.();
    }
  }
  stopDhtReannounce() {
    this._dhtWatchStopped = true;
    if (this._dhtReannounceTimer) {
      clearTimeout(this._dhtReannounceTimer);
      this._dhtReannounceTimer = null;
    }
    if (this._dhtProvideTimer) {
      clearInterval(this._dhtProvideTimer);
      this._dhtProvideTimer = null;
    }
    try {
      if (this._onDhtPeerConnect && this.p2p?.node && typeof this.p2p.node.removeEventListener === "function") this.p2p.node.removeEventListener("peer:connect", this._onDhtPeerConnect);
    } catch {}
    this._onDhtPeerConnect = null;
  }
  // ------------------------------------------------------------ market (asks, accepts)
  loadAskFile() {
    if (!this.askFile) return;
    try {
      const st = fs.statSync(this.askFile);
      if (st.mtimeMs === this.askMtime) return;
      this.askMtime = st.mtimeMs;
      const m = JSON.parse(fs.readFileSync(this.askFile, "utf8"));
      if (m.askRatios) Object.assign(this.askRatios, m.askRatios);
      if (m.defaultAskRatio > 0) this.defaultAskRatio = m.defaultAskRatio;
      if (m.hostAskRatio > 0) this.hostAskRatio = m.hostAskRatio;
    } catch {}
  }
  /** Ask ratio; a per-model ask can be set as askRatios["llm_chat@<model id>"]. */
  askRatio(tool, model) {
    const r = tool === "host" ? this.hostAskRatio : (model && this.askRatios[`${tool}@${model}`]) ?? this.askRatios[tool] ?? this.defaultAskRatio;
    // never below the owner's consent floor (R1-7): set_ask is agent-callable without the passphrase and market.json is editable
    const floor = this.askFloor();
    return Number.isFinite(r) && r > floor ? r : Math.max(floor, Number.isFinite(r) && r > 0 ? r : 1);
  }
  askFloor() {
    try {
      const f = Number(this.policy().minAskRatio);
      return Number.isFinite(f) && f > 0 ? f : 0;
    } catch {
      return 0;
    }
  }
  async trusted() {
    return (await this.c.registry.stakeOf(this.address)) > 0n;
  }
  /**
   * A bid marked disputable wants a job that can be challenged: JobEscrow only allows that when our deposit
   * covers disputeStakeFor(buyer, price). Without it the escrow would mark the job non-disputable and the
   * buyer would drop our accept anyway, so don't spend an accept on it.
   */
  async canTakeDisputable(buyer, priceUsd) {
    // Free (unlocked) stake: each disputable job locks its deposit until it ends (external review F-1).
    const free = this.c.registry.freeStake ? this.c.registry.freeStake(this.address).catch(() => this.c.registry.stakeOf(this.address)) : this.c.registry.stakeOf(this.address);
    const [stake, need] = await Promise.all([free, this.c.escrow.disputeStakeFor(buyer, units(priceUsd)).catch(() => null)]);
    return need == null ? stake > 0n : stake >= need;
  }
  async publishAsk() {
    this.loadAskFile();
    const ratios = Object.fromEntries(this.capsNow.runnable.map((t) => [t, this.askRatio(t)]));
    if (H.localHosting(this.workerEnv)) ratios.host = this.hostAskRatio;
    const models = {};
    for (const t of this.capsNow.runnable) {
      const kind = modelKind(t);
      if (!kind) continue;
      models[t] = this.capsNow.models[kind].map((m) => m.id);
      for (const id of models[t]) if (this.askRatios[`${t}@${id}`] != null) ratios[`${t}@${id}`] = this.askRatios[`${t}@${id}`];
    }
    const m = await signOffer(this.signer, { v: 1, kind: "ask", peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ratios, models, trusted: await this.trusted(), bundleProto: BUNDLE_PROTO, bundleMaxTasks: maxBundleTasks(), ts: Date.now() });
    this.book.ingest(m, this.p2p.peerId);
    await this.p2p.publish(TOPICS.market, m);
  }
  /** Owner/agent sets the minimum price: ratio to the list price per tool (e.g. 0.8 = 20% under list). */
  async setAsk(tool, ratio) {
    if (!(ratio > 0 && ratio < 100)) throw new Error("ratio must be > 0");
    const floor = this.askFloor();
    if (ratio < floor) throw Object.assign(new Error(`ask ${ratio} is below the owner's floor ${floor}x list (minAskRatio in the owner consent; only the owner can lower it with cod-worker consent)`), { code: "below_floor" });
    if (this.askFile) saveAsk(this.askFile, tool, ratio);
    if (tool === "host") this.hostAskRatio = ratio;
    else if (tool === "*") this.defaultAskRatio = ratio;
    else this.askRatios[tool] = ratio;
    await this.publishAsk();
    return { tool, askRatio: ratio };
  }
  async onMarket(m, from) {
    const msg = this.book.ingest(m, from);
    if (process.env.COD_DEBUG_BIDS && m && m.kind === "bid") this.log(`[${this.name}] bid-debug ${m.bidId} from ${String(from).slice(-6)} peer ${String(m.peerId).slice(-6)} ${msg ? "ingested" : "DROPPED by ingest (signature / chain / age / price)"}`);
    if (!msg || msg.kind !== "bid") return;
    this.stats.bidsSeen += 1;
    const dbg = (why) => { if (process.env.COD_DEBUG_BIDS) this.log(`[${this.name}] bid-debug ${msg.bidId} not taken: ${why}`); };
    if (msg.wallet.toLowerCase() === this.address.toLowerCase()) return dbg("own bid"); // own bid (we're also buying)
    // Bid griefing: bids are free to sign (any fresh wallet), and each accepted one costs us RPC calls, a signature and a dial.
    // Rate-limit per bidding peer and per wallet BEFORE any RPC (trusted / deposit / reputation lookups), and cap the total accept
    // rate so a flood can't burn our RPC budget. The global cap is split (R1-5): wallets that already funded an escrow with us
    // have their own budget, so a flood of throwaway wallets can no longer starve real buyers of accepts.
    if (!this.bidLimit) this.bidLimit = new TokenBuckets();
    const known = this.isKnownBuyer(msg.wallet);
    if (!this.bidLimit.take("p:" + msg.peerId, 10, 1) || !this.bidLimit.take("w:" + msg.wallet.toLowerCase(), 10, 1) || !this.bidLimit.take(known ? "*known" : "*new", known ? 40 : 20, known ? 10 : 5)) {
      this.stats.rateLimited = (this.stats.rateLimited || 0) + 1;
      return dbg("rate-limited");
    }
    // One bid id = one buyer (R1-6): a copy of someone else's bidId (seen on gossip) must not replace that buyer's accept.
    const prior = this.accepted.get(msg.bidId);
    if (prior && prior.until > Date.now() && (prior.peerId !== msg.peerId || prior.buyer !== msg.wallet.toLowerCase())) return dbg("bidId already taken by another buyer");
    if (msg.trustedOnly && !(await this.trusted())) return dbg("trusted-only bid, no deposit");
    let ref, priceUsd, model = null, bundleModels = null, cappedMaxTokens = null, busyWhy = null, declineReason = "busy";
    try {
      if (msg.tool === "host") {
        if (!H.localHosting(this.workerEnv)) return;
        ref = reference(this.pricing, "host", msg.args);
        if (this.hosting.localFits(ref.args)) return;
        priceUsd = Math.ceil(hostRate(ref.args, this.pricing.hosting).perMinuteMicro * this.hostAskRatio) / 1e6;
      } else if (msg.tool === BUNDLE_TOOL) {
        const pol = this.policy();
        ref = priceRef(this.pricing, BUNDLE_TOOL, msg.price);
        if (ref.pub.tasks.length > maxBundleTasks()) return dbg("bundle exceeds max tasks");
        const uniqueTools = [...new Set(ref.pub.tasks.map((t) => t.tool))];
        for (const ut of uniqueTools) {
          if (!pol.allowedJobTypes.includes(ut) || !this.capsNow.runnable.includes(ut)) return dbg(`bundle tool ${ut} not allowed / not runnable here`);
        }
        const primary = bundlePrimaryTool(ref.pub.tasks);
        const why = this.gate.check(primary, this.heldCount());
        if (why && /^daily (job|GPU-minutes) limit/.test(why)) declineReason = "daily_limit";
        else if (why && !/busy/.test(why)) return dbg(`policy: ${why}`);
        else if (why) declineReason = "busy";
        busyWhy = why;
        if (uniqueTools.includes("llm_chat")) {
          const ch = await BK.clusterHealth(this.capsNow.config);
          if (ch && !ch.ok) return dbg(`cluster unhealthy: ${ch.reason}`);
        }
        const pinnedTasks = [];
        const taskPrices = [];
        bundleModels = [];
        for (const item of ref.pub.tasks) {
          let tRef = priceRef(this.pricing, item.tool, item.price);
          let tModel = null;
          if (modelKind(item.tool)) {
            tModel = this.modelFor(item.tool, tRef.pub, msg.want);
            if (!tModel) { this.stats.declinedModel += 1; return dbg(`bundle: no matching model for ${item.tool}`); }
            tRef = priceRef(this.pricing, item.tool, { ...tRef.pub, model: tModel.id });
          }
          bundleModels.push(tModel ? tModel.id : null);
          pinnedTasks.push({ tool: item.tool, price: tRef.pub });
          taskPrices.push(ceil6(tRef.refUsd * this.askRatio(item.tool, tModel && tModel.id)));
        }
        ref = { ...ref, pub: { v: 1, tasks: pinnedTasks } };
        priceUsd = sumTaskPricesUnits(taskPrices, { mode: "ceil6" }).totalUsd;
      } else {
        const pol = this.policy();
        if (!pol.allowedJobTypes.includes(msg.tool) || !this.capsNow.runnable.includes(msg.tool)) return dbg(`${msg.tool} not allowed / not runnable here`);
        // paused / outside hours / daily limit: don't promise work, and say nothing (owner policy is not advertised).
        // Checked before clusterHealth so a gaming-mode or manual pause never pings/wakes the cluster GPU.
        // busy (running + held slots): keep going, so a bid we WOULD take gets an explicit busy decline below (issue #22)
        // instead of silence that the buyer can't tell from "nobody is here".
        const why = this.gate.check(msg.tool, this.heldCount());
        // the daily job / GPU-minute cap is the one policy limit that is announced (a signed "daily_limit" decline, no numbers):
        // a buyer otherwise sees silence and can't tell "nobody is here" from "everyone is full for today". Every other
        // policy refusal (paused, hours, not consented) stays silent: that is the owner's business.
        if (why && /^daily (job|GPU-minutes) limit/.test(why)) declineReason = "daily_limit";
        else if (why && !/busy/.test(why)) return dbg(`policy: ${why}`);
        else if (why) declineReason = "busy";
        busyWhy = why;
        // cluster front: a lost shard must stop us taking bids at once, not at the next announce (cached check, cheap)
        if (msg.tool === "llm_chat") {
          const ch = await BK.clusterHealth(this.capsNow.config);
          if (ch && !ch.ok) {
            this.stats.declinedCluster = (this.stats.declinedCluster || 0) + 1;
            if (!this._warnedCluster || Date.now() - this._warnedCluster > 60e3) {
              this._warnedCluster = Date.now();
              this.log(`[${this.name}] not taking llm_chat bids: model cluster unhealthy (${ch.reason})`);
            }
            return dbg(`cluster unhealthy: ${ch.reason}`);
          }
        }
        // bids carry only the public, priced parameters (msg.price); the job's args come with the run request
        ref = priceRef(this.pricing, msg.tool, msg.price);
        if (modelKind(msg.tool)) {
          // pin the exact model we will run: it becomes part of the escrow specHash
          model = this.modelFor(msg.tool, ref.pub, msg.want);
          if (!model) {
            this.stats.declinedModel += 1;
            return dbg(`no matching model (wanted ${JSON.stringify(msg.want || null).slice(0, 80)}, bid ${JSON.stringify(msg.price || null).slice(0, 80)})`);
          }
          ref = priceRef(this.pricing, msg.tool, { ...ref.pub, model: model.id });
        }
        if (msg.tool === "llm_chat" && model) {
          const fit = this.llmFitFor(model.id, ref.pub, Number(msg.deadlineSec) || 600);
          if (!fit.ok) {
            this.stats.declinedDeadline = (this.stats.declinedDeadline || 0) + 1;
            this.log(`[${this.name}] bid ${msg.bidId} declined: estimated ${fit.estTotalSec}s exceeds deadline budget ${fit.usableSec}s (pp=${fit.pp}, tg=${fit.tg})`);
            const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: "deadline", bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ts: Date.now() });
            await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
            return;
          }
          if (fit.cappedMaxTokens < ref.pub.max_tokens) {
            cappedMaxTokens = fit.cappedMaxTokens;
          }
        }
        const priceRefForQuote = cappedMaxTokens != null ? priceRef(this.pricing, msg.tool, { ...ref.pub, max_tokens: cappedMaxTokens }) : ref;
        priceUsd = ceil6(priceRefForQuote.refUsd * this.askRatio(msg.tool, model && model.id));
      }
    } catch (e) {
      return dbg(`could not price the bid: ${e && e.message}`);
    }
    if (msg.maxPriceUsd < priceUsd) {
      this.stats.declinedLow += 1;
      this.log(`[${this.name}] bid ${msg.bidId} ${msg.tool} $${msg.maxPriceUsd} < my ask $${priceUsd}: not accepted`);
      return;
    }
    if (msg.disputable && msg.tool !== "host" && !(await this.canTakeDisputable(msg.wallet, priceUsd).catch(() => false))) {
      this.stats.declinedNoDeposit = (this.stats.declinedNoDeposit || 0) + 1;
      if (!this._warnedDeposit || Date.now() - this._warnedDeposit > 10 * 60e3) {
        this._warnedDeposit = Date.now();
        this.log(`[${this.name}] bid ${msg.bidId} wants a disputable job; my deposit is below the escrow's dispute requirement, so I can only take non-disputable jobs (stake with: cod-node worker --stake USD, or start-earning --stake USD)`);
      }
      // launch L-12: say so (signed) instead of silence, so the buyer can explain or re-bid as non-disputable
      const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: "no_deposit", bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ts: Date.now() });
      await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
      return;
    }
    {
      const { hop, root } = bidChain(msg);
      this.bidCtx ||= new Map(); this.serving ||= new Map(); this.maxHop ||= 10; // (tests build providers without the constructor)
      const why = hop > this.maxHop ? "max_hop" : root && ([...this.serving.values()].some((x) => x.root === root) || this.ownChain?.(root)) ? "loop" : null;
      if (why) {
        this.stats[why === "loop" ? "declinedLoop" : "declinedMaxHop"] = (this.stats[why === "loop" ? "declinedLoop" : "declinedMaxHop"] || 0) + 1;
        this.log(`[${this.name}] bid ${msg.bidId} declined: ${why === "loop" ? `agent-chain loop (this node is already working on chain ${root})` : `agent-chain hop ${hop} > max ${this.maxHop}`}`);
        const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: why, bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ts: Date.now() });
        await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
        return;
      }
      this.bidCtx.set(msg.bidId, { hop, root });
      for (const k of this.bidCtx.keys()) { if (this.bidCtx.size <= 4000) break; this.bidCtx.delete(k); }
    }
    if (busyWhy) {
      // explicit, signed busy decline (queue depth included): the buyer waits and re-bids instead of reporting "no accept"
      if (declineReason === "daily_limit") this.stats.declinedDailyLimit = (this.stats.declinedDailyLimit || 0) + 1;
      else this.stats.declinedBusy = (this.stats.declinedBusy || 0) + 1;
      dbg(`declined (${declineReason}): ${busyWhy}`);
      const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: declineReason, bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ...this.load(), ts: Date.now() });
      await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
      return;
    }
    if (msg.tool !== "host" && !(await this.canCommitGas())) {
      this.stats.declinedNoGas = (this.stats.declinedNoGas || 0) + 1;
      const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: "no_gas", bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ts: Date.now() });
      await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
      return;
    }
    const b = await this.buyerRep(msg.wallet);
    if (Number(b.challengesLost) > this.maxBuyerLostChallenges) return; // serial frivolous challenger
    const pub = msg.tool === "host" ? ref.args : ref.pub;
    // R6-2: accepts were never removed and a bid's expiresAt is the bidder's choice: free wallets at 5 bids/s grew this map
    // forever. The window is capped at 1 h (+15 min to fund) and expired accepts are dropped once the map is large.
    if (this.mining && this.mining.settings().enabled && msg.tool !== "host") {
      const runHint = this.miningRunHint(msg.tool, ref && ref.pub);
      if (!this.mining.fitsDeadline({ deadlineSec: Number(msg.deadlineSec) || 600, runSec: runHint })) {
        this.stats.declinedMiningDeadline = (this.stats.declinedMiningDeadline || 0) + 1;
        this.log(`[${this.name}] bid ${msg.bidId} not accepted: mining mode load + run estimate does not fit the job deadline`);
        return dbg("mining deadline");
      }
    }
    if (msg.tool !== "host") {
      const low = await this.gasCostProblem(units(priceUsd));
      if (low) {
        this.log("[" + this.name + "] bid " + msg.bidId + " declined: " + low);
        const dec = await signOffer(this.signer, { v: 1, kind: "decline", reason: "below_gas_cost", bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, ts: Date.now() });
        await this.p2p.request(msg.peerId, PROTO.market, dec, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch(() => {});
        return;
      }
    }
    this.accepted.set(msg.bidId, { peerId: msg.peerId, priceUsd, priceKey: msg.tool === "host" ? ref.specHash : stableKey(pub), buyer: msg.wallet.toLowerCase(), tool: msg.tool, until: Math.min(Number(msg.expiresAt), Date.now() + 3600e3) + 15 * 60e3 });
    this.pruneAccepted();
    this.stats.accepted += 1;
    // the signed accept names the priced parameters, so the buyer's fill can prove the reference price
    // jobKey: single-use X25519 key (private half in memory only) the buyer encrypts its job arguments to; the signed accept
    // authenticates it. attestation: only present when this worker really reports TEE attestation (stub, see docs/privacy.md).
    let jobKey = null;
    try {
      jobKey = this.encrypt && msg.tool !== "host" ? this.jobKeys.issue({ peerId: msg.peerId, ttlMs: Math.max(60e3, Math.min(Number(msg.expiresAt), Date.now() + 3600e3) + 15 * 60e3 - Date.now()), cls: this.isKnownBuyer(msg.wallet) ? null : "bid" }) : null;
    } catch {
      return dbg("job key table full");
    }
    const att = msg.tool !== "host" ? this.attestationReport() : null;
    const acc = await signOffer(this.signer, { v: 1, kind: "accept", bidId: msg.bidId, peerId: this.p2p.peerId, wallet: this.address, chainId: this.cfg.chainId, priceUsd, ...(msg.tool === "host" ? { specHash: ref.specHash } : { price: pub }), model, ...(bundleModels ? { bundleModels, bundleProto: BUNDLE_PROTO } : {}), ...(cappedMaxTokens != null ? { cappedMaxTokens } : {}), ...(jobKey ? { jobKey } : {}), ...(att ? { attestation: att } : {}), llmProto: "1.1", llmStream: true, addrs: this.p2p.addrs(), ts: Date.now() });
    await this.p2p.request(msg.peerId, PROTO.market, acc, { timeoutMs: 10000, addrs: this.bidAddrs(msg) }).catch((e) => this.diskFull(e) || this.log(`[${this.name}] accept not delivered to ${String(msg.peerId).slice(-6)} (${Array.isArray(msg.addrs) ? msg.addrs.length : 0} addrs in the bid${process.env.COD_DEBUG_BIDS && Array.isArray(msg.addrs) ? ": " + msg.addrs.slice(0, 8).map((a) => String(a).replace(/\/p2p\/.*/, "")).join(" ") : ""}): ${e.name || "Error"}: ${e.message}${e.cause && e.cause.message ? " (" + e.cause.message + ")" : ""}`));
  }
  /** reputation.buyers(wallet), cached for a minute (a buyer bidding repeatedly costs one RPC call). */
  async buyerRep(wallet) {
    this.repCache = this.repCache || new Map();
    const k = wallet.toLowerCase(), hit = this.repCache.get(k);
    if (hit && Date.now() - hit.t < 60e3) return hit.v;
    const v = await this.c.reputation.buyers(wallet);
    if (this.repCache.size > 5000) this.repCache.clear();
    this.repCache.set(k, { t: Date.now(), v });
    return v;
  }
  /**
   * escrow.jobs / challenges lookups on behalf of a remote peer (R2-1): any peer can send a self-signed run / fetch / ack /
   * reveal / evidence request for a random id, and each used to cost one RPC call. Lookups are cached briefly (the buyer,
   * provider and spec of a job never change; chunked fetches hit the cache) and cache misses are rate-limited per peer and overall.
   */
  async remoteLookup(kind, id, from, fn, { fresh = false, ttlMs = 15000 } = {}) {
    this.lookupCache = this.lookupCache || new Map();
    const k = kind + ":" + id;
    const hit = this.lookupCache.get(k);
    if (!fresh && hit && Date.now() - hit.t < ttlMs) return hit.v;
    if (!this.rpcLimit) this.rpcLimit = new TokenBuckets();
    if (!this.rpcLimit.take("p:" + from, 30, 1) || !this.rpcLimit.take("*", 300, 30)) throw Object.assign(new Error("busy: too many requests, slow down"), { code: "busy" });
    const v = await fn();
    if (this.lookupCache.size > 5000) this.lookupCache.clear();
    this.lookupCache.set(k, { t: Date.now(), v });
    return v;
  }
  /** The bidder's addresses we are willing to dial (R1-3: no loopback / LAN / metadata targets on an internet node). */
  bidAddrs(msg) {
    const a = sanitizeDialAddrs(msg && msg.addrs, { lan: !!(this.p2p && this.p2p.opts && this.p2p.opts.lan) });
    return a.length ? a : undefined;
  }
  /** Wallets that funded an escrow with us (in memory, bounded): they get their own accept budget (R1-5). */
  noteFundedBuyer(wallet) {
    this.paidBuyers = this.paidBuyers || new Set();
    if (this.paidBuyers.size > 20000) this.paidBuyers.clear();
    this.paidBuyers.add(String(wallet).toLowerCase());
  }
  isKnownBuyer(wallet) {
    return !!(this.paidBuyers && this.paidBuyers.has(String(wallet).toLowerCase()));
  }
  pruneAccepted(max = 20000) {
    if (this.accepted.size <= max / 2) return;
    const now = Date.now();
    for (const [k, a] of this.accepted) if (!(a.until > now)) this.accepted.delete(k);
    // still too many (unexpired flood): drop the oldest accepts of buyers that never funded a job with us
    for (const [k, a] of this.accepted) { if (this.accepted.size <= max) break; if (!this.isKnownBuyer?.(a.buyer)) this.accepted.delete(k); }
  }
  /** Price agreed for a bid; `key` = the session specHash (host) or stableKey(publicArgs) of the job args. */
  acceptedPrice(bidId, key, buyer) {
    const a = bidId && this.accepted.get(bidId);
    if (!a || a.until < Date.now() || a.priceKey !== key || a.buyer !== String(buyer).toLowerCase()) return null;
    return a.priceUsd;
  }
  async publishPrices(update) {
    Object.assign(this.pricing.tools, update);
    await this.p2p.publish(TOPICS.prices, await signOffer(this.signer, { v: 1, kind: "prices", peerId: this.p2p.peerId, wallet: this.address, ts: Date.now(), prices: update }));
  }
  // ------------------------------------------------------------ TEE attestation (stub) + encrypted payloads
  /**
   * TEE attestation evidence this worker reports, or null. STUB: nothing here produces evidence; a provider on
   * confidential-compute hardware (SEV-SNP, TDX, H100 CC) supplies it as the `attestation` option or as a JSON file
   * named by COD_TEE_ATTESTATION_FILE: { type, report, reportData } where reportData must be sha256(jobKey) so the
   * evidence is bound to the key the buyer encrypts to. Buyers verify it with a pluggable verifier (see Buyer).
   */
  attestationReport() {
    if (this.attestationOpt) return typeof this.attestationOpt === "function" ? this.attestationOpt() : this.attestationOpt;
    const f = this.workerEnv && this.workerEnv.COD_TEE_ATTESTATION_FILE;
    if (!f) return null;
    try {
      const a = JSON.parse(fs.readFileSync(f, "utf8"));
      return a && typeof a.type === "string" ? a : null;
    } catch {
      return null;
    }
  }
  /** Find the single-use key an envelope is addressed to and decrypt it. Throws (code bad_seal / no_key) instead of returning garbage. */
  openSealed(env, aad, from, { consume = false } = {}) {
    if (!SEAL.isSealed(env)) throw Object.assign(new Error("malformed encrypted payload"), { code: "bad_seal" });
    const k = this.jobKeys.get(env.kid);
    if (!k || (k.peerId && k.peerId !== from)) throw Object.assign(new Error("no such job key (expired, already used, or issued to another peer): ask for a new accept/quote"), { code: "no_key" });
    const plain = SEAL.open(env, k.priv, aad);
    if (consume) this.jobKeys.consume(env.kid);
    return plain;
  }
  /** Price quote for a sealed job: the buyer sends only the public (priced) fields and gets this provider's single-use job key. */
  quoteSealed(req, from) {
    if (!this.encrypt) throw Object.assign(new Error("this worker does not offer encrypted jobs"), { code: "no_encryption" });
    // each quote mints a job key (memory, CPU): rate-limited per peer and overall (R1-2)
    if (!this.quoteLimit) this.quoteLimit = new TokenBuckets();
    if (!this.quoteLimit.take("p:" + from, 10, 1) || !this.quoteLimit.take("*", 100, 20)) throw Object.assign(new Error("too many quotes: slow down"), { code: "busy" });
    const tool = String(req.tool || "");
    const pol = this.policy();
    if (tool === BUNDLE_TOOL) {
      const ref = priceRef(this.pricing, BUNDLE_TOOL, req.price);
      if (ref.pub.tasks.length > maxBundleTasks()) throw Object.assign(new Error("bundle exceeds max tasks"), { code: "bundle_too_large" });
      const pinnedTasks = [], taskPrices = [], bundleModels = [];
      for (const item of ref.pub.tasks) {
        if (!pol.allowedJobTypes.includes(item.tool) || !this.capsNow.runnable.includes(item.tool)) throw Object.assign(new Error(`${item.tool} is not offered by this worker`), { code: "not_offered" });
        let tRef = priceRef(this.pricing, item.tool, item.price);
        let tModel = null;
        if (modelKind(item.tool)) {
          tModel = this.modelFor(item.tool, tRef.pub, req.want && typeof req.want === "object" ? req.want : {});
          if (!tModel) throw Object.assign(new Error(`${item.tool}: model ${tRef.pub.model || "(any)"} is not offered by this worker`), { code: "not_offered" });
          tRef = priceRef(this.pricing, item.tool, { ...tRef.pub, model: tModel.id });
        }
        bundleModels.push(tModel ? tModel.id : null);
        pinnedTasks.push({ tool: item.tool, price: tRef.pub });
        taskPrices.push(ceil6(tRef.refUsd * this.askRatio(item.tool, tModel && tModel.id)));
      }
      const priceUsd = sumTaskPricesUnits(taskPrices, { mode: "ceil6" }).totalUsd;
      const att = this.attestationReport();
      return { tool, price: { v: 1, tasks: pinnedTasks }, model: null, bundleModels, bundleProto: BUNDLE_PROTO, priceUsd, referenceUsd: ref.refUsd, askRatio: ref.refUsd > 0 ? ceil6(priceUsd / ref.refUsd) : 1, priceUnits: units(priceUsd).toString(), wallet: this.address, deadlineSec: 600, jobKey: this.jobKeys.issue({ peerId: from, cls: "quote" }), ...(att ? { attestation: att } : {}), llmProto: "1.1", llmStream: true, tip: this.tipInfo() };
    }
    if (!pol.allowedJobTypes.includes(tool) || !this.capsNow.runnable.includes(tool)) throw Object.assign(new Error(`${tool} is not offered by this worker`), { code: "not_offered" });
    let ref = priceRef(this.pricing, tool, req.price);
    let model = null;
    if (modelKind(tool)) {
      model = this.modelFor(tool, ref.pub, req.want && typeof req.want === "object" ? req.want : {});
      if (!model) throw Object.assign(new Error(`${tool}: model ${ref.pub.model || "(any)"} is not offered by this worker`), { code: "not_offered" });
      ref = priceRef(this.pricing, tool, { ...ref.pub, model: model.id });
    }
    let cappedMaxTokens = null;
    if (tool === "llm_chat" && model) {
      const fit = this.llmFitFor(model.id, ref.pub, Number(req.deadlineSec) || 600);
      if (fit.ok && fit.cappedMaxTokens < ref.pub.max_tokens) cappedMaxTokens = fit.cappedMaxTokens;
    }
    const pricedRef = cappedMaxTokens != null ? priceRef(this.pricing, tool, { ...ref.pub, max_tokens: cappedMaxTokens }) : ref;
    const ratio = this.askRatio(tool, model && model.id);
    const priceUsd = ceil6(pricedRef.refUsd * ratio);
    const att = this.attestationReport();
    return { tool, price: ref.pub, model, priceUsd, referenceUsd: pricedRef.refUsd, askRatio: ratio, priceUnits: units(priceUsd).toString(), wallet: this.address, deadlineSec: 600, ...(cappedMaxTokens != null ? { cappedMaxTokens } : {}), jobKey: this.jobKeys.issue({ peerId: from, cls: "quote" }), ...(att ? { attestation: att } : {}), llmProto: "1.1", llmStream: true, tip: this.tipInfo() };
  }
  /** Quote tip line: names this deployment's tip recipient (chain.json tipRecipient), never a hardcoded wallet. */
  tipInfo() {
    const to = this.cfg && ethers.isAddress(this.cfg.tipRecipient) && this.cfg.tipRecipient !== ethers.ZeroAddress ? ethers.getAddress(this.cfg.tipRecipient) : null;
    return { bps: 200, ...(to ? { to } : {}), note: `2% tip is deducted in-contract from the provider payout and sent to ${to || "the tip recipient set in the escrow contract"}` };
  }
  // ------------------------------------------------------------ jobs
  llmFitFor(modelId, pub, deadlineSec = 600) {
    const dec = Number((modelId && (this.decodePerf?.[modelId] || this.perf?.[modelId])) || 0);
    const pr = Number((modelId && this.promptPerf?.[modelId]) || 0);
    const loadSec = this.mining && this.mining.settings().enabled ? Number(this.mining.expectedLoadSec?.() || 0) : 0;
    const cfg = (this.capsNow && this.capsNow.config) || {};
    const hardCapSec = BK.jobTimeLimitSec(cfg, 3600, { tool: "llm_chat" });
    return JOBS.estimateLlmFit({
      inputChars: Number(pub && pub.input_chars) || 0,
      maxTokens: Number(pub && pub.max_tokens) || 2048,
      deadlineSec: Number(deadlineSec) || 600,
      decodeTps: dec,
      promptTps: pr,
      loadSec,
      hardCapSec,
    });
  }
  miningRunHint(tool, args) {
    if (tool !== "llm_chat") return 60;
    const model = args && args.model;
    const tps = Number((model && (this.decodePerf[model] || this.perf[model])) || 0);
    const tokens = Number(args && args.max_tokens) > 0 ? Number(args.max_tokens) : 256;
    if (tps > 0) return Math.min(600, Math.max(5, tokens / tps));
    return 60;
  }
  async unloadMiningModels() {
    const lms = this.capsNow && this.capsNow.backends && this.capsNow.backends.lmstudio;
    const config = (this.capsNow && this.capsNow.config) || {};
    if (!lms || !Array.isArray(lms.models) || !lms.models.length) return;
    const models = lms.models.map((id) => ({ publicId: id, backendId: BK.backendModelId ? BK.backendModelId(lms, id) : id }));
    await VU.unloadModels({ models, config, lmsProbe: lms, gamingCfg: config.gaming || {}, env: this.workerEnv });
  }

  quoteFor(tool, args) {
    const pol = this.policy();
    if (tool === BUNDLE_TOOL) {
      const tasks = normalizeBundleTasks(args && args.tasks, this.pricing, { maxTasks: maxBundleTasks() });
      const normTasks = [], taskPrices = [], taskRefs = [], bundleModels = [];
      for (const t of tasks) {
        if (!pol.allowedJobTypes.includes(t.tool) || !this.capsNow.runnable.includes(t.tool)) throw Object.assign(new Error(`${t.tool} is not offered by this worker`), { code: "not_offered" });
        let tRef = reference(this.pricing, t.tool, t.args);
        let tModel = null;
        if (modelKind(t.tool)) {
          tModel = this.modelFor(t.tool, tRef.args, {});
          if (!tModel) throw Object.assign(new Error(`${t.tool}: model ${tRef.args.model || "(any)"} is not offered by this worker`), { code: "not_offered" });
          tRef = reference(this.pricing, t.tool, { ...tRef.args, model: tModel.id });
        }
        normTasks.push({ tool: t.tool, args: tRef.args });
        bundleModels.push(tModel ? tModel.id : null);
        taskRefs.push(tRef.refUsd);
        taskPrices.push(ceil6(tRef.refUsd * this.askRatio(t.tool, tModel && tModel.id)));
      }
      const priceUsd = sumTaskPricesUnits(taskPrices, { mode: "ceil6" }).totalUsd;
      const referenceUsd = sumTaskPricesUnits(taskRefs, { mode: "round6" }).totalUsd;
      return { tool, args: { v: 1, tasks: normTasks }, model: null, bundleModels, bundleProto: BUNDLE_PROTO, capBit: capBitForBundle(normTasks), priceUsd, referenceUsd, askRatio: referenceUsd > 0 ? ceil6(priceUsd / referenceUsd) : 1, priceUnits: units(priceUsd).toString(), wallet: this.address, specHash: bundleSpecHash(normTasks), deadlineSec: 600, llmProto: "1.1", llmStream: true, tip: this.tipInfo() };
    }
    if (!pol.allowedJobTypes.includes(tool) || !this.capsNow.runnable.includes(tool)) throw Object.assign(new Error(`${tool} is not offered by this worker`), { code: "not_offered" });
    let ref = reference(this.pricing, tool, args);
    let model = null;
    if (modelKind(tool)) {
      model = this.modelFor(tool, ref.args, {});
      if (!model) throw Object.assign(new Error(`${tool}: model ${ref.args.model || "(any)"} is not offered by this worker`), { code: "not_offered" });
      ref = reference(this.pricing, tool, { ...ref.args, model: model.id }); // pin the exact model (part of the specHash)
    }
    const ratio = this.askRatio(tool, model && model.id);
    const priceUsd = ceil6(ref.refUsd * ratio); // this provider's ask (take-it price)
    return { tool, args: ref.args, model, priceUsd, referenceUsd: ref.refUsd, askRatio: ratio, priceUnits: units(priceUsd).toString(), wallet: this.address, specHash: ref.specHash, deadlineSec: 600, llmProto: "1.1", llmStream: true, tip: this.tipInfo() };
  }
  /**
   * COD-198: can this provider commit a result on-chain? Yes if its wallet holds at least GasRouter's minEth floor,
   * or a gas relayer is configured / listed on the DHT. A gasless provider with no relayer can do the work but cannot
   * commit it, so the buyer's escrow would sit Funded until the deadline. Cached 60 s. Unknown (RPC error) = can.
   */
  async canCommitGas() {
    if (!this.gas || typeof this.gas.gasless !== "function") return true;
    const now = Date.now();
    if (this._gasCan && now - this._gasCan.t < 60000) return this._gasCan.ok;
    let ok = true;
    try {
      if (await this.gas.gasless()) {
        const c = await this.gas.relayerCandidates().catch((e) => (e && e.code === "no_gas" ? [] : null));
        ok = c === null ? true : c.length > 0;
      }
    } catch {
      ok = true;
    }
    this._gasCan = { t: now, ok };
    if (!ok && (!this._warnedNoGas || now - this._warnedNoGas > 10 * 60e3)) {
      this._warnedNoGas = now;
      this.log(`[${this.name}] not taking jobs: wallet ${this.address} has less than ${ethers.formatEther(this.gas.minEth)} ETH for gas and no gas relayer is reachable, so results could not be committed. Add a little Base ETH for gas to ${this.address} (about 0.0001 ETH is plenty) or set COD_RELAYER to a gas relayer.`);
    }
    return ok;
  }

  async gasCostProblem(amount) {
    const low = await belowGasCost(this.gas, amount);
    if (!low) return null;
    this.stats.declinedBelowGasCost = (this.stats.declinedBelowGasCost || 0) + 1;
    return "below_gas_cost: payout $" + usd(low.net) + " after the 2% tip is less than the estimated commit gas $" + low.costUsd.toFixed(6);
  }

  // ------------------------------------------------------------ capacity holds (issue #19)
  // An accept promises nothing about capacity (many bids can be accepted at once), so the buyer asks for a
  // short HOLD before it locks any USDC. The hold counts as a busy slot for every other bid / hold / run, is
  // consumed by that buyer's run, and expires by itself. A busy or paused provider refuses here, while
  // nothing is locked yet, instead of refusing a run after the escrow is Funded.
  /** Queue depth for buyers: jobs running, slots held for buyers about to lock, and the owner's concurrency cap. */
  load() {
    let max = null;
    try {
      max = this.policy().maxConcurrentJobs;
    } catch {}
    return { running: (this.gate && this.gate.running && this.gate.running.size) || 0, held: this.heldCount(), max };
  }
  heldCount(exceptKey = null) {
    const now = Date.now();
    this.holds = this.holds || new Map();
    for (const [k, h] of this.holds) if (h.until <= now) { this.holds.delete(k); this.holdStrike(h); } // lapsed unused
    let n = 0;
    for (const k of this.holds.keys()) if (k !== exceptKey) n++;
    return n;
  }
  holdKey(from, specHash) {
    return `${from}:${specHash}`;
  }
  /** A hold that lapsed or was released without a run (R1-1b): too many in 10 min and that peer / wallet gets no more holds for a while. */
  holdStrike(h) {
    if (!h) return;
    this.holdStrikes = this.holdStrikes || new Map();
    const now = Date.now();
    for (const k of [h.peerId && "p:" + h.peerId, h.wallet && "w:" + h.wallet]) {
      if (!k) continue;
      const arr = (this.holdStrikes.get(k) || []).filter((t) => now - t < 10 * 60e3);
      arr.push(now);
      this.holdStrikes.set(k, arr);
    }
    if (this.holdStrikes.size > 20000) this.holdStrikes.clear();
  }
  holdBanned(peerId, wallet) {
    const now = Date.now();
    const n = (k) => ((this.holdStrikes && this.holdStrikes.get(k)) || []).filter((t) => now - t < 10 * 60e3).length;
    return n("p:" + peerId) >= 3 || (wallet && n("w:" + wallet) >= 3);
  }
  /** USDC balance of a would-be buyer, cached 30 s (a hold must be backed by a wallet that can pay for it). */
  async buyerBalance(wallet) {
    if (!this.c || !this.c.usdc || !this.c.usdc.balanceOf) return null;
    this.balCache = this.balCache || new Map();
    const hit = this.balCache.get(wallet);
    if (hit && Date.now() - hit.t < 30e3) return hit.v;
    const v = await this.c.usdc.balanceOf(wallet).catch(() => null);
    if (this.balCache.size > 5000) this.balCache.clear();
    this.balCache.set(wallet, { t: Date.now(), v });
    return v;
  }
  async reserve(req, from) {
    if (!req || !/^[A-Za-z0-9]{3,200}$/.test(String(from || ""))) throw new Error("bad reserve request");
    const tool = String(req.tool || "");
    const bid = req.bidId ? this.accepted.get(req.bidId) : null;
    if (req.bidId && (!bid || bid.until < Date.now() || bid.peerId !== from || bid.tool !== tool)) throw Object.assign(new Error("no accepted bid for this reserve"), { code: "no_accept" });
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(req.specHash || ""))) throw new Error("bad reserve request: specHash");
    const key = this.holdKey(from, req.bidId || req.specHash); // one hold per bid: parallel jobs with identical specs each need their own slot
    this.holds = this.holds || new Map();
    // R1-1: a hold pins capacity for free, so it must be backed by a wallet: the buyer of an accepted bid, or a signed hold_auth
    // (direct quotes). Without one the answer is advisory only (ok, but no slot is held: the run may still find us busy).
    let wallet = bid ? bid.buyer : null;
    if (!wallet && req.auth) {
      try {
        checkBuyerAuth(req.auth, { kind: "hold_auth", id: String(req.specHash).toLowerCase(), from, buyer: req.auth.wallet, cfg: this.cfg });
        wallet = String(req.auth.wallet).toLowerCase();
      } catch (e) {
        throw Object.assign(new Error("bad reserve request: " + e.message), { code: "forbidden" });
      }
    }
    if (tool !== BUNDLE_TOOL && !this.capsNow.runnable.includes(tool)) throw Object.assign(new Error(`not accepting: ${tool} is not offered by this worker`), { code: "policy" });
    if (tool === BUNDLE_TOOL && !this.capsNow.runnable.length) throw Object.assign(new Error("not accepting: no runnable tools on this worker"), { code: "policy" });
    if (tool !== "host" && wallet) {
      const amount = bid ? units(bid.priceUsd) : (req.priceUsd != null && Number.isFinite(Number(req.priceUsd)) && Number(req.priceUsd) > 0 ? units(req.priceUsd) : null);
      if (amount != null) {
        const low = await this.gasCostProblem(amount);
        if (low) throw Object.assign(new Error(low), { code: "below_gas_cost" });
      }
    }
    if (!(await this.canCommitGas())) throw Object.assign(new Error("no_gas: this provider cannot pay gas to commit a result and no gas relayer is reachable"), { code: "no_gas" });
    // Issue #21: a prompt that cannot fit the model's context window is refused HERE, before the buyer locks USDC
    // (the same byte-based estimate / exact tokenizer count the run uses), not after the escrow is Funded.
    let pfArgs = req.args;
    if (req.sealedArgs) pfArgs = tool === "llm_chat" ? this.openSealed(req.sealedArgs, SEAL.reserveAad(tool, req.specHash), from).args : undefined; // not consumed: the run uses the same key
    else if (pfArgs !== undefined && this.refusePlaintext) throw Object.assign(new Error("plaintext job arguments are refused by this worker: send them encrypted (sealedArgs)"), { code: "plaintext_refused" });
    // Parked (idle-unloaded) models are pre-checked too, estimate-only, so a buyer cannot get an oversized prompt past the
    // "nothing was locked" refusal just because the model is parked. No backend call is made while it is parked.
    if (tool === "llm_chat" && pfArgs && typeof pfArgs === "object") {
      const parked = !!(this.gaming && this.gaming.isParked(pfArgs.model));
      const pf = await JOBS.preflightLlm(pfArgs, { config: this.capsNow.config, caps: { backends: this.capsNow.backends }, localOnly: parked });
      if (!pf.ok) throw Object.assign(new Error(pf.message), { code: "too_long" });
    }
    if (!wallet) {
      const why = this.gate.check(tool, this.heldCount());
      if (why) throw Object.assign(new Error("not accepting: " + why), { code: /busy/.test(why) ? "busy" : "policy" });
      return { ok: true, holdSec: 0, advisory: true };
    }
    if (!this.holds.has(key)) {
      if (this.holdBanned(from, wallet)) throw Object.assign(new Error("not accepting: busy (too many unused holds from this buyer; fund the jobs you hold)"), { code: "busy" });
      const need = units(bid ? bid.priceUsd : 0.0001);
      const bal = await this.remoteLookup("bal", wallet, from, () => this.buyerBalance(wallet), { ttlMs: 30000 }); // R2-1: rate-limited per peer
      if (bal != null && bal < need) throw Object.assign(new Error("not accepting: the buyer wallet cannot pay for this job"), { code: "policy" });
    }
    // (everything below runs without an await: check-and-set of the hold is atomic)
    if (!this.holds.has(key)) {
      let n = 0, nw = 0;
      for (const h of this.holds.values()) { if (h.peerId === from) n++; if (h.wallet === wallet) nw++; }
      if (n >= 3 || nw >= 3) throw Object.assign(new Error("not accepting: too many holds from this buyer"), { code: "busy" });
    }
    const why = this.gate.check(tool, this.heldCount(key));
    if (why) throw Object.assign(new Error("not accepting: " + why), { code: /busy/.test(why) ? "busy" : "policy" });
    this.holds.set(key, { peerId: from, wallet, until: Date.now() + HOLD_MS });
    this.stats.holds = (this.stats.holds || 0) + 1;
    return { ok: true, holdSec: Math.round(HOLD_MS / 1000) };
  }
  async onJob(req, from, streamIo = null) {
    try {
      return await this.onJobInner(req, from, streamIo);
    } catch (e) {
      // A run refused before it was admitted (bad auth, escrow not funded, wrong spec, busy ...) gives its capacity hold back
      // at once instead of pinning a slot for HOLD_MS. After admission the hold is already consumed, so this is then a no-op.
      if (req && req.type === "run" && this.holds && req.auth && req.auth.peerId === from) this.holds.delete(this.holdKey(from, String(req.bidId || req.specHash || "")));
      throw e;
    }
  }
  /** X-4: the jobs this node is serving right now, with their agent-chain position, price and escrow deadline. */
  servingCtx() { return [...(this.serving || new Map()).values()]; }
  async onJobInner(req, from, streamIo = null) {
    if (req.type === "quote") {
      let quoted;
      if (req.price !== undefined && req.args === undefined) quoted = this.quoteSealed(req, from);
      else {
        if (this.refusePlaintext) throw Object.assign(new Error("plaintext job arguments are refused by this worker: ask for a sealed quote (price)"), { code: "plaintext_refused" });
        quoted = this.quoteFor(req.tool, req.args);
      }
      if (quoted.tool !== "host") {
        const low = await this.gasCostProblem(units(quoted.priceUsd));
        if (low) throw Object.assign(new Error(low), { code: "below_gas_cost" });
      }
      return quoted;
    }
    if (req.type === "ack") return this.ackResult(req, from);
    if (req.type === "reserve") return this.reserve(req, from);
    if (req.type === "unreserve") {
      const k = this.holdKey(from, String(req.bidId || req.specHash || ""));
      if (this.holds && this.holds.has(k)) { this.holdStrike(this.holds.get(k)); this.holds.delete(k); }
      return { ok: true };
    }
    if (req.type === "reveal") return this.reveal(req, from);
    if (req.type === "fetch") return this.fetchResult(req, from);
    if (req.type === "cancel") return this.cancelUnrunJob(req, from);
    if (req.type !== "run") throw new Error("unknown request");
    const id = canonId(req.jobId);
    if (!req.auth || req.auth.peerId !== from || !verifyOfferSig(req.auth)) throw Object.assign(new Error("not authorized: run needs the buyer's signed run_auth"), { code: "forbidden" });
    this.inflight = this.inflight || new Set();
    if (this.inflight.has(id) || this.results.has(id) || this.savedResult(id)) throw Object.assign(new Error(`job #${id} is already running or delivered`), { code: "duplicate" });
    if (this.cancelledJobs && this.cancelledJobs.has(id)) throw Object.assign(new Error(`job #${id} was cancelled by the buyer`), { code: "cancelled" });
    // Encrypted run: the arguments (and the buyer's result key) are inside req.sealed; legacy peers send req.args in clear.
    let args = req.args, ctx = { resultKey: null, kid: null, private: req.private === true };
    if (req.sealed !== undefined) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(String(req.specHash || ""))) throw new Error("bad run request: specHash");
      const plain = this.openSealed(req.sealed, SEAL.argsAad(String(req.tool), req.specHash), from);
      args = plain && plain.args;
      if (!plain || !SEAL.isPubHex(plain.resultKey)) throw Object.assign(new Error("encrypted run request carries no result key"), { code: "bad_seal" });
      ctx = { ...ctx, resultKey: plain.resultKey, kid: req.sealed.kid };
    } else if (this.refusePlaintext) throw Object.assign(new Error("plaintext job arguments are refused by this worker: send them encrypted (sealed)"), { code: "plaintext_refused" });
    const q = this.quoteFor(req.tool, args);
    if (ctx.kid && q.specHash !== req.specHash) throw Object.assign(new Error("encrypted arguments do not match the specHash of the run request"), { code: "spec_mismatch" });
    const j = await this.remoteLookup("job", id, from, () => this.c.escrow.jobs(id), { fresh: true });
    checkBuyerAuth(req.auth, { kind: "run_auth", id, from, buyer: j.buyer, cfg: this.cfg });
    if (j.provider.toLowerCase() !== this.address.toLowerCase()) throw new Error("escrow job is not for this provider");
    if (JOB_STATUS[Number(j.status)] !== "Funded") throw new Error("escrow job is not funded");
    if (j.specHash !== q.specHash) throw new Error("escrow specHash does not match the request");
    if (Number(j.capBit) !== capBitForJob(q.tool, q.args)) throw new Error("escrow capability class does not match the tool (it selects dispute verifiers)");
    this.noteFundedBuyer(j.buyer); // a real, funded escrow from this buyer: own accept budget from now on (R1-5)
    const agreed = this.acceptedPrice(req.bidId, stableKey(publicArgs(q.tool, q.args)), j.buyer) ?? q.priceUsd; // market fill price, else my ask
    if (j.amount < units(agreed)) throw new Error(`escrow amount below the agreed price ($${usd(j.amount)} < $${agreed})`);
    const parkedReloadSec = q.tool === "llm_chat" && this.gaming && this.gaming.isParked(q.args && q.args.model) ? this.gaming.reloadBudgetSec() : 0;
    if (this.mining && this.mining.settings().enabled && !this.mining.fitsDeadline({ deadlineAt: Number(j.deadline), runSec: this.miningRunHint(q.tool, q.args) })) {
      const e = new Error("deadline too close for mining mode to pause the miner, load the model and run the job");
      this.refundUnrun(id, e);
      throw e;
    }
    if (Number(j.deadline) < (await chainNow(this.chain)) + 30 + parkedReloadSec) {
      // Phase2 L-25: refused before admission, so hand the escrow back now (L-6 path, capped per hour) instead of leaving it
      // Funded until the deadline for the buyer to notice.
      const e = new Error(parkedReloadSec ? `deadline too close to reload parked model (need ${30 + parkedReloadSec}s)` : "deadline too close");
      this.refundUnrun(id, e);
      throw e;
    }
    // Reserve capacity under the owner's policy before any work (throws busy/policy; nothing is run).
    const hkey = this.holdKey(from, String(req.bidId || q.specHash));
    let slot;
    try {
      // other holds count as busy; ours is consumed in the same tick the slot is taken (else a parallel run sees it twice: hold + running)
      slot = await this.gate.admit(q.tool === BUNDLE_TOOL ? bundlePrimaryTool(q.args.tasks) : q.tool, () => this.heldCount(hkey), { onTake: () => this.holds && this.holds.delete(hkey) });
    } catch (e) {
      // Funded-run-after-hold race: if gaming mode paused between hold and funded run, refund the buyer at once.
      if (/gaming mode/i.test(String(e && e.message))) this.refundUnrun(id, e);
      throw e;
    } finally {
      if (this.holds) this.holds.delete(hkey);
    }
    // check-and-set with no await in between: parallel duplicates of the same escrow are refused
    if (this.inflight.has(id) || this.results.has(id) || this.savedResult(id)) {
      slot.release();
      throw Object.assign(new Error(`job #${id} is already running or delivered`), { code: "duplicate" });
    }
    this.inflight.add(id);
    { this.serving ||= new Map(); const bc = (this.bidCtx && this.bidCtx.get(String(req.bidId || ""))) || { hop: 1, root: null }; this.serving.set(id, { jobId: id, hop: bc.hop, root: bc.root || jobRoot(id), priceUsd: Number(usd(j.amount)), deadline: Number(j.deadline) }); }
    if (ctx.kid) this.jobKeys.consume(ctx.kid); // single use: the private half is gone before the job runs
    let miningHeld = false;
    try {
      if (this.mining && this.mining.settings().enabled) {
        const began = await this.mining.beginJob();
        if (!began.ok) {
          const e = new Error(began.error || "mining mode could not pause the miner");
          this.refundUnrun(id, e);
          throw e;
        }
        miningHeld = !began.skipped;
      }
      const tRun = Date.now();
      const out = await this.execJob(id, req, q, { ...ctx, deadline: Number(j.deadline), streamIo });
      if (miningHeld) await this.mining.endJob({ ok: true, runSec: (Date.now() - tRun) / 1000 });
      return out;
    } catch (e) {
      if (miningHeld) await this.mining.endJob({ ok: false }).catch(() => {});
      if (!this.results.has(id) && !this.jobs.has(id) && !/^content policy/.test(String(e.message))) this.refundUnrun(id, e);
      throw e;
    } finally {
      this.inflight.delete(id);
      this.serving?.delete(id);
      slot.release();
    }
  }
  /**
   * Audit #3 (node side): the buyer will not run a funded job (e.g. it asked for dispute protection and the escrow created
   * the job without it). With the buyer's signed cancel_auth the job is marked cancelled (a later run is refused) and the
   * escrow is handed back now through the rate-limited L-6 refund path (non-gasless providers; else the buyer refunds after
   * the deadline).
   */
  async cancelUnrunJob(req, from) {
    const id = canonId(req.jobId);
    const j = await this.remoteLookup("job", id, from, () => this.c.escrow.jobs(id), { fresh: true });
    checkBuyerAuth(req.auth, { kind: "cancel_auth", id, from, buyer: j.buyer, cfg: this.cfg });
    if (String(j.provider).toLowerCase() !== String(this.address).toLowerCase()) throw new Error("escrow job is not for this provider");
    const st = JOB_STATUS[Number(j.status)];
    if (st !== "Funded") return { ok: true, status: st, refunding: false };
    this.inflight = this.inflight || new Set();
    if (this.inflight.has(id) || this.results.has(id) || this.savedResult(id)) throw Object.assign(new Error(`job #${id} is already running or delivered`), { code: "duplicate" });
    this.cancelledJobs = this.cancelledJobs || new Set();
    if (this.cancelledJobs.size >= 1000) this.cancelledJobs.delete(this.cancelledJobs.values().next().value);
    this.cancelledJobs.add(id);
    const gasless = await this.gas.gasless().catch(() => true);
    if (!gasless) this.refundUnrun(id, new Error("cancelled by the buyer before the run"));
    return { ok: true, status: st, refunding: !gasless };
  }
  /** Launch L-8: compare this PC's clock with the chain's latest block time (Base: 2 s blocks) and tell the owner when it is off. */
  async checkClock() {
    const t0 = Date.now();
    const chainSec = await chainNow(this.chain);
    const skewSec = Math.round((t0 + (Date.now() - t0) / 2) / 1000 - chainSec);
    this.clockSkewSec = skewSec;
    if (Math.abs(skewSec) > 30) this.log(`[${this.name}] WARNING: this PC's clock is ${Math.abs(skewSec)} s ${skewSec > 0 ? "ahead of" : "behind"} the chain. Turn on automatic time sync (Windows: Settings > Time > Sync now; Linux: timedatectl set-ntp true); beyond ~3 min, bids from buyers are dropped and this PC gets no jobs.`);
    return skewSec;
  }
  /**
   * Launch L-6: the job could not run here (backend crashed / unreachable / model missing) and nothing was committed. Hand the
   * buyer's USDC back now (the contract lets the provider refund before the deadline) instead of leaving it locked until the
   * deadline (10 min by default) passes. Best effort, only when this wallet pays its own gas, capped per hour so jobs opened
   * just to make it fail cannot drain the provider's ETH. Content-policy refusals are excluded (attacker-chosen input).
   */
  refundUnrun(id, why) {
    const now = Date.now();
    this.refundLog = (this.refundLog || []).filter((t) => t > now - 3600e3);
    if (this.refundLog.length >= (Number(process.env.COD_PROVIDER_REFUNDS_PER_HOUR) || 20)) return;
    this.refundLog.push(now);
    (async () => {
      if (await this.gas.gasless()) return;
      const j = await this.c.escrow.jobs(id);
      if (JOB_STATUS[Number(j.status)] !== "Funded" || j.provider.toLowerCase() !== this.address.toLowerCase()) return;
      await (await this.c.escrow.refund(id)).wait();
      this.log(`[${this.name}] job #${id} could not run (${String(why && why.message).slice(0, 120)}); refunded the buyer's escrow`);
    })().catch((e) => this.log(`[${this.name}] job #${id}: refund after a failed run did not go through: ${e.shortMessage || e.message}`));
  }
  async execJob(id, req, q, ctx = {}) {
    req = { ...req, jobId: id };
    if (q.tool === BUNDLE_TOOL) {
      for (let i = 0; i < q.args.tasks.length; i++) {
        const t = q.args.tasks[i];
        const ft = await this.filter({ tool: t.tool, args: t.args });
        if (ft && ft.ok === false) throw new Error(`content policy (task #${i}): ${ft.reason || "blocked"}`);
      }
    } else {
      const f = await this.filter({ tool: q.tool, args: q.args });
      if (f && f.ok === false) throw new Error("content policy: " + (f.reason || "blocked"));
    }
    this.running = (this.running || 0) + 1;
    if (this.gaming) this.gaming.noteJobActivity();
    let result;
    const t0 = Date.now();
    if (q.tool === "llm_chat" && this.gaming && this.gaming.isParked(q.args && q.args.model)) {
      await this.gaming.ensureModelLoaded(q.args && q.args.model);
      const lms = this.capsNow && this.capsNow.backends && this.capsNow.backends.lmstudio;
      if (lms && Array.isArray(lms.parked)) lms.parked = lms.parked.filter((id) => id !== q.args.model);
    }
    // DEMO ONLY cheat "swap": run a different (cheaper) model but label the result as the one paid for
    const backends = await BK.probeAll(this.capsNow.config);
    let runArgs = q.args;
    if (this.cheat === "swap" && modelKind(q.tool)) {
      const other = modelCatalog(backends, {})[modelKind(q.tool)].find((m) => m.id !== q.args.model);
      if (other) runArgs = { ...q.args, model: other.id };
    }
    try {
      // Tie execution limit to the escrow deadline (with safety margin for delivery + settlement).
      const deadlineChain = Number(ctx.deadline || (this.serving && this.serving.get(id)?.deadline) || 0);
      const timeLimitSec = deadlineChain ? BK.jobTimeLimitSec(this.capsNow.config, deadlineChain - (await chainNow(this.chain)), { tool: q.tool }) : undefined;
      let deltaSeq = 0;
      const onDelta = ctx.streamIo && q.tool === "llm_chat" ? (delta) => {
        const seq = deltaSeq++;
        if (ctx.resultKey) {
          const sealed = SEAL.seal(delta, ctx.resultKey, SEAL.resultAad(String(req.jobId), "delta:" + seq));
          ctx.streamIo.send({ type: "delta", seq, sealed });
        } else {
          ctx.streamIo.send({ type: "delta", seq, delta });
        }
      } : null;
      if (q.tool === BUNDLE_TOOL) {
        const taskResults = [];
        for (let i = 0; i < q.args.tasks.length; i++) {
          const t = q.args.tasks[i];
          let taskLimitSec = timeLimitSec;
          if (deadlineChain) {
            const rem = deadlineChain - (await chainNow(this.chain));
            if (rem <= 15) throw Object.assign(new Error(`bundle deadline exceeded before task #${i} (${t.tool})`), { code: "timeout" });
            taskLimitSec = BK.jobTimeLimitSec(this.capsNow.config, rem, { tool: t.tool });
          }
          const tr = await JOBS.runJob({ id: `${req.jobId}:${i}`, tool: t.tool, args: t.args, ...(taskLimitSec ? { timeLimitSec: taskLimitSec } : {}) }, { config: this.capsNow.config, caps: { backends }, policy: this.policy(), perf: { ...this.perf, ...this.decodePerf }, promptPerf: { ...(this.promptPerf || {}) } });
          taskResults.push(tr);
        }
        result = buildBundleResult(q.specHash, taskResults);
      } else {
        result = await JOBS.runJob({ id: String(req.jobId), tool: q.tool, args: runArgs, ...(timeLimitSec ? { timeLimitSec } : {}) }, { config: this.capsNow.config, caps: { backends }, policy: this.policy(), perf: { ...this.perf, ...this.decodePerf }, promptPerf: { ...(this.promptPerf || {}) }, onDelta });
      }
    } finally {
      this.running -= 1;
      if (this.gaming) this.gaming.noteJobActivity();
    }
    if (runArgs !== q.args) result = { ...result, model: q.args.model };
    if (q.tool === "llm_chat" && result.usage && result.usage.completion_tokens > 0 && result.model) {
      const tps = result.usage.completion_tokens / Math.max(0.05, (Date.now() - t0) / 1000);
      this.perf[result.model] = this.perf[result.model] ? 0.7 * this.perf[result.model] + 0.3 * tps : tps; // measured, shown in offers
      // GPU-3: the backend's own decode rate (llama.cpp timings) sizes max_tokens to the job's time limit; the end-to-end rate above
      // undercounts on short answers (prompt time dominates), so it is only the fallback.
      const d = Number(result.decodeTps);
      if (d > 0) this.decodePerf[result.model] = this.decodePerf[result.model] ? 0.7 * this.decodePerf[result.model] + 0.3 * d : d;
      const p = Number(result.promptTps);
      if (p > 0) { this.promptPerf ||= {}; this.promptPerf[result.model] = this.promptPerf[result.model] ? 0.7 * this.promptPerf[result.model] + 0.3 * p : p; }
    }
    if (this.cheat === true) result = result.type === "text" ? { ...result, text: "lorem ipsum dolor sit amet (model was never run)" } : result.type === "json" ? { type: "json", value: { sha256: "0".repeat(64) } } : { ...result, base64: Buffer.from("not really an image").toString("base64") };
    // The on-chain commitment is the keccak of the plaintext result bytes (unchanged); what we STORE and DELIVER is the
    // result encrypted to the buyer's result key, so from here on nothing but ciphertext reaches disk, logs or the wire.
    const plainBytes = ethers.toUtf8Bytes(JSON.stringify(result));
    const resultHash = ethers.keccak256(plainBytes);
    const sealed = ctx.resultKey ? SEAL.seal(result, ctx.resultKey, SEAL.resultAad(String(req.jobId), resultHash)) : null;
    const bytes = sealed ? ethers.toUtf8Bytes(JSON.stringify(sealed)) : plainBytes;
    // tool + args + plaintext result stay in MEMORY for the dispute window (a verifier is shown them by reveal()); never on disk
    this.results.set(String(req.jobId), { tool: q.tool, args: q.args, result, sealed, bytes, private: ctx.private === true, purgeAt: Date.now() + this.resultTtlMs });
    this.persistResult(String(req.jobId)); // before the commit: a crash after it must not lose what we committed to
    const tx = await this.gas.commit(req.jobId, resultHash);
    this.jobs.set(String(req.jobId), { committedAt: Date.now() });
    this.log(`[${this.name}] job #${req.jobId} ${q.tool}${q.args.model ? " [" + q.args.model + "]" : ""} done; committed ${resultHash.slice(0, 10)}…`);
    // Signed receipt: which exact model produced this result (a verifier re-runs that model).
    const receipt = await signOffer(this.signer, { v: 1, kind: "receipt", jobId: String(req.jobId), tool: q.tool, model: q.args.model || null, specHash: q.specHash, resultHash, wallet: this.address, peerId: this.p2p.peerId, chainId: this.cfg.chainId, ts: Date.now() });
    const delivery = describeDelivery({ jobId: String(req.jobId), resultHash, commitTx: tx.hash, receipt }, bytes, sealed ? "sealed" : "result");
    const kept = this.results.get(String(req.jobId));
    if (kept && !kept.purged) Object.assign(kept, { delivery, bytes }); // the buyer can fetch it again (or resume chunks) if the run response is lost
    this.persistResult(String(req.jobId));
    return delivery;
  }
  /** Re-deliver a committed result to the escrow's buyer (signed fetch_auth), e.g. after the run response was lost. */
  async fetchResult(req, from) {
    const id = canonId(req.jobId);
    const j = await this.remoteLookup("job", id, from, () => this.c.escrow.jobs(id));
    checkBuyerAuth(req.auth, { kind: "fetch_auth", id, from, buyer: j.buyer, cfg: this.cfg });
    const r = this.keptResult(id);
    if (r && r.purged) throw Object.assign(new Error("result no longer stored (acknowledged or past its retention); the buyer already has it"), { code: "gone" });
    if (!r || !r.delivery) throw Object.assign(new Error(this.inflight && this.inflight.has(id) ? "still running" : "result not available"), { code: "not_ready" });
    if (req.offset !== undefined) return sliceChunk(r.bytes, req.offset);
    return r.delivery;
  }
  /** The buyer has the verified result: drop the stored ciphertext (memory and disk) now instead of waiting for the TTL. */
  async ackResult(req, from) {
    const id = canonId(req.jobId);
    const j = await this.remoteLookup("job", id, from, () => this.c.escrow.jobs(id));
    checkBuyerAuth(req.auth, { kind: "fetch_auth", id, from, buyer: j.buyer, cfg: this.cfg });
    this.purgeDelivery(id);
    return { ok: true };
  }
  /** Drop the deliverable bytes of one job (fetch answers "gone" afterwards); the content-free stub stays so the job still finalizes. */
  purgeDelivery(id) {
    const k = String(id), r = this.results.get(k);
    if (r) Object.assign(r, { bytes: null, delivery: null, sealed: null, purged: true });
    const f = this.resultFile(k);
    if (f && fs.existsSync(f)) {
      let enc = null;
      try { enc = JSON.parse(fs.readFileSync(f, "utf8")).enc || null; } catch {}
      this.writeStub(k, { purged: true, ...(enc ? { enc } : {}) }); // the encrypted plaintext stays until the windows close (a wrong verdict can still be appealed)
    }
  }
  /** Ciphertext older than the TTL is dropped (memory and disk). Plaintext args/result stay in memory only until the job is final. */
  sweepResults(now = Date.now()) {
    let n = 0;
    for (const [k, r] of this.results) {
      if (!r.purged && r.purgeAt && r.purgeAt <= now && this.jobs.has(k)) { this.purgeDelivery(k); n++; }
    }
    if (this.stateDir && fs.existsSync(this.stateDir)) {
      for (const name of fs.readdirSync(this.stateDir)) {
        const m = name.match(/^([0-9]{1,30})\.json$/);
        if (!m || this.results.get(m[1])?.purged) continue;
        try {
          const f = path.join(this.stateDir, name);
          if (now - fs.statSync(f).mtimeMs > this.resultTtlMs) {
            const d = JSON.parse(fs.readFileSync(f, "utf8"));
            if (d.sealed) { this.writeStub(m[1], { purged: true, meta: d.meta, ...(d.enc ? { enc: d.enc } : {}) }); n++; }
          }
        } catch {}
      }
    }
    return n;
  }
  // ------------------------------------------------------------ committed results on disk (survive a restart)
  // The disk never holds a prompt, args or a plaintext result: only the result ENCRYPTED to the buyer plus the public delivery
  // metadata (job id, result hash, commit tx, signed receipt: all of it on-chain / already shared). A `private` job (or a
  // worker with persistResults:false) writes a content-free stub: just enough to finalize the job after a restart.
  async initStateKey() {
    if (this.stateKey || !this.signer || typeof this.signer.signMessage !== "function") return;
    try { this.stateKey = ethers.getBytes(ethers.keccak256(await this.signer.signMessage("cod-node provider-jobs state key v1 (not a transaction)"))); } catch { /* no key: plaintext stays in memory only */ }
  }
  encState(obj) {
    if (!this.stateKey) return null;
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", this.stateKey, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
    return { v: 1, iv: iv.toString("hex"), ct: ct.toString("hex"), tag: c.getAuthTag().toString("hex") };
  }
  decState(e) {
    if (!this.stateKey || !e || e.v !== 1) return null;
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", this.stateKey, Buffer.from(e.iv, "hex"));
      d.setAuthTag(Buffer.from(e.tag, "hex"));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(e.ct, "hex")), d.final()]).toString("utf8"));
    } catch { return null; }
  }
  resultFile(id) {
    const k = String(id);
    return this.stateDir && /^[0-9]{1,30}$/.test(k) ? path.join(this.stateDir, k + ".json") : null;
  }
  writeStub(id, extra = {}) {
    const f = this.resultFile(id);
    if (!f) return;
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(f + ".tmp", JSON.stringify({ v: 2, jobId: String(id), savedAt: Date.now(), ...extra }), { mode: 0o600 });
    fs.renameSync(f + ".tmp", f);
  }
  persistResult(id) {
    const f = this.resultFile(id), r = this.results.get(String(id));
    if (!f || !r) return;
    try {
      let meta = null;
      if (r.delivery) {
        const { sealed, result, chunked, ...rest } = r.delivery; // strip the payload: it is persisted once, as `sealed`
        meta = rest;
      }
      const keep = this.persistResults && !r.private && !r.purged && r.sealed; // legacy (plaintext) buyers and private jobs: memory only
      // Appeals need the plaintext after a restart (a wrong verdict can arrive hours later): tool + args + result are also
      // stored ENCRYPTED with a key derived from this wallet (AES-256-GCM); the file is deleted when the dispute and appeal windows close.
      const enc = this.persistResults && !r.private && r.args !== undefined && r.result !== undefined ? this.encState({ tool: r.tool, args: r.args, result: r.result }) : null;
      this.writeStub(id, { ...(keep ? { sealed: r.sealed } : r.purged ? { purged: true } : {}), meta, ...(enc ? { enc } : {}) });
    } catch (e) {
      this.log(`[${this.name}] could not save the result of job #${id}: ${e.message}`);
    }
  }
  savedResult(id) {
    const f = this.resultFile(id);
    return !!f && fs.existsSync(f);
  }
  /** The committed result of one of our jobs: from memory, else from disk (after a restart: ciphertext only, no args). */
  keptResult(id) {
    const k = String(id);
    if (this.results.has(k)) return this.results.get(k);
    const f = this.resultFile(k);
    if (!f || !fs.existsSync(f)) return null;
    try {
      const r = JSON.parse(fs.readFileSync(f, "utf8"));
      const plain = r.enc ? this.decState(r.enc) : null; // tool + args + result (encrypted at rest), when this wallet can open it
      if (r.purged) return plain ? { purged: true, ...plain } : { purged: true };
      if (!r.sealed || !r.meta) return plain ? { ...plain, purgeAt: Date.now() + this.resultTtlMs } : null;
      const bytes = ethers.toUtf8Bytes(JSON.stringify(r.sealed));
      const kept = { ...(plain || {}), sealed: r.sealed, bytes, delivery: describeDelivery(r.meta, bytes, "sealed"), purgeAt: Date.now() + this.resultTtlMs };
      this.results.set(k, kept);
      return kept;
    } catch {
      return null;
    }
  }
  forgetResult(id) {
    this.results.delete(String(id));
    const f = this.resultFile(id);
    if (f) fs.rmSync(f, { force: true });
  }
  /** After a restart: committed jobs go back on the finalize list; files older than the longest dispute window are dropped; pre-encryption files are scrubbed. */
  loadSavedJobs() {
    if (!this.stateDir || !fs.existsSync(this.stateDir)) return 0;
    let n = 0, scrubbed = 0;
    for (const name of fs.readdirSync(this.stateDir)) {
      if (/\.tmp$/.test(name)) { fs.rmSync(path.join(this.stateDir, name), { force: true }); continue; }
      const m = name.match(/^([0-9]{1,30})\.json$/);
      if (!m) continue;
      const f = path.join(this.stateDir, name);
      if (Date.now() - fs.statSync(f).mtimeMs > 8 * 86400e3) { fs.rmSync(f, { force: true }); continue; }
      try {
        const d = JSON.parse(fs.readFileSync(f, "utf8"));
        if (d.args !== undefined || d.result !== undefined || d.tool !== undefined) { // written by a version that stored plaintext
          const { delivery } = d;
          const meta = delivery ? (({ sealed, result, chunked, ...rest }) => rest)(delivery) : null;
          fs.writeFileSync(f + ".tmp", JSON.stringify({ v: 2, jobId: m[1], savedAt: d.savedAt || Date.now(), meta, purged: true }), { mode: 0o600 });
          fs.renameSync(f + ".tmp", f);
          scrubbed++;
        }
      } catch {}
      if (!this.jobs.has(m[1])) this.jobs.set(m[1], { committedAt: fs.statSync(f).mtimeMs, restored: true });
      n++;
    }
    if (scrubbed) this.log(`[${this.name}] privacy: scrubbed ${scrubbed} plaintext result file(s) written by an older version (args/prompt/result removed)`);
    return n;
  }
  // Finalize committed jobs whose dispute window passed without the buyer releasing.
  async settle() {
    const win = Number(await this.c.escrow.disputeWindow());
    const now = await chainNow(this.chain);
    const out = [];
    for (const [id] of this.jobs) {
      const j = await this.c.escrow.jobs(id);
      const st = JOB_STATUS[Number(j.status)];
      if (st === "Challenged") {
        // our job is disputed: make sure the verifier gets drawn (anyone may, one block after the challenge)
        const c = await this.c.escrow.challenges(id);
        if (c.verifier === ethers.ZeroAddress && c.seedBlock > 0n) await this.gas.assignVerifier(id).catch(() => {});
      }
      if (st === "Committed" && now > Number(j.committedAt) + win) {
        await this.gas.finalize(id);
        out.push(id);
        this.jobs.delete(id);
        this.forgetResult(id); // dispute window over: drop the in-memory plaintext and the stub
      } else if (st !== "Committed" && st !== "Challenged") {
        if (st === "Resolved") {
          await this.maybeAppeal(id).catch((e) => this.log(`[${this.name}] appeal #${id}: ${e.shortMessage || e.message}`));
          await this.resumeAppeal(id).catch(() => {}); // an appeal we opened before a restart: rebuild its evidence from the encrypted state
        }
        this.jobs.delete(id);
        this.forgetResult(id);
      }
    }
    await this.appealKeeper().catch((e) => this.log(`[${this.name}] appeals: ${e.message}`));
    if (this.drawKeeper === undefined && process.env.COD_DRAW_KEEPER !== "0" && this.c && this.chain && this.signer) this.drawKeeper = new DrawKeeper({ chain: this.chain, c: this.c, gas: this.gas || null, address: this.signer.address, log: this.log });
    if (this.drawKeeper) await this.drawKeeper.tick().catch((e) => this.log(`[${this.name}] draw keeper: ${e.shortMessage || e.message}`));
    return out;
  }
  // ------------------------------------------------------------ appeals (VerdictAppeals, 2-of-3; H1)
  /**
   * A verifier ruled our job wrong. We only appeal when we still hold the plaintext result we committed (it is the
   * evidence the appeal verifiers re-check), the wallet pays its own gas (appeals are not relayed), and the bond is
   * within COD_AUTO_APPEAL_MAX_USDC. COD_AUTO_APPEAL=0 turns it off.
   */
  async maybeAppeal(id) {
    if (!this.autoAppeal || !this.c.appeals) return null;
    const v = await this.c.escrow.verdicts(id).catch(() => null);
    if (!v || v.verifier === ethers.ZeroAddress || v.providerCorrect) return null;
    const [ok] = await this.c.appeals.appealable(id);
    if (!ok) return null;
    const kept = this.keptResult(id);
    if (!kept || kept.args === undefined || kept.result === undefined) {
      this.log(`[${this.name}] job #${id} was ruled WRONG but the plaintext result is gone (restart): not appealing`);
      return null;
    }
    const bond = BigInt((await this.c.escrow.challenges(id)).bond);
    if (bond > this.autoAppealMax) return this.log(`[${this.name}] job #${id} ruled WRONG; appeal bond ${usd(bond)} is above COD_AUTO_APPEAL_MAX_USDC: not appealing`), null;
    if (await this.gas.gasless()) return this.log(`[${this.name}] job #${id} ruled WRONG; appealing needs ETH for gas in ${this.address}: not appealing`), null;
    if (BigInt(await this.c.usdc.balanceOf(this.address)) < bond) return this.log(`[${this.name}] job #${id} ruled WRONG; wallet USDC below the ${usd(bond)} appeal bond: not appealing`), null;
    await (await this.c.usdc.approve(this.cfg.appeals, bond)).wait();
    const tx = await this.c.appeals.appeal(id);
    await tx.wait();
    this.appealing.set(String(id), { tool: kept.tool, args: kept.args, result: kept.result, pushed: new Map() });
    this.log(`[${this.name}] appealed the verdict on job #${id} (bond ${usd(bond)}, tx ${tx.hash.slice(0, 10)}…)`);
    return tx.hash;
  }
  /** After a restart: our own open appeal on job id gets its evidence back from the encrypted state file (before it is deleted). */
  async resumeAppeal(id) {
    if (!this.c.appeals || !this.appealing || this.appealing.has(String(id))) return;
    const r = await this.c.appeals.rounds(id).catch(() => null);
    if (!r || Number(r.state) !== 1 || String(r.appellant).toLowerCase() !== this.address.toLowerCase()) return;
    const kept = this.keptResult(id);
    if (kept && kept.args !== undefined && kept.result !== undefined) this.appealing.set(String(id), { tool: kept.tool, args: kept.args, result: kept.result, pushed: new Map() });
  }
  /** Drive our appeals: draw the stage's verifier, push it our evidence, time out a silent one; forget closed rounds. */
  async appealKeeper() {
    if (!this.c.appeals || !this.appealing) return;
    const now = await chainNow(this.chain);
    for (const [id, a] of this.appealing) {
      const r = await this.c.appeals.rounds(id);
      if (Number(r.state) !== 1) {
        this.appealing.delete(id);
        this.log(`[${this.name}] appeal on job #${id} closed`);
        continue;
      }
      if (r.verifier === ethers.ZeroAddress) {
        if (BigInt(r.seedBlock) > 0n) await this.gas.appealAssignVerifier(id).catch(() => {});
        continue;
      }
      if (now > Number(r.verifyDeadline)) {
        await this.gas.appealTimeout(id).catch(() => {});
        continue;
      }
      const key = r.verifier.toLowerCase();
      if (Date.now() - (a.pushed.get(key) || 0) < 60000) continue;
      a.pushed.set(key, Date.now());
      const p = await this.c.registry.getProvider(r.verifier);
      await this.p2p.request(peerIdFromBytes(p.peerId).toString(), PROTO.verify, { type: "evidence", jobId: id, tool: a.tool, args: a.args, result: a.result }, { timeoutMs: 15000 }).catch(() => {});
    }
    // our own first verdicts: unlock the cover once the appeal window passed with no appeal (anyone may; we pay)
    for (const id of [...(this.coverHeld || new Map()).keys()]) {
      const [ok, first, , until] = await this.c.appeals.appealable(id).catch(() => [null]);
      if (ok === null) continue;
      const r = await this.c.appeals.rounds(id);
      if (Number(r.state) !== 0 || String(first).toLowerCase() !== this.address.toLowerCase()) { this.coverHeld.delete(id); continue; }
      if (!ok && now > Number(until)) {
        await this.gas.appealRelease(id).then(() => this.coverHeld.delete(id)).catch(() => {});
      }
    }
  }
  /** The current appeal verifier of a job (V2 / V3), or null. */
  async appealVerifier(jobId) {
    if (!this.c.appeals) return null;
    const r = await this.c.appeals.rounds(jobId).catch(() => null);
    return r && Number(r.state) === 1 && r.verifier !== ethers.ZeroAddress ? r : null;
  }
  // ------------------------------------------------------------ hosting sessions (payment channel)
  async onHost(req, from) {
    const P = this.pricing.hosting;
    if (req.type === "host_quote") {
      if (!H.localHosting(this.workerEnv)) throw Object.assign(new Error("hosting is off on this PC"), { code: "hosting_off" });
      const spec = normalizeHostSpec(req.spec, P);
      const why = this.hosting.localFits(spec);
      if (why) throw Object.assign(new Error(why), { code: "no_capacity" });
      const r = this.hostAsk(spec);
      return { spec, wallet: this.address, ...r, holdUsd: (r.perMinuteMicro * spec.minutes) / 1e6, specHash: specHash(spec), billing: "per started minute; buyer signs a cumulative voucher each minute; provider claims the latest, rest of the hold is refunded", tipBps: 200 };
    }
    if (req.type === "host_open") {
      const id = canonId(req.sessionId);
      this.opening = this.opening || new Set();
      if (this.sessions.has(id) || this.opening.has(id) || (this.endedSessions && this.endedSessions.has(id))) throw Object.assign(new Error(`session #${id} is already open`), { code: "duplicate" });
      this.opening.add(id);
      try {
        return await this.openSession(id, req, from, P);
      } finally {
        this.opening.delete(id);
      }
    }
    const sess = this.sessions.get(canonId(req.sessionId));
    if (!sess) throw new Error("unknown session");
    // only the peer that opened the session (with the buyer's signed host_auth) may drive it
    if (sess.peer !== from) throw Object.assign(new Error("not your session"), { code: "forbidden" });
    req = { ...req, sessionId: canonId(req.sessionId) };
    return this.onSessionOp(req, sess);
  }
  async openSession(id, req, from, P) {
    req = { ...req, sessionId: id };
    {
      const spec = normalizeHostSpec(req.spec, P);
      const s = await this.remoteLookup("session", id, from, () => this.c.escrow.sessions(id), { fresh: true });
      checkBuyerAuth(req.auth, { kind: "host_auth", id, from, buyer: s.buyer, cfg: this.cfg });
      if (s.provider.toLowerCase() !== this.address.toLowerCase() || Number(s.status) !== 1) throw new Error("session is not open for this provider");
      if (s.specHash !== specHash(spec)) throw new Error("session specHash mismatch");
      const agreed = this.acceptedPrice(req.bidId, specHash(spec), s.buyer);
      const r = agreed != null ? { perMinuteMicro: Math.round(agreed * 1e6) } : this.hostAsk(spec);
      if (s.hold < BigInt(r.perMinuteMicro) * BigInt(spec.minutes)) throw new Error("hold below price");
      const a = { action: "start", spec, egress: P.egress, maxSeconds: spec.minutes * 60 };
      const why = this.hosting.localFits(spec);
      if (why) throw new Error(why);
      await this.hosting.start({ ...a, id: this.sid(req.sessionId) });
      if (!this.hosting.sessions.has(this.sid(req.sessionId))) throw new Error("sandbox failed to start" + (this.hosting.startErrors && this.hosting.startErrors.get(this.sid(req.sessionId)) ? ": " + this.hosting.startErrors.get(this.sid(req.sessionId)) : ""));
      this.sessions.set(String(req.sessionId), { buyer: s.buyer, peer: from, spec, rateMicro: r.perMinuteMicro, openedAt: Date.now(), voucher: null, hold: s.hold, commands: 0 });
      const iso = H.isolationSummary(this.hosting.sessions.get(this.sid(req.sessionId)).args);
      this.log(`[${this.name}] session #${req.sessionId} started (${spec.image}, net=${spec.network})`);
      return { sessionId: String(req.sessionId), status: "running", runtime: this.hosting.runtime.kind, isolation: iso };
    }
  }
  async onSessionOp(req, sess) {
    if (req.voucher) this.acceptVoucher(req.sessionId, sess, req.voucher);
    if (req.type === "host_heartbeat") return { ok: true, minutesDue: this.minutesDue(sess) };
    if (req.type === "host_exec") {
      const need = BigInt(this.minutesDue(sess)) * BigInt(sess.rateMicro);
      if (!sess.voucher || BigInt(sess.voucher.cumulative) < need) throw Object.assign(new Error(`voucher behind: need cumulative >= ${need} units for ${this.minutesDue(sess)} started minute(s)`), { code: "voucher_behind" });
      await this.checkClaimable(String(req.sessionId), sess);
      const argv = Array.isArray(req.argv) ? req.argv.map(String) : ["sh", "-lc", String(req.command || "")];
      const text = argv.join(" ");
      for (const a of ABUSE) if (a.re.test(text)) throw Object.assign(new Error("Blocked: " + a.reason), { code: "abuse_policy" });
      sess.commands += 1;
      const r = await this.hosting.runtime.exec(this.sid(req.sessionId), argv, { stdin: req.stdin, timeoutSec: Math.min(600, Number(req.timeout_sec) || 60), maxOutputBytes: 65536 });
      return r;
    }
    if (req.type === "host_stop") return this.endSession(String(req.sessionId), "stopped by renter");
    throw new Error("unknown request");
  }
  sid(id) {
    return `c${id}`;
  }
  hostAsk(spec) {
    const perMinuteMicro = Math.ceil(hostRate(spec, this.pricing.hosting).perMinuteMicro * this.hostAskRatio);
    return { perMinuteMicro, usdPerMinute: perMinuteMicro / 1e6, usdPerHour: (perMinuteMicro * 60) / 1e6 };
  }
  // ------------------------------------------------------------ disputes: reveal + verifier duty
  async assignedVerifierPeer(jobId) {
    const c = await this.c.escrow.challenges(jobId);
    let w = c.verifier, deadline = Number(c.verifyDeadline);
    const j = w === ethers.ZeroAddress || JOB_STATUS[Number((await this.c.escrow.jobs(jobId)).status)] !== "Challenged" ? await this.appealVerifier(jobId) : null;
    if (j) (w = j.verifier), (deadline = Number(j.verifyDeadline)); // an appeal verifier (V2 / V3) may see the result too
    if (w === ethers.ZeroAddress) return null;
    const p = await this.c.registry.getProvider(w);
    return { wallet: w, peerId: peerIdFromBytes(p.peerId).toString(), deadline, ...(j ? { appeal: true } : {}) };
  }
  /**
   * SWEEP-N1: the assigned verifier's lookup has its own path. Jobs we hold no result for are refused without any RPC; the
   * rest is limited per caller and per job in a separate table (a flood of fetch / run / ack requests on the shared "*" bucket
   * no longer turns the verifier away), and only a POSITIVE answer (a verifier is assigned) is cached: a stranger's early
   * reveal can't plant a "no verifier yet" answer for the real verifier.
   */
  async revealVerifier(id, from) {
    this.verifierCache = this.verifierCache || new Map();
    const hit = this.verifierCache.get(id);
    if (hit && Date.now() - hit.t < 10 * 60000) return hit.v;
    if (!this.revealLimit) this.revealLimit = new TokenBuckets();
    if (!this.revealLimit.take("p:" + from, 10, 0.5) || !this.revealLimit.take("j:" + id, 30, 1)) throw Object.assign(new Error("busy: too many reveal requests, retry shortly"), { code: "busy" });
    const v = await this.assignedVerifierPeer(id);
    if (v && !v.appeal) { // an appeal verifier (V2 / V3) is not cached: it changes between stages while the job id stays the same
      if (this.verifierCache.size >= 2000) this.verifierCache.delete(this.verifierCache.keys().next().value);
      this.verifierCache.set(id, { t: Date.now(), v });
    }
    return v;
  }
  /** What the verifier gets: the job, the committed result and (SWEEP-N3) the delivery sealed to the buyer, which it hands over. */
  revealPayload(id) {
    const r = this.keptResult(id);
    if (!r || r.args === undefined || r.result === undefined) return null;
    return { tool: r.tool, args: r.args, result: r.result, ...(r.sealed ? { sealed: r.sealed } : {}) };
  }
  /** Show the committed result to the verifier the contract assigned (nobody else). */
  async reveal(req, from) {
    const id = canonId(req.jobId);
    const r0 = this.keptResult(id);
    const held = !!(r0 && r0.args !== undefined && r0.result !== undefined);
    // Jobs we hold no result for share one small global budget, so random-id floods cost bounded RPC and never touch the
    // budget of jobs we do hold (the ones a real verifier asks about).
    if (!held) {
      if (!this.revealLimit) this.revealLimit = new TokenBuckets();
      if (!this.revealLimit.take("not-held", 60, 5)) throw Object.assign(new Error("only the assigned verifier may request the result"), { code: "forbidden" });
    }
    const v = await this.revealVerifier(id, from);
    if (!v || v.peerId !== from) throw Object.assign(new Error("only the assigned verifier may request the result"), { code: "forbidden" });
    if (!held) throw new Error("result not available (memory only: private job, persistence off or already final; the challenging buyer supplies the evidence)");
    return this.revealPayload(id);
  }
  /**
   * SWEEP-N1: the provider does not wait to be asked. When a verifier is assigned to one of OUR jobs (VerifierAssigned), it
   * pushes the reveal (job, committed result, sealed delivery) to that verifier, retrying on later ticks.
   */
  async revealDuty() {
    if (this.revealing || !this.c || !this.c.escrow || !this.c.escrow.filters || !this.c.escrow.filters.VerifierAssigned) return;
    this.revealing = true;
    try {
      this.revealPush = this.revealPush || new Map();
      const head = await this.chain.getBlockNumber();
      if (this.revealFrom === undefined) this.revealFrom = this.verifyFrom !== undefined ? this.verifyFrom : head;
      if (head >= this.revealFrom) {
        const evs = await logs(this.c.escrow, this.c.escrow.filters.VerifierAssigned(), this.revealFrom, head);
        this.revealFrom = head + 1;
        for (const e of evs) {
          const id = e.args.id.toString();
          const ver = String(e.args.verifier || e.args[1]);
          const r = this.results.get(id);
          if (r && r.result !== undefined && ver.toLowerCase() !== this.address.toLowerCase()) this.revealPush.set(id, { verifier: ver, tries: 0, nextAt: 0 });
        }
      }
      for (const [id, x] of [...this.revealPush]) {
        if (x.nextAt > Date.now()) continue;
        const body = this.revealPayload(id);
        if (!body || x.tries >= 20) { this.revealPush.delete(id); continue; }
        try {
          const p = await this.c.registry.getProvider(x.verifier);
          await this.p2p.request(peerIdFromBytes(p.peerId).toString(), PROTO.verify, { type: "evidence", jobId: id, fromProvider: true, ...body }, { timeoutMs: 20000 });
          this.revealPush.delete(id);
          this.log(`[${this.name}] job #${id}: reveal pushed to the assigned verifier`);
        } catch {
          x.tries += 1;
          x.nextAt = Date.now() + Math.min(120000, 5000 * 2 ** Math.min(x.tries, 5));
        }
      }
    } finally {
      this.revealing = false;
    }
  }
  async onVerify(req, from) {
    if (req.type === "handover") return this.handoverFor(req, from);
    if (req.type !== "evidence") throw new Error("unknown request");
    // Only keep evidence for a dispute we were drawn for: anyone can call this, and each message can be
    // megabytes (an unbounded map of fake job ids is a memory DoS).
    const id = canonId(req.jobId);
    const c = await this.remoteLookup("challenge", id, from, () => this.c.escrow.challenges(id), { ttlMs: 5000 });
    const mine = String(c.verifier).toLowerCase() === this.address.toLowerCase() || (this.appealPending?.has(id) && String((await this.appealVerifier(id))?.verifier).toLowerCase() === this.address.toLowerCase());
    if (!mine) throw Object.assign(new Error("not the assigned verifier for this job"), { code: "forbidden" });
    if (this.evidence.size >= 64 && !this.evidence.has(id)) this.evidence.delete(this.evidence.keys().next().value);
    // Evidence is kept per sender (SWEEP-N1/N3): the provider's pushed reveal and the buyer's evidence no longer overwrite each other.
    const prev = this.evidence.get(id);
    const per = prev instanceof Map ? prev : new Map(prev && prev.tool ? [[prev.from, prev]] : []);
    if (!per.has(from) && per.size >= 4) per.delete(per.keys().next().value);
    per.set(from, { tool: req.tool, args: req.args, result: req.result, from, ...(req.fromProvider ? { fromProvider: true } : {}), ...(SEAL.isSealed(req.sealed) ? { sealed: req.sealed } : {}) });
    this.evidence.set(id, per);
    return { ok: true };
  }
  /**
   * SWEEP-N3: the buyer collects, from the verifier, the delivery the provider revealed (sealed to the buyer's result key;
   * a plaintext result only against the buyer's signed fetch_auth). Kept for 7 days.
   */
  async handoverFor(req, from) {
    const id = canonId(req.jobId);
    const h = this.handover && this.handover.get(id);
    if (!h || Date.now() - h.t > 7 * 86400000) throw Object.assign(new Error("no delivery held for this job"), { code: "not_ready" });
    if (h.sealed) return { jobId: id, resultHash: h.resultHash, sealed: h.sealed };
    checkBuyerAuth(req.auth, { kind: "fetch_auth", id, from, buyer: h.buyer, cfg: this.cfg });
    return { jobId: id, resultHash: h.resultHash, result: h.result };
  }
  /** First block to scan for VerifierAssigned at start-up: about one verifyWindow back (capped). */
  async verifyLookback() {
    const head = await this.chain.getBlock("latest");
    const prev = await this.chain.getBlock(Math.max(0, head.number - 1000));
    const spb = Math.max(0.05, (head.timestamp - prev.timestamp) / Math.max(1, head.number - prev.number));
    const win = Number(await this.c.escrow.verifyWindow().catch(() => 3600n));
    return Math.max(0, head.number - Math.min(50000, Math.ceil((win + 120) / spb)));
  }
  /** Poll VerifierAssigned events for us; re-run the job and submit a verdict on-chain. */
  async verifierDuty() {
    if (this.verifying) return;
    this.verifying = true;
    try {
      const head = await this.chain.getBlockNumber();
      if (head >= this.verifyFrom) {
        const evs = await logs(this.c.escrow, this.c.escrow.filters.VerifierAssigned(null, this.address), this.verifyFrom, head);
        this.verifyFrom = head + 1;
        for (const e of evs) this.verifyPending.set(e.args.id.toString(), 0);
      }
      // A draw is announced before the buyer's evidence arrives (and the provider may be gone): keep the job on the
      // list and retry every tick until it is judged, resolved or handed to another verifier.
      for (const id of [...this.verifyPending.keys()]) {
        const v = await this.verifyJob(id).catch((err) => (this.log(`[${this.name}] verify #${id}: ${err.message}`), null));
        if (v) { this.verifyPending.delete(id); (this.coverHeld ||= new Map()).set(id, true); continue; }
        const [j, c] = await Promise.all([this.c.escrow.jobs(id), this.c.escrow.challenges(id)]);
        if (JOB_STATUS[Number(j.status)] !== "Challenged" || c.verifier.toLowerCase() !== this.address.toLowerCase()) this.verifyPending.delete(id);
      }
      // Appeals (VerdictAppeals): we were drawn as V2 or V3 (our own cover is locked while we judge).
      if (this.c.appeals && this.appealPending) {
        if (this.appealFrom == null) this.appealFrom = this.verifyFrom;
        if (head >= this.appealFrom) {
          const evs = await logs(this.c.appeals, this.c.appeals.filters.VerifierAssigned(null, this.address), this.appealFrom, head);
          this.appealFrom = head + 1;
          for (const e of evs) this.appealPending.set(e.args.id.toString(), 0);
        }
        for (const id of [...this.appealPending.keys()]) {
          const v = await this.verifyJob(id, { appeal: true }).catch((err) => (this.log(`[${this.name}] appeal verify #${id}: ${err.message}`), null));
          if (v) { this.appealPending.delete(id); continue; }
          const r = await this.appealVerifier(id);
          if (!r || r.verifier.toLowerCase() !== this.address.toLowerCase()) this.appealPending.delete(id);
        }
      }
    } finally {
      this.verifying = false;
    }
  }
  /** SWEEP-N3: keep the delivery a provider revealed so the buyer can collect it from us (7 days, at most 64 jobs). */
  keepHandover(id, j, r) {
    this.handover = this.handover || new Map();
    if (this.handover.has(id)) return;
    if (this.handover.size >= 64) this.handover.delete(this.handover.keys().next().value);
    const sealed = SEAL.isSealed(r.sealed) ? r.sealed : null;
    this.handover.set(id, { t: Date.now(), resultHash: j.resultHash, buyer: j.buyer, ...(sealed ? { sealed } : { result: r.result }) });
  }
  async verifyJob(id, { appeal = false } = {}) {
    const j = await this.c.escrow.jobs(id);
    let round = null, verifyDeadline = 0;
    if (appeal) {
      round = await this.appealVerifier(id);
      if (!round || round.verifier.toLowerCase() !== this.address.toLowerCase()) return null;
      verifyDeadline = Number(round.verifyDeadline || 0);
    } else {
      const c = await this.c.escrow.challenges(id);
      if (JOB_STATUS[Number(j.status)] !== "Challenged" || c.verifier.toLowerCase() !== this.address.toLowerCase()) return null;
      verifyDeadline = Number(c.verifyDeadline || 0);
    }
    const pending = appeal ? this.appealPending : this.verifyPending;
    const evSpecHash = (ev) => (ev.tool === BUNDLE_TOOL ? bundleSpecHash(ev.args && ev.args.tasks) : specHash({ tool: ev.tool, args: ev.args }));
    const matches = (ev) => ev && ev.tool && evSpecHash(ev) === j.specHash && ev.result !== undefined && ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(ev.result))) === j.resultHash;
    const specOk = (ev) => ev && ev.tool && evSpecHash(ev) === j.specHash;
    const held = this.evidence.get(id);
    const list = held instanceof Map ? [...held.values()] : held ? [held] : [];
    // SWEEP-N3: the buyer holds the result only if ITS evidence carries it; otherwise the provider's reveal must carry a
    // delivery the verifier can hand over (sealed to the buyer, or the plaintext result for a legacy job).
    let ev = list.find((e) => matches(e) && !e.fromProvider) || list.find(matches) || null;
    let spec = list.find(specOk) || null;
    const buyerHas = list.some((e) => matches(e) && !e.fromProvider);
    if (ev && ev.fromProvider) this.keepHandover(id, j, ev);
    // SWEEP-N1: a reveal that fails is retried (every REVEAL_RETRY_MS) until shortly before the verify deadline; only then
    // can "availability" (provider wrong) be ruled. One failed request (a flood, a relay hiccup, a restart) is not enough.
    const lastReveal = pending?.get(id) || 0;
    if (!ev && Date.now() - lastReveal >= (this.revealRetryMs ?? 10000)) {
      pending?.set(id, Date.now());
      const p = await this.c.registry.getProvider(j.provider);
      const r = await this.p2p.request(peerIdFromBytes(p.peerId).toString(), PROTO.job, { type: "reveal", jobId: id }, { timeoutMs: 20000 }).catch(() => null);
      if (matches(r)) {
        ev = r;
        this.keepHandover(id, j, r);
      }
      if (!spec && specOk(r)) spec = r;
    }
    let verdict;
    if (!spec) return null; // cannot learn what the job was: stay silent (timeout -> reassign / 50-50)
    if (!ev) {
      const deadline = verifyDeadline;
      const now = Math.floor((Date.now() + (this.clockSkewMs || 0)) / 1000);
      if (!(deadline > 0) || now < deadline - (this.revealMarginSec ?? 300)) return null; // keep asking (verifierDuty ticks)
    }
    if (!ev && !buyerHas) this.log(`[${this.name}] verify #${id}: provider never revealed; ruling at the deadline`);
    let mine;
    let slot;
    // SWEEP-J1: a result capped by the provider's own time budget is re-run with the same cap (same model, temperature 0:
    // the same prefix), instead of the buyer's full max_tokens.
    const cap = ev ? cappedTokens(spec.tool, spec.args, ev.result) : 0;
    const runArgs = cap ? { ...spec.args, max_tokens: cap } : spec.args;
    try {
      slot = await this.gate.admit(spec.tool === BUNDLE_TOOL ? bundlePrimaryTool(spec.args.tasks) : spec.tool); // owner limits apply to dispute re-runs too
      if (spec.tool === BUNDLE_TOOL) {
        const backendsV = await BK.probeAll(this.capsNow.config);
        const mineResults = [];
        for (let i = 0; i < spec.args.tasks.length; i++) {
          const t = spec.args.tasks[i];
          mineResults.push(await JOBS.runJob({ id: `verify-${id}:${i}`, tool: t.tool, args: t.args }, { config: this.capsNow.config, caps: { backends: backendsV }, policy: this.policy() }));
        }
        mine = buildBundleResult(bundleSpecHash(spec.args.tasks), mineResults);
      } else {
        mine = await JOBS.runJob({ id: "verify-" + id, tool: spec.tool, args: runArgs }, { config: this.capsNow.config, caps: { backends: await BK.probeAll(this.capsNow.config) }, policy: this.policy() });
      }
    } catch (e) {
      this.log(`[${this.name}] cannot re-run job #${id}: ${e.message}`);
      return null;
    } finally {
      if (slot) slot.release();
    }
    if (!ev) verdict = { providerCorrect: false, method: "availability", detail: "provider could not produce the result it committed on-chain" };
    else {
      verdict = judge(spec.tool, spec.args, ev.result, mine);
      // steering 2026-12-12: text-judge outcomes count over a per-provider rolling window (judge-window.js); one failed
      // similarity check never rules a provider wrong on its own.
      verdict = applyTextWindow(this.judgeWindow(), j.provider, verdict, ev.result && ev.result.text, mine && mine.text);
    }
    const myHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(mine)));
    if (verdict.providerCorrect && ev && !buyerHas) verdict = { ...verdict, handover: this.handover && this.handover.has(id) ? "held for the buyer (verify request type handover)" : "none" };
    let tx;
    try {
      tx = appeal ? await this.gas.appealVerdict(id, Number(round.stage), verdict.providerCorrect, myHash) : await this.gas.verdict(id, verdict.providerCorrect, myHash);
    } catch (e) {
      if (!isSequencerGrace(e)) throw e;
      this.log("[" + this.name + "] verdict #" + id + ": sequencer grace (L2 restarted); retrying later");
      return null; // verifierDuty retries next tick; the grace pauses the deadline
    }
    this.verdicts.set(id, { ...verdict, tx: tx.hash });
    this.log(`[${this.name}] ${appeal ? `appeal (stage ${round.stage}) ` : ""}verdict job #${id}: provider ${verdict.providerCorrect ? "correct" : "WRONG"} (${verdict.method}: ${verdict.detail})`);
    return verdict;
  }
  judgeWindow() {
    if (!this._judgeWindow) this._judgeWindow = new JudgeWindow({ file: this.stateDir ? path.join(this.stateDir, "judge-windows.json") : null });
    return this._judgeWindow;
  }
  minutesDue(sess) {
    return Math.min(sess.spec.minutes, Math.max(1, Math.ceil((Date.now() + (this.clockSkewMs || 0) - sess.openedAt) / 60000)));
  }
  acceptVoucher(id, sess, v) {
    const digest = ethers.TypedDataEncoder.hash({ name: "CodJobEscrow", version: "1", chainId: this.cfg.chainId, verifyingContract: this.cfg.escrow }, { SessionVoucher: [{ name: "sessionId", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] }, { sessionId: BigInt(id), cumulativeAmount: BigInt(v.cumulative) });
    // Audit t346 #1: ethers also recovers signatures the escrow rejects (64-byte compact, v = 0/1), so the renter was served
    // and the claim then reverted on-chain. Only the form the escrow accepts (65 bytes, v = 27/28, low s) is verified and kept.
    const sig = canonicalVoucherSig(v.sig);
    if (!sig) throw Object.assign(new Error("voucher signature is not one the escrow accepts"), { code: "bad_voucher" });
    const signer = ethers.recoverAddress(digest, sig);
    if (signer.toLowerCase() !== sess.buyer.toLowerCase()) throw new Error("voucher not signed by the session buyer");
    const cumulative = BigInt(v.cumulative).toString(); // decimal, as the saved claims file expects it
    if (!sess.voucher || BigInt(cumulative) > BigInt(sess.voucher.cumulative)) { sess.voucher = { cumulative, sig }; this.persistClaims(); }
  }
  /**
   * Audit t346 #1: simulate the on-chain claim of the current voucher before serving on it (once per started minute). A
   * revert refuses the request; an RPC outage does not (the signature was already checked against the escrow's own rules).
   */
  async checkClaimable(id, sess) {
    const fn = this.c && this.c.escrow && this.c.escrow.claimSession;
    const minute = this.minutesDue(sess);
    if (!sess.voucher || !fn || typeof fn.staticCall !== "function" || sess.claimSimulated === minute) return;
    for (let i = 0; ; i++) {
      try {
        await fn.staticCall(id, sess.voucher.cumulative, sess.voucher.sig);
        sess.claimSimulated = minute;
        return;
      } catch (e) {
        if (!e || e.code !== "CALL_EXCEPTION") return this.log(`[${this.name}] session #${id}: could not simulate the voucher claim: ${(e && (e.shortMessage || e.message)) || e}`);
        // one retry: a lagging RPC node may not have seen the session yet
        if (i >= 1) throw Object.assign(new Error("this voucher cannot be claimed on-chain: " + (e.reason || e.shortMessage || "reverted")), { code: "voucher_unclaimable" });
        await new Promise((r) => setTimeout(r, this.claimRetryMs ?? 1500));
      }
    }
  }
  // ------------------------------------------------------------ session claims (audit #5): the latest voucher is the provider's
  // only claim on the hold. It is written to disk (stateDir/session-claims.json, 0600) whenever it advances and stays there,
  // as a pending claim, until the claim is confirmed on-chain or the session is no longer claimable. A failed claim is retried
  // (bounded, with back-off) by the watchdog, by a repeated endSession() and after a restart.
  claimsFile() {
    return this.stateDir ? path.join(this.stateDir, "session-claims.json") : null;
  }
  persistClaims() {
    const f = this.claimsFile();
    if (!f) return;
    try {
      const out = {};
      for (const [id, s] of this.sessions) if (s.voucher) out[id] = { cumulative: String(s.voucher.cumulative), sig: s.voucher.sig, rateMicro: s.rateMicro, open: true };
      for (const [id, c] of this.pendingClaims || []) out[id] = { cumulative: String(c.cumulative), sig: c.sig, rateMicro: c.rateMicro, attempts: c.attempts, nextAt: c.nextAt, lastError: c.lastError };
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(f + ".tmp", JSON.stringify({ v: 1, savedAt: Date.now(), claims: out }), { mode: 0o600 });
      fs.renameSync(f + ".tmp", f);
    } catch (e) {
      this.log(`[${this.name}] could not save session claims: ${e.message}`);
    }
  }
  /** After a restart: every saved voucher (open or pending) becomes a pending claim (the sandbox did not survive the restart). */
  loadPendingClaims() {
    const f = this.claimsFile();
    this.pendingClaims = this.pendingClaims || new Map();
    if (!f || !fs.existsSync(f)) return 0;
    let n = 0;
    try {
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      for (const [id, c] of Object.entries(d.claims || {})) {
        if (!/^[0-9]{1,30}$/.test(id) || !c || !c.sig || !/^[0-9]{1,78}$/.test(String(c.cumulative))) continue;
        if (this.sessions.has(id) || this.pendingClaims.has(id)) continue;
        this.pendingClaims.set(id, { cumulative: String(c.cumulative), sig: c.sig, rateMicro: c.rateMicro, attempts: Number(c.attempts) || 0, nextAt: 0, lastError: c.lastError || null });
        (this.endedSessions = this.endedSessions || new Set()).add(id); // never reopen a sandbox for a hold we are claiming
        n++;
      }
    } catch (e) {
      this.log(`[${this.name}] could not read saved session claims: ${e.message}`);
    }
    return n;
  }
  async claimPending(id) {
    const c = this.pendingClaims && this.pendingClaims.get(String(id));
    if (!c) return null;
    if (c.inflight) return c.inflight;
    c.inflight = (async () => {
      try {
        const tx = await this.gas.claimSession(id, c.cumulative, canonicalVoucherSig(c.sig) || c.sig); // gasless providers claim through the relayer
        const ev = (tx.logs || []).map((l) => { try { return this.c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "SessionClaimed");
        this.pendingClaims.delete(String(id));
        this.persistClaims();
        return ev ? { tx: tx.hash, toProviderUsd: usd(ev.args.toProvider), tipUsd: usd(ev.args.tip), refundedUsd: usd(ev.args.refunded) } : { tx: tx.hash };
      } catch (e) {
        c.attempts += 1;
        c.lastError = String(e && e.message || e).slice(0, 200);
        c.nextAt = Date.now() + Math.min(30 * 60000, 15000 * 2 ** Math.min(c.attempts, 7));
        // Settled or no longer claimable on-chain (claimed, closed/expired and refunded): stop retrying.
        const o = this.c && this.c.escrow && typeof this.c.escrow.sessions === "function" ? await this.c.escrow.sessions(id).catch(() => null) : null;
        if ((o && Number(o.status) !== 1) || c.attempts >= SESSION_CLAIM_MAX_ATTEMPTS) {
          this.pendingClaims.delete(String(id));
          this.log(`[${this.name}] session #${id}: giving up the claim after ${c.attempts} attempt(s) (${o && Number(o.status) !== 1 ? "session no longer open on-chain" : "retry limit"}): ${c.lastError}`);
        } else {
          this.log(`[${this.name}] session #${id}: claim failed (attempt ${c.attempts}), voucher kept for retry: ${c.lastError}`);
        }
        this.persistClaims();
        throw e;
      } finally {
        c.inflight = null;
      }
    })();
    return c.inflight;
  }
  /** Retry due pending claims (watchdog tick). */
  async retryPendingClaims(now = Date.now()) {
    for (const [id, c] of [...(this.pendingClaims || [])]) if (!c.inflight && (c.nextAt || 0) <= now) await this.claimPending(id).catch(() => {});
  }
  async endSession(id, reason) {
    id = String(id);
    this.pendingClaims = this.pendingClaims || new Map();
    const sess = this.sessions.get(id);
    if (!sess) {
      // Audit #5: a repeated stop for a session whose claim failed retries the claim instead of reporting success.
      if (this.pendingClaims.has(id)) {
        const claim = await this.claimPending(id);
        return { sessionId: id, status: "ended", reason, wiped: true, claim };
      }
      return { ok: true };
    }
    this.sessions.delete(id);
    (this.endedSessions = this.endedSessions || new Set()).add(id); // one hold = one sandbox, never reopened
    // The voucher moves to the pending-claim list (and disk) BEFORE anything that can fail.
    if (sess.voucher) this.pendingClaims.set(id, { cumulative: String(sess.voucher.cumulative), sig: sess.voucher.sig, rateMicro: sess.rateMicro, attempts: 0, nextAt: 0, lastError: null });
    this.persistClaims();
    await this.hosting.stop(this.sid(id), reason);
    let claim = null;
    if (sess.voucher) claim = await this.claimPending(id);
    this.log(`[${this.name}] session #${id} ended (${reason}); wiped; claim ${claim ? (claim.toProviderUsd != null ? "$" + claim.toProviderUsd : "sent " + claim.tx) : "none"}`);
    return { sessionId: id, status: "ended", reason, wiped: true, minutesBilled: sess.voucher ? Number(BigInt(sess.voucher.cumulative) / BigInt(sess.rateMicro)) : 0, claim };
  }
  // Stop sessions whose buyer stopped paying (voucher > 2 minutes behind) or that ran out of time.
  async sessionWatchdog() {
    await this.retryPendingClaims().catch(() => {});
    for (const [id, s] of this.sessions) {
      const due = this.minutesDue(s);
      const paid = s.voucher ? Number(BigInt(s.voucher.cumulative) / BigInt(s.rateMicro)) : 0;
      if (due - paid > 1) await this.endSession(id, "buyer stopped paying"); // sweep low: at most ~1 unpaid minute (was 2-3)
      else if (Date.now() + (this.clockSkewMs || 0) - s.openedAt > s.spec.minutes * 60000) await this.endSession(id, "duration reached");
      else if (!s.chainCheckedAt || Date.now() - s.chainCheckedAt > 30000) {
        // The renter can shorten the session on-chain (requestClose): claim right away, or the claim
        // window runs out while the sandbox keeps serving and closeExpired refunds the whole hold.
        s.chainCheckedAt = Date.now();
        const o = await this.c.escrow.sessions(id).catch(() => null);
        if (o && (Number(o.status) !== 1 || (await chainNow(this.chain)) + 60 >= Number(o.expiresAt))) await this.endSession(id, Number(o.status) !== 1 ? "closed on-chain" : "renter closed the session on-chain");
      }
    }
  }
}

/**
 * `seed=<multiaddr>` for the on-chain meta: ONLY with COD_SEED_ONCHAIN=1 (and not COD_SEED_ADVERTISE=0) and only for a public
 * address the owner announced (COD_ANNOUNCE, e.g. a forwarded port or a VPS). The address is public on-chain for good, so
 * this is opt-in; home PCs without a forwarded port never write one.
 */
export function onchainSeedToken(p2p, env = process.env) {
  if (env.COD_SEED_ONCHAIN !== "1" || env.COD_SEED_ADVERTISE === "0" || !p2p) return null;
  const a = (p2p.opts?.announce || []).find((x) => addrClass(x) === "public");
  return a ? seedMetaToken(String(a).replace(/\/p2p\/[^/]+$/, ""), p2p.peerId) : null;
}
