// Local OpenAI-compatible HTTP proxy for Compute on Demand (OpenClaw & any OpenAI-compatible agent).
// Binds 127.0.0.1 only by default, requires a bearer token, checks Host/Origin (DNS rebinding & CSRF),
// enforces per-request / rolling-hourly / session USDC spend caps, routes tool-calling requests only to
// llm_chat v1.1 tool-capable hosts (7B+ default), supports Phase 2 async escrow release, sticky host
// routing with gaming-pause fallback, and live token streaming over /cod/job-stream/1.1.0 (with synthetic
// SSE fallback).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { S, loadPricing } from "../shared.js";
import { LLM_MAX_TOKENS_CAP } from "../buyer.js";
import { JOB_STATUS, chainNow } from "../chain.js";
const OFFER_FRESH_MS = Number(process.env.COD_OFFER_FRESH_MS) > 0 ? Number(process.env.COD_OFFER_FRESH_MS) : 5 * 60_000;
import { unmet } from "../models.js";

const DEFAULT_PORT = 4141;
const DEFAULT_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROXY_MAX_TOKENS = 1024;
const DEFAULT_STICKY_TTL_MS = 5 * 60_000;
const MAINNET_CHAIN_IDS = new Set([1, 8453, 10, 42161, 137]);

function isLoopbackHost(h) {
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Load or create an owner-only (0600) bearer token file. Never logs the token value. */
export function loadOrCreateProxyToken(tokenFile) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  try {
    const existing = fs.readFileSync(tokenFile, "utf8").trim();
    if (existing.length >= 16) return existing;
  } catch { /* create below */ }
  const token = "cod_proxy_" + crypto.randomBytes(24).toString("hex");
  const tmp = tokenFile + ".tmp." + process.pid;
  fs.writeFileSync(tmp, token + "\n", { mode: 0o600 });
  fs.renameSync(tmp, tokenFile);
  try { fs.chmodSync(tokenFile, 0o600); } catch {}
  return token;
}

/** Rolling hourly + per-session + per-request USDC spend ledger with atomic reservations. */
export class ProxySpendLedger {
  constructor({
    file = null,
    maxUsdPerRequest = 0.005,
    maxUsdPerHour = 0.25,
    maxUsdPerSession = 1.0,
    nowFn = () => Date.now(),
  } = {}) {
    this.file = file;
    this.maxUsdPerRequest = Number(maxUsdPerRequest);
    this.maxUsdPerHour = Number(maxUsdPerHour);
    this.maxUsdPerSession = Number(maxUsdPerSession);
    this.nowFn = nowFn;
    this.sessionSpentUsd = 0;
    this.events = []; // { at, usd }
    this.reservations = new Map(); // id -> { at, usd }
    if (file) this._load();
  }
  _load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(j.events)) {
        const cutoff = this.nowFn() - 3600_000;
        this.events = j.events.filter((e) => e && Number(e.at) > cutoff && Number(e.usd) > 0);
      }
    } catch { /* fresh ledger */ }
  }
  _save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = this.file + ".tmp." + process.pid;
      fs.writeFileSync(tmp, JSON.stringify({ events: this.events }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* best effort */ }
  }
  _prune() {
    const now = this.nowFn();
    const cutoff = now - 3600_000;
    this.events = this.events.filter((e) => e.at > cutoff);
    for (const [id, r] of this.reservations) {
      if (now - r.at > 15 * 60_000) this.reservations.delete(id);
    }
  }
  summary() {
    this._prune();
    const reserved = [...this.reservations.values()].reduce((s, r) => s + r.usd, 0);
    const hourSettled = this.events.reduce((s, e) => s + e.usd, 0);
    return {
      hourSpentUsd: Math.round((hourSettled + reserved) * 1e6) / 1e6,
      sessionSpentUsd: Math.round((this.sessionSpentUsd + reserved) * 1e6) / 1e6,
      reservedUsd: Math.round(reserved * 1e6) / 1e6,
      caps: { maxUsdPerRequest: this.maxUsdPerRequest, maxUsdPerHour: this.maxUsdPerHour, maxUsdPerSession: this.maxUsdPerSession },
    };
  }
  reserve(amountUsd) {
    const amt = Number(amountUsd);
    if (!Number.isFinite(amt) || amt < 0) throw Object.assign(new Error("Invalid spend amount"), { code: "bad_amount", status: 400 });
    if (amt > this.maxUsdPerRequest + 1e-9) {
      throw Object.assign(new Error(`Estimated job cost ($${amt.toFixed(6)}) exceeds proxy per-request cap ($${this.maxUsdPerRequest})`), { code: "proxy_request_cap", status: 402 });
    }
    const s = this.summary();
    if (s.hourSpentUsd + amt > this.maxUsdPerHour + 1e-9) {
      throw Object.assign(new Error(`Would exceed proxy hourly spend cap ($${(s.hourSpentUsd + amt).toFixed(6)} > $${this.maxUsdPerHour})`), { code: "proxy_hour_cap", status: 402 });
    }
    if (s.sessionSpentUsd + amt > this.maxUsdPerSession + 1e-9) {
      throw Object.assign(new Error(`Would exceed proxy session spend cap ($${(s.sessionSpentUsd + amt).toFixed(6)} > $${this.maxUsdPerSession})`), { code: "proxy_session_cap", status: 402 });
    }
    const id = crypto.randomBytes(8).toString("hex");
    this.reservations.set(id, { at: this.nowFn(), usd: amt });
    let open = true;
    return {
      id,
      amountUsd: amt,
      commit: (actualUsd = amt) => {
        if (!open) return;
        open = false;
        this.reservations.delete(id);
        const finalUsd = Number.isFinite(Number(actualUsd)) && Number(actualUsd) >= 0 ? Number(actualUsd) : amt;
        this.sessionSpentUsd = Math.round((this.sessionSpentUsd + finalUsd) * 1e6) / 1e6;
        this.events.push({ at: this.nowFn(), usd: finalUsd });
        this._save();
      },
      cancel: () => {
        if (!open) return;
        open = false;
        this.reservations.delete(id);
      },
    };
  }
}

/** Rough prompt + tools token estimate for pre-bid context checks (matches worker byte heuristic). */
export function estimateRequestTokens(messages = [], tools = null) {
  let chars = 0;
  for (const m of messages || []) {
    if (!m) continue;
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) chars += typeof p === "string" ? p.length : typeof (p && p.text) === "string" ? p.text.length : 0;
    }
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
    chars += 16;
  }
  if (Array.isArray(tools) && tools.length) chars += JSON.stringify(tools).length;
  return Math.ceil(chars / 3.5) + 16;
}

/** Generate OpenClaw openclaw.json snippet and onboard CLI command for this proxy. */
export function openclawConfigSnippet({ port = DEFAULT_PORT, host = DEFAULT_HOST, model = "cod/auto-tools", contextWindow = 32768 } = {}) {
  const rawHost = String(host || DEFAULT_HOST);
  // URL authority needs brackets around a raw IPv6 literal. The bind host stays unchanged.
  const urlHost = rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  const baseUrl = `http://${urlHost}:${port}/v1`;
  const config = {
    models: {
      mode: "merge",
      providers: {
        "compute-on-demand": {
          baseUrl,
          api: "openai-completions",
          apiKey: "${COD_PROXY_TOKEN}",
          timeoutSeconds: 300,
          models: [
            {
              id: model,
              name: "Compute on Demand (auto, tool-capable)",
              reasoning: false,
              input: ["text"],
              contextWindow,
              maxTokens: LLM_MAX_TOKENS_CAP,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              compat: { requiresStringContent: true },
            },
          ],
        },
      },
    },
    agents: { defaults: { model: { primary: `compute-on-demand/${model}` } } },
  };
  const onboardCmd = [
    "openclaw onboard --non-interactive --accept-risk --skip-health \\",
    "  --auth-choice custom-api-key \\",
    `  --custom-base-url "${baseUrl}" \\`,
    `  --custom-model-id "${model}" \\`,
    '  --custom-provider-id "compute-on-demand" \\',
    '  --custom-api-key "$(cat ~/.compute-on-demand/proxy-token)" \\',
    "  --custom-compatibility openai",
  ].join("\n");
  return { baseUrl, config, onboardCmd };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function sendError(res, status, message, { type = "invalid_request_error", code = null } = {}) {
  return sendJson(res, status, { error: { message: String(message), type, param: null, code } });
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes`), { status: 413, code: "body_too_large" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sseEvent(res, obj) {
  if (res.writableEnded || res.destroyed) return;
  res.write("data: " + JSON.stringify(obj) + "\n\n");
}

function toOpenAiCompletion({ id, created, model, result, cod }) {
  const hasTools = Array.isArray(result.tool_calls) && result.tool_calls.length > 0;
  const msg = {
    role: "assistant",
    content: hasTools && !result.text ? null : (typeof result.text === "string" ? result.text : ""),
    ...(hasTools ? { tool_calls: result.tool_calls } : {}),
  };
  const finishReason = result.finish_reason || (hasTools ? "tool_calls" : "stop");
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: msg, finish_reason: finishReason }],
    usage: result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    ...(cod ? { cod } : {}),
  };
}


const FINAL_JOB_STATES = new Set(["Paid", "Refunded", "Resolved", "Challenged", "Committed", "Foreign"]);

/**
 * Durable record of every escrow job the proxy funds, plus the refund sweep for jobs that were refused, timed out or
 * never settled. The buyer reports a funded job through onUpdate the moment createJob confirms, so a job whose
 * provider then refuses it (the proxy answers "unfilled") is still remembered, across proxy restarts too.
 */
export class ProxyJobLedger {
  constructor({ file = null, log = () => {} } = {}) {
    this.file = file;
    this.log = log;
    this.jobs = new Map(); // jobId -> { jobId, status, deadline, priceUsd, recordedAt, updatedAt, refundTx?, lastError?, attempts? }
    this.refundErrors = 0;
    this.lastRefundError = null;
    this.lastSweepAt = null;
    if (file) this._load();
  }
  _load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const rec of Array.isArray(j.jobs) ? j.jobs : []) {
        if (rec && rec.jobId != null && rec.jobId !== "") this.jobs.set(String(rec.jobId), { ...rec, jobId: String(rec.jobId) });
      }
    } catch { /* fresh ledger */ }
  }
  _save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = this.file + ".tmp." + process.pid;
      // keep the file bounded: newest 2000 records
      const all = [...this.jobs.values()].sort((a, b) => (a.recordedAt || 0) - (b.recordedAt || 0)).slice(-2000);
      fs.writeFileSync(tmp, JSON.stringify({ jobs: all }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch {}
    } catch (e) {
      this.log(`[proxy] could not save job ledger: ${e && e.message || e}`);
    }
  }
  /** Record (or update) a job the buyer reported. Returns the record, or null if the update names no job. */
  record(info) {
    if (!info || info.jobId == null || info.jobId === "") return null;
    const id = String(info.jobId);
    if (!/^\d+$/.test(id)) return null;
    const prev = this.jobs.get(id);
    const status = info.status ? String(info.status) : (prev ? prev.status : "Funded");
    // never move a final record back to an open state
    const next = prev && FINAL_JOB_STATES.has(prev.status) && !FINAL_JOB_STATES.has(status) ? prev.status : status;
    const deadline = Number(info.deadline ?? info.refundAfter ?? (prev && prev.deadline)) || (prev && prev.deadline) || null;
    const priceUsd = info.quote && Number(info.quote.priceUsd) > 0 ? Number(info.quote.priceUsd)
      : info.receipt && Number(info.receipt.priceUsd) > 0 ? Number(info.receipt.priceUsd)
      : (prev ? prev.priceUsd : null);
    const rec = { ...(prev || { recordedAt: Date.now() }), jobId: id, status: next, deadline, priceUsd: priceUsd ?? null, updatedAt: Date.now() };
    if (info.reason && !rec.reason) rec.reason = String(info.reason).slice(0, 200);
    this.jobs.set(id, rec);
    this._save();
    return rec;
  }
  open() {
    return [...this.jobs.values()].filter((r) => !FINAL_JOB_STATES.has(r.status));
  }
  summary() {
    const all = [...this.jobs.values()];
    return {
      tracked: all.length,
      pendingRefund: this.open().length,
      refunded: all.filter((r) => r.status === "Refunded").length,
      refundErrors: this.refundErrors,
      lastRefundError: this.lastRefundError,
      lastSweepAt: this.lastSweepAt,
    };
  }
}

/**
 * Create the local OpenAI-compatible HTTP proxy around a Buyer instance.
 */
export function createOpenAiProxy({
  buyer,
  pricing = loadPricing(),
  chainId = null,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  allowLan = false,
  token = null,
  tokenFile = null,
  spendFile = null,
  jobsFile = undefined,
  refundSweepMs = null,
  autoRefund = true,
  maxUsdPerRequest = 0.005,
  maxUsdPerHour = 0.25,
  maxUsdPerSession = 1.0,
  maxRpm = 20,
  maxConcurrent = 2,
  defaultMaxTokens = DEFAULT_PROXY_MAX_TOKENS,
  minToolParamsB = 7,
  allowModels = null,
  stickyTtlMs = DEFAULT_STICKY_TTL_MS,
  keepaliveMs = 5000,
  asyncRelease = true,
  env = process.env,
  log = () => {},
} = {}) {
  if (!buyer) throw new Error("createOpenAiProxy requires a buyer instance");
  const cid = Number(chainId ?? (buyer.cfg && buyer.cfg.chainId) ?? 0);
  // Mainnet gate, same rule as the rest of the node (chain.js assertSafeChain): Base mainnet (8453) only with the
  // explicit opt-in COD_ALLOW_MAINNET=8453. The reviewed mainnet release sets that itself (easy/paths.js network()).
  // Every other mainnet chain stays refused.
  if (MAINNET_CHAIN_IDS.has(cid) && !(cid === 8453 && String(env.COD_ALLOW_MAINNET || "") === "8453")) {
    throw Object.assign(
      new Error(
        cid === 8453
          ? "Refusing to start OpenClaw proxy on Base mainnet (chain 8453): set COD_ALLOW_MAINNET=8453 to use real USDC (or use the reviewed mainnet release)"
          : `Refusing to start OpenClaw proxy on mainnet chain ${cid}: only Base mainnet (8453) is supported, with COD_ALLOW_MAINNET=8453`
      ),
      { code: "mainnet_refused" }
    );
  }
  if (!isLoopbackHost(host) && !allowLan) {
    throw Object.assign(new Error(`Proxy refuses to bind non-loopback host "${host}" without allowLan: true`), { code: "not_loopback" });
  }
  const authToken = token || (tokenFile ? loadOrCreateProxyToken(tokenFile) : crypto.randomBytes(24).toString("hex"));
  if (!isLoopbackHost(host) && (!authToken || authToken.length < 16)) {
    throw Object.assign(new Error("allowLan requires a bearer token of at least 16 characters"), { code: "missing_token" });
  }

  const ledger = new ProxySpendLedger({ file: spendFile, maxUsdPerRequest, maxUsdPerHour, maxUsdPerSession });
  // jobsFile: undefined = beside the spend ledger (durable); null = memory only
  const jobsPath = jobsFile === undefined ? (spendFile ? path.join(path.dirname(spendFile), "proxy-jobs.json") : null) : jobsFile;
  const jobLedger = new ProxyJobLedger({ file: jobsPath, log });
  const noteJob = (info) => {
    try {
      if (info && info.jobId != null) jobLedger.record(info);
    } catch (e) {
      log(`[proxy] could not record job: ${e && e.message || e}`);
    }
  };
  let sweepTimer = null;
  let sweepKick = null;
  let sweeping = false;

  /** Refund recorded jobs that are still Funded on-chain past their deadline (refused / timed out / never settled). */
  async function refundSweep() {
    if (sweeping) return [];
    sweeping = true;
    const done = [];
    try {
      jobLedger.lastSweepAt = Date.now();
      const open = jobLedger.open();
      if (!open.length) return done;
      const escrow = buyer.c && buyer.c.escrow;
      if (!escrow || typeof escrow.jobs !== "function" || typeof buyer.refund !== "function") return done;
      // The contract allows refund() only once the block timestamp passes the deadline, so use chain time when we can
      // read it (a PC clock running ahead would otherwise send refunds that revert).
      let now = Math.floor(Date.now() / 1000);
      if (buyer.chain && typeof buyer.chain.send === "function") {
        const ct = await chainNow(buyer.chain).catch(() => null);
        if (Number(ct) > 0) now = Number(ct);
      }
      const me = buyer.signer && buyer.signer.address ? String(buyer.signer.address).toLowerCase() : null;
      for (const rec of open) {
        try {
          const j = await escrow.jobs(rec.jobId);
          if (!j) continue;
          if (me && j.buyer && String(j.buyer).toLowerCase() !== me) {
            jobLedger.record({ jobId: rec.jobId, status: "Foreign" });
            continue;
          }
          const st = JOB_STATUS[Number(j.status)] || "None";
          const deadline = Number(j.deadline) || Number(rec.deadline) || 0;
          if (st === "Funded") {
            if (!deadline || now <= deadline) {
              if (deadline && Number(rec.deadline) !== deadline) jobLedger.record({ jobId: rec.jobId, deadline });
              continue;
            }
            const r = await buyer.refund(rec.jobId);
            const cur = jobLedger.jobs.get(rec.jobId);
            if (cur) { cur.refundTx = r && r.tx || null; cur.refundedUsd = r && r.refundedUsd; cur.lastError = undefined; }
            jobLedger.record({ jobId: rec.jobId, status: "Refunded" });
            log(`[proxy] job #${rec.jobId} was still Funded past its deadline; refunded $${r && r.refundedUsd} automatically`);
            done.push(rec.jobId);
          } else if (st !== "None") {
            jobLedger.record({ jobId: rec.jobId, status: st });
          }
        } catch (e) {
          const msg = String(e && (e.shortMessage || e.message) || e).slice(0, 200);
          jobLedger.refundErrors += 1;
          jobLedger.lastRefundError = { at: Date.now(), jobId: rec.jobId, error: msg };
          const cur = jobLedger.jobs.get(rec.jobId);
          if (cur) { cur.lastError = msg; cur.attempts = (cur.attempts || 0) + 1; jobLedger._save(); }
          log(`[proxy] auto-refund of job #${rec.jobId} failed: ${msg}`);
        }
      }
    } finally {
      sweeping = false;
    }
    return done;
  }

  function startRefundSweep() {
    if (!autoRefund || sweepTimer || env.COD_AUTO_REFUND === "0") return;
    const every = Number(refundSweepMs) > 0 ? Number(refundSweepMs) : Number(env.COD_REFUND_SWEEP_MS) > 0 ? Number(env.COD_REFUND_SWEEP_MS) : 60000;
    const run = () => refundSweep().catch((e) => log(`[proxy] refund sweep: ${e && e.message || e}`));
    sweepKick = setTimeout(run, Math.min(5000, every));
    sweepTimer = setInterval(run, every);
    sweepKick.unref?.();
    sweepTimer.unref?.();
  }
  function stopRefundSweep() {
    if (sweepTimer) clearInterval(sweepTimer);
    if (sweepKick) clearTimeout(sweepKick);
    sweepTimer = sweepKick = null;
  }
  const allowedModelSet = Array.isArray(allowModels) && allowModels.length ? new Set(allowModels) : null;
  const stickyMap = new Map(); // sessionKey -> { peerId, addrs, wallet, model, llmProto, llmStream, lastUsedAt }
  const rpmTimestamps = [];
  let inFlight = 0;
  let modelsCache = { at: 0, entries: [], providers: [] };
  let boundPort = port;
  const releaseErrors = [];

  function checkRpm() {
    const now = Date.now();
    while (rpmTimestamps.length && now - rpmTimestamps[0] > 60_000) rpmTimestamps.shift();
    if (rpmTimestamps.length >= maxRpm) return false;
    rpmTimestamps.push(now);
    return true;
  }

  function hostHeaderOk(req) {
    const h = String(req.headers.host || "").toLowerCase();
    if (!h) return false;
    if (allowLan) return true;
    const valid = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`, "127.0.0.1", "localhost", "[::1]"]);
    return valid.has(h);
  }

  async function discoverCatalog({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - modelsCache.at < 15_000 && modelsCache.entries.length) return modelsCache;
    let discovered = [];
    try {
      if (typeof buyer.discover === "function") {
        discovered = (await buyer.discover("/cod/llm", { timeoutMs: 4000 })) || [];
      }
    } catch { /* fall back to gossip offers */ }
    const byPeer = new Map();
    for (const p of discovered) if (p && p.peerId) byPeer.set(p.peerId, p);
    if (buyer.offers && typeof buyer.offers.entries === "function") {
      for (const [peerId, offer] of buyer.offers.entries()) {
        if (!offer || (now - (offer.ts || 0) > OFFER_FRESH_MS)) continue;
        const llm = (offer.models && offer.models.llm) || [];
        if (!llm.length) continue;
        const prev = byPeer.get(peerId) || {};
        byPeer.set(peerId, { ...prev, ...offer, peerId, addrs: prev.addrs || offer.addrs || [] });
      }
    }

    const byModel = new Map();
    const providers = [...byPeer.values()];
    for (const p of providers) {
      const llms = (p.models && p.models.llm) || [];
      const isV11 = p.llmProto === "1.1";
      const isStream = p.llmStream === true;
      const seenHere = new Map();
      for (const m of llms) {
        if (!m || !m.id) continue;
        if (allowedModelSet && !allowedModelSet.has(m.id)) continue;
        let agg = byModel.get(m.id);
        if (!agg) {
          agg = {
            id: m.id,
            object: "model",
            created: Math.floor(now / 1000),
            owned_by: "compute-on-demand",
            cod: {
              providers: 0,
              v11Providers: 0,
              toolProviders: 0,
              streamProviders: 0,
              family: m.family || null,
              paramsB: m.paramsB ?? null,
              quant: m.quant || null,
              contextLength: m.contextLength || null,
              tokensPerSec: m.tokensPerSec || null,
              supportsTools: m.supportsTools ?? null,
              priceUsdAt512: S.priceUsd(pricing, "llm_chat", { max_tokens: 512 }),
              priceUsdAt2048: S.priceUsd(pricing, "llm_chat", { max_tokens: 2048 }),
            },
          };
          byModel.set(m.id, agg);
        }
        const knownFamily = (v) => typeof v === "string" && v && v !== "unknown";
        if (!knownFamily(agg.cod.family) && knownFamily(m.family)) agg.cod.family = m.family;
        if (agg.cod.paramsB == null && m.paramsB != null) agg.cod.paramsB = m.paramsB;
        if (!agg.cod.quant && m.quant) agg.cod.quant = m.quant;
        if (m.supportsTools === true) agg.cod.supportsTools = true;
        else if (m.supportsTools === false && agg.cod.supportsTools !== true) agg.cod.supportsTools = false;
        const prevSeen = seenHere.get(m.id);
        if (prevSeen) {
          if (isV11 && m.supportsTools !== false && !prevSeen.tool) {
            agg.cod.toolProviders += 1;
            prevSeen.tool = true;
          }
          continue;
        }
        const tool = isV11 && m.supportsTools !== false;
        seenHere.set(m.id, { tool });
        agg.cod.providers += 1;
        if (isV11) agg.cod.v11Providers += 1;
        if (tool) agg.cod.toolProviders += 1;
        if (isStream) agg.cod.streamProviders += 1;
        if (m.contextLength && (!agg.cod.contextLength || m.contextLength > agg.cod.contextLength)) agg.cod.contextLength = m.contextLength;
        if (m.tokensPerSec && (!agg.cod.tokensPerSec || m.tokensPerSec > agg.cod.tokensPerSec)) agg.cod.tokensPerSec = m.tokensPerSec;
        if (m.supportsTools === true) agg.cod.supportsTools = true;
      }
    }

    const entries = [...byModel.values()];
    modelsCache = { at: now, entries, providers };
    return modelsCache;
  }

  function resolveModelSpec(rawModel, hasTools) {
    let m = String(rawModel || "cod/auto").trim();
    if (m.startsWith("cod:")) m = m.slice(4);
    const autoTools = m === "cod/auto-tools";
    const autoAny = m === "cod/auto" || m === "auto" || m === "";
    const want = {};
    let explicitModel = null;
    if (autoTools || (autoAny && hasTools)) {
      want.tools = true;
      want.llmProto = "1.1";
      if (minToolParamsB > 0) want.minParamsB = minToolParamsB;
    } else if (!autoAny) {
      if (allowedModelSet && !allowedModelSet.has(m)) {
        throw Object.assign(new Error(`Model "${m}" is not in proxy allowModels`), { status: 403, code: "model_not_allowed" });
      }
      explicitModel = m;
      want.model = m;
      if (hasTools) {
        want.tools = true;
        want.llmProto = "1.1";
      }
    }
    return { explicitModel, want, needsV11: hasTools || autoTools, requestedId: rawModel || "cod/auto" };
  }

  function stickyEligible(entry, want, needsV11) {
    if (!entry) return false;
    const now = Date.now();
    if (now - entry.lastUsedAt > stickyTtlMs) return false;
    if (needsV11 && entry.llmProto !== "1.1") return false;
    // Check live offer freshness & loadState if buyer exposes them (respects gaming pause / offline).
    const offer = buyer.offers && buyer.offers.get(entry.peerId);
    if (offer) {
      if (now - (offer.ts || 0) > OFFER_FRESH_MS) return false;
      if (needsV11 && offer.llmProto !== "1.1") return false;
      const llmList = (offer.models && offer.models.llm) || [];
      if (llmList.length && !llmList.some((m) => (!entry.model || m.id === entry.model) && !unmet(m, want))) return false;
    }
    if (typeof buyer.loadState === "function") {
      const ls = buyer.loadState(entry.peerId, now);
      if (ls && ls.busy === true) return false;
    }
    return true;
  }

  function isFallbackableStickyError(e) {
    const code = e && e.code;
    if (["provider_busy", "provider_refused", "provider_unreachable", "no_providers", "busy", "policy", "too_long", "not_offered", "no_v11_provider"].includes(code)) return true;
    const msg = String((e && e.message) || "");
    return /busy|paused|gaming|not accepting|no provider accepted|unreachable|not offered|too long/i.test(msg);
  }

  async function handleChatCompletions(req, res) {
    let body;
    try {
      const raw = await readBody(req);
      body = JSON.parse(raw || "{}");
    } catch (e) {
      return sendError(res, e.status || 400, e.message || "Invalid JSON body", { code: e.code || "bad_json" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendError(res, 400, "Request body must be a JSON object");
    }
    if (body.n != null && Number(body.n) !== 1) {
      return sendError(res, 400, "Only n=1 is supported", { code: "unsupported_n" });
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return sendError(res, 400, "messages must be a non-empty array", { code: "bad_messages" });
    }

    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    let spec;
    try {
      spec = resolveModelSpec(body.model, hasTools);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, { code: e.code });
    }

    const rawMax = body.max_completion_tokens ?? body.max_tokens;
    const maxTokens = rawMax != null && Number.isFinite(Number(rawMax))
      ? Math.max(1, Math.min(LLM_MAX_TOKENS_CAP, Math.round(Number(rawMax))))
      : Math.min(LLM_MAX_TOKENS_CAP, defaultMaxTokens);

    const llmArgs = {
      messages: body.messages,
      max_tokens: maxTokens,
      ...(spec.explicitModel ? { model: spec.explicitModel } : {}),
      ...(body.temperature != null ? { temperature: Number(body.temperature) } : {}),
      ...(hasTools ? { tools: body.tools, llm_proto: "1.1" } : {}),
      ...(body.tool_choice !== undefined ? { tool_choice: body.tool_choice, llm_proto: "1.1" } : {}),
      ...(typeof body.parallel_tool_calls === "boolean" ? { parallel_tool_calls: body.parallel_tool_calls, llm_proto: "1.1" } : {}),
      ...(body.response_format != null ? { response_format: body.response_format, llm_proto: "1.1" } : {}),
      ...(body.stop != null ? { stop: body.stop, llm_proto: "1.1" } : {}),
      ...(body.top_p != null ? { top_p: Number(body.top_p), llm_proto: "1.1" } : {}),
      ...(body.seed != null ? { seed: Number(body.seed), llm_proto: "1.1" } : {}),
      ...(spec.needsV11 ? { llm_proto: "1.1" } : {}),
    };

    // Normalize early so bad shapes fail fast with 400 before bidding or reserving spend.
    let normArgs;
    try {
      normArgs = S.normalizeArgs("llm_chat", llmArgs, pricing);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, { code: "bad_request" });
    }

    // Pre-bid context-window & v1.1 host availability check against known catalog (if catalog is populated).
    const cat = await discoverCatalog();
    const estTokens = estimateRequestTokens(normArgs.messages, normArgs.tools);
    if (cat.providers.length > 0) {
      const candidates = [];
      for (const p of cat.providers) {
        if (spec.needsV11 && p.llmProto !== "1.1") continue;
        for (const m of (p.models && p.models.llm) || []) {
          if (!unmet(m, spec.want)) candidates.push({ p, m });
        }
      }
      if (spec.needsV11 && candidates.length === 0) {
        return sendError(res, 503, "No tool-capable llm_chat v1.1 host online matching this request (refusing silent downgrade)", { type: "server_error", code: "no_v11_provider" });
      }
      const withCtx = candidates.filter((c) => Number(c.m.contextLength) > 0);
      if (withCtx.length > 0 && !withCtx.some((c) => c.m.contextLength >= estTokens + Math.min(maxTokens, 256))) {
        const biggest = Math.max(...withCtx.map((c) => c.m.contextLength));
        return sendError(res, 413, `Estimated prompt (${estTokens} tokens) exceeds the largest online host context window (${biggest} tokens)`, { code: "context_length_exceeded" });
      }
    }

    // Estimate worst-case price & reserve proxy spend caps atomically.
    const refUsd = S.priceUsd(pricing, "llm_chat", normArgs);
    let estPriceUsd = refUsd;
    try {
      const mq = typeof buyer.marketQuote === "function" ? buyer.marketQuote("llm_chat", normArgs) : null;
      if (mq && Number(mq.bidUsd) > 0) estPriceUsd = Math.max(refUsd, Number(mq.bidUsd));
    } catch {}
    const maxPriceUsd = Math.min(estPriceUsd, ledger.maxUsdPerRequest);
    let spendHold;
    try {
      spendHold = ledger.reserve(estPriceUsd);
    } catch (e) {
      return sendError(res, e.status || 402, e.message, { type: "insufficient_quota", code: e.code || "spend_cap" });
    }

    const wantStream = body.stream === true;
    const includeUsage = Boolean(body.stream_options && body.stream_options.include_usage);
    const completionId = "chatcmpl-" + crypto.randomBytes(12).toString("hex");
    const created = Math.floor(Date.now() / 1000);
    let sseStarted = false;
    let keepaliveTimer = null;
    let emittedVisible = false;
    let streamedText = "";
    const streamedTools = new Map(); // index -> { id, type, name, arguments }
    let sentRoleChunk = false;

    const startSse = () => {
      if (sseStarted) return;
      sseStarted = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.write(": cod job starting\n\n");
      keepaliveTimer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(": cod job running\n\n");
      }, keepaliveMs);
      if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
    };

    const stopKeepalive = () => {
      if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
    };

    const emitProgressComment = (p) => {
      if (!wantStream || res.writableEnded || res.destroyed) return;
      if (!sseStarted) startSse();
      const phase = p && typeof p.phase === "string" ? p.phase : "running";
      const pct = p && Number.isFinite(Number(p.pct)) ? " " + Math.round(Number(p.pct)) + "%" : "";
      const tok = p && Number.isFinite(Number(p.tokens)) ? " " + Math.round(Number(p.tokens)) + "tok" : "";
      res.write(`: cod progress ${phase}${pct}${tok}\n\n`);
    };

    const onProgress = wantStream ? (p) => emitProgressComment(p) : null;

    const onDelta = wantStream ? (delta) => {
      if (!delta || typeof delta !== "object" || res.writableEnded || res.destroyed) return;
      if (delta.type === "progress") { emitProgressComment(delta); return; }
      const outDelta = {};
      if (typeof delta.content === "string" && delta.content) outDelta.content = delta.content;
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        const cleanTools = [];
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const idx = Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : streamedTools.size;
          const entry = { index: idx };
          let cur = streamedTools.get(idx);
          if (!cur) { cur = { id: "", type: "function", name: "", arguments: "" }; streamedTools.set(idx, cur); }
          if (typeof tc.id === "string" && tc.id) { entry.id = tc.id; if (!cur.id) cur.id = tc.id; }
          if (typeof tc.type === "string" && tc.type) { entry.type = tc.type; cur.type = tc.type; }
          if (tc.function && typeof tc.function === "object") {
            const fnOut = {};
            if (typeof tc.function.name === "string" && tc.function.name) { fnOut.name = tc.function.name; cur.name += tc.function.name; }
            if (typeof tc.function.arguments === "string" && tc.function.arguments) { fnOut.arguments = tc.function.arguments; cur.arguments += tc.function.arguments; }
            if (Object.keys(fnOut).length) entry.function = fnOut;
          }
          if (entry.id || entry.function) cleanTools.push(entry);
        }
        if (cleanTools.length) outDelta.tool_calls = cleanTools;
      }
      if (!Object.keys(outDelta).length) return;
      if (!sseStarted) startSse();
      if (!sentRoleChunk) {
        sentRoleChunk = true;
        sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: spec.explicitModel || spec.requestedId, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      }
      emittedVisible = true;
      if (outDelta.content) streamedText += outDelta.content;
      sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: spec.explicitModel || spec.requestedId, choices: [{ index: 0, delta: outDelta, finish_reason: null }] });
    } : null;

    if (wantStream) startSse();

    const sessionId = String(req.headers["x-cod-session"] || body.user || "default").slice(0, 128);
    const stickyKey = sessionId + "|" + (spec.explicitModel || (spec.needsV11 ? "auto-tools" : "auto"));
    const sticky = stickyMap.get(stickyKey);

    const runOpts = {
      maxPriceUsd,
      want: spec.want,
      release: true,
      asyncRelease,
      onDelta,
      onProgress,
      canRetry: wantStream ? () => !emittedVisible : undefined,
      onUpdate: noteJob,
      onReleaseError: (err) => {
        releaseErrors.push({ at: Date.now(), error: String(err && err.message || err) });
        if (releaseErrors.length > 100) releaseErrors.shift();
        log(`[proxy] async release error: ${err && err.message || err}`);
      },
    };

    let jobOut;
    try {
      if (sticky && stickyEligible(sticky, spec.want, spec.needsV11)) {
        try {
          jobOut = await buyer.runJob("llm_chat", normArgs, {
            ...runOpts,
            peer: { peerId: sticky.peerId, addrs: sticky.addrs, wallet: sticky.wallet },
          });
        } catch (se) {
          if (!isFallbackableStickyError(se)) throw se;
          log(`[proxy] sticky host ${sticky.peerId.slice(-6)} unavailable (${se.code || se.message}); falling back to market discovery`);
          stickyMap.delete(stickyKey);
          jobOut = await buyer.runJob("llm_chat", normArgs, runOpts);
        }
      } else {
        if (sticky) stickyMap.delete(stickyKey);
        jobOut = await buyer.runJob("llm_chat", normArgs, runOpts);
      }

      if (jobOut && jobOut.jobId != null) noteJob(jobOut);
      if (!jobOut || jobOut.status === "unfilled" || !jobOut.result) {
        spendHold.cancel();
        stopKeepalive();
        const msg = (jobOut && (jobOut.reason || jobOut.error)) || "No provider filled the job";
        if (wantStream) {
          sseEvent(res, { error: { message: msg, type: "server_error", code: "unfilled" } });
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        return sendError(res, 503, msg, { type: "server_error", code: "unfilled" });
      }

      const paidUsd = Number(jobOut.receipt && jobOut.receipt.priceUsd) || estPriceUsd;
      spendHold.commit(paidUsd);

      // Update sticky host on success.
      if (jobOut.provider && jobOut.provider.peerId) {
        const offer = buyer.offers && buyer.offers.get(jobOut.provider.peerId);
        stickyMap.set(stickyKey, {
          peerId: jobOut.provider.peerId,
          wallet: jobOut.provider.wallet,
          addrs: (offer && offer.addrs) || [],
          model: (jobOut.result && jobOut.result.model) || spec.explicitModel || null,
          llmProto: (offer && offer.llmProto) || (spec.needsV11 ? "1.1" : null),
          llmStream: Boolean(offer && offer.llmStream),
          lastUsedAt: Date.now(),
        });
      }

      const finalModel = (jobOut.result && jobOut.result.model) || spec.explicitModel || spec.requestedId;
      const codMeta = {
        jobId: jobOut.jobId,
        priceUsd: paidUsd,
        provider: jobOut.provider && jobOut.provider.peerId,
        model: finalModel,
        status: jobOut.status,
        releasing: Boolean(jobOut.releasing),
      };

      stopKeepalive();
      if (!wantStream) {
        return sendJson(res, 200, toOpenAiCompletion({ id: completionId, created, model: finalModel, result: jobOut.result, cod: codMeta }));
      }

      const finalText = typeof jobOut.result.text === "string" ? jobOut.result.text : "";
      const finalTools = Array.isArray(jobOut.result.tool_calls) ? jobOut.result.tool_calls : [];
      const hasResultTools = finalTools.length > 0;
      const finishReason = jobOut.result.finish_reason || (hasResultTools ? "tool_calls" : "stop");
      if (!emittedVisible) {
        // Synthetic SSE fallback when host didn't stream any visible tokens (no live stream or reasoning/progress only).
        if (!sentRoleChunk) {
          sentRoleChunk = true;
          sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        }
        if (finalText) {
          sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: { content: finalText }, finish_reason: null }] });
        }
        if (hasResultTools) {
          const indexed = finalTools.map((tc, index) => ({ index, ...tc }));
          sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: { tool_calls: indexed }, finish_reason: null }] });
        }
      } else {
        // Reconcile streamed prefix against the recovered final result: emit only missing suffixes, or signal mismatch on divergence.
        let mismatch = null;
        if (streamedText && !finalText.startsWith(streamedText)) {
          mismatch = "Streamed text diverged from recovered final result";
        }
        const toolSuffixes = [];
        if (!mismatch) {
          for (const idx of streamedTools.keys()) {
            if (idx >= finalTools.length) { mismatch = `Streamed tool call index ${idx} missing from recovered final result`; break; }
          }
        }
        if (!mismatch) {
          for (let idx = 0; idx < finalTools.length; idx++) {
            const ft = finalTools[idx] || {};
            const fName = String((ft.function && ft.function.name) || "");
            const fArgs = String((ft.function && ft.function.arguments) || "");
            const st = streamedTools.get(idx);
            if (!st) {
              toolSuffixes.push({ index: idx, ...(ft.id ? { id: ft.id } : {}), type: ft.type || "function", function: { name: fName, arguments: fArgs } });
              continue;
            }
            if (st.id && ft.id && st.id !== ft.id) { mismatch = `Streamed tool call ${idx} id diverged from recovered final result`; break; }
            if (!fName.startsWith(st.name)) { mismatch = `Streamed tool call ${idx} name diverged from recovered final result`; break; }
            if (!fArgs.startsWith(st.arguments)) { mismatch = `Streamed tool call ${idx} arguments diverged from recovered final result`; break; }
            const needId = !st.id && ft.id ? ft.id : null;
            const needName = fName.slice(st.name.length);
            const needArgs = fArgs.slice(st.arguments.length);
            if (needId || needName || needArgs) {
              const fn = {};
              if (needName) fn.name = needName;
              if (needArgs) fn.arguments = needArgs;
              toolSuffixes.push({ index: idx, ...(needId ? { id: needId, type: ft.type || "function" } : {}), ...(Object.keys(fn).length ? { function: fn } : {}) });
            }
          }
        }
        if (mismatch) {
          sseEvent(res, { error: { message: mismatch, type: "server_error", code: "stream_mismatch" } });
          if (!res.writableEnded && !res.destroyed) {
            res.write("data: [DONE]\n\n");
            res.end();
          }
          return;
        }
        const textSuffix = finalText.slice(streamedText.length);
        if (textSuffix) {
          sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: { content: textSuffix }, finish_reason: null }] });
        }
        if (toolSuffixes.length) {
          sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: { tool_calls: toolSuffixes }, finish_reason: null }] });
        }
      }
      sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
      if (includeUsage && jobOut.result.usage) {
        sseEvent(res, { id: completionId, object: "chat.completion.chunk", created, model: finalModel, choices: [], usage: jobOut.result.usage });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } catch (e) {
      if (e && e.jobId != null) noteJob({ jobId: e.jobId, status: "Funded", deadline: e.refundAfter, reason: e.code || e.message });
      spendHold.cancel();
      stopKeepalive();
      const status = e.code === "spend_cap" || e.code === "insufficient_usdc" || e.code === "insufficient_usdc_allowance" ? 402
        : e.code === "too_long" ? 413
        : e.code === "no_v11_provider" || e.code === "no_providers" ? 503
        : e.status || 502;
      if (wantStream && sseStarted) {
        sseEvent(res, { error: { message: e.message || String(e), type: "server_error", code: e.code || "job_failed" } });
        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      }
      return sendError(res, status, e.message || String(e), { type: status >= 500 ? "server_error" : "invalid_request_error", code: e.code || "job_failed" });
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 1. DNS-rebinding Host header check
      if (!hostHeaderOk(req)) return sendError(res, 421, "Wrong Host header (loopback only)", { code: "wrong_host" });
      // 2. CSRF Origin rejection (browsers send Origin on cross-site fetches)
      if (req.headers.origin) return sendError(res, 403, "Browser Origin header is not allowed on the local proxy", { code: "origin_forbidden" });
      // 3. Bearer token auth
      const auth = String(req.headers.authorization || "");
      const m = /^Bearer\s+(.+)$/i.exec(auth);
      if (!m || !timingSafeEq(m[1].trim(), authToken)) {
        res.setHeader("www-authenticate", 'Bearer realm="compute-on-demand"');
        return sendError(res, 401, "Missing or invalid bearer token", { type: "authentication_error", code: "invalid_api_key" });
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { ok: true, chainId: cid, spend: ledger.summary(), stickyHosts: stickyMap.size, releaseErrors: releaseErrors.length, refunds: jobLedger.summary() });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const cat = await discoverCatalog({ force: url.searchParams.get("refresh") === "1" });
        return sendJson(res, 200, { object: "list", data: cat.entries });
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/models/".length));
        const cat = await discoverCatalog();
        const found = cat.entries.find((e) => e.id === id);
        if (!found) return sendError(res, 404, `Model "${id}" is not currently online`, { code: "model_not_found" });
        return sendJson(res, 200, found);
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        if (!checkRpm()) return sendError(res, 429, `Rate limit exceeded (max ${maxRpm} requests/min)`, { type: "rate_limit_error", code: "rate_limit" });
        if (inFlight >= maxConcurrent) return sendError(res, 429, `Too many concurrent requests (max ${maxConcurrent})`, { type: "rate_limit_error", code: "concurrency_limit" });
        inFlight += 1;
        try {
          await handleChatCompletions(req, res);
        } finally {
          inFlight -= 1;
        }
        return;
      }
      return sendError(res, 404, `Unknown endpoint ${req.method} ${url.pathname}`, { code: "not_found" });
    } catch (e) {
      if (!res.headersSent) return sendError(res, 500, e.message || "Internal proxy error", { type: "server_error" });
    }
  });

  return {
    server,
    ledger,
    jobLedger,
    stickyMap,
    releaseErrors,
    refundSweep,
    get token() { return authToken; },
    get port() { return boundPort; },
    get url() { return `http://${host}:${boundPort}`; },
    listen(p = port) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(p, host, () => {
          server.removeListener("error", reject);
          boundPort = server.address().port;
          startRefundSweep();
          resolve(this.url);
        });
      });
    },
    async close() {
      stopRefundSweep();
      await new Promise((resolve) => server.close(() => resolve()));
      if (typeof buyer.flushReleases === "function") await buyer.flushReleases().catch(() => {});
    },
  };
}
