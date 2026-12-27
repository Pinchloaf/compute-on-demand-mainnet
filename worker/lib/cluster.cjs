"use strict";
// Cluster provider: ONE provider fronts a llama.cpp RPC cluster (llama-server --rpc host:port,...) and is paid as one
// provider by the unchanged escrow. This module only answers "is the whole cluster able to serve right now?" and
// aborts a running job fast when a shard is lost. See docs/cluster-provider.md.
//
// config.json (worker home):  backends.lmstudio.url = http://127.0.0.1:<front port>   (the llama-server front)
//   backends.lmstudio.cluster = { "enabled": true, "workers": ["192.168.137.248:50052"], "label": "PC + Z640",
//                                 "expectedTokensPerSec": 7 }
// Health = front /health answers AND a 1-token canary completion (which really crosses every shard) succeeds.
// The canary is skipped while all decoding slots are busy (a busy front is alive; a hung one fails /health).
// rpc-server is NOT probed with a TCP connect: it serves one client at a time (listen backlog 1), so probes would
// queue behind the front's connection and give false "down" answers.


/**
 * Reasons from the cluster health check reach remote buyers (pre-flight refusal: "model cluster is unhealthy right now (...)").
 * A backend error body can echo worker addresses ("failed to connect to RPC server 192.168.x.x:50052"), model paths or
 * hostnames, so strip anything address-, path- or host-shaped before the reason leaves this module.
 */
function redactClusterDetail(text) {
  return String(text == null ? "" : text)
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b/g, "<addr>")
    .replace(/\[?[0-9a-fA-F]{0,4}(?::[0-9a-fA-F]{0,4}){2,7}\]?(?::\d{1,5})?/g, (m) => (m.includes(":") && /[a-fA-F]|::/.test(m) ? "<addr>" : m))
    .replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, "<path>")
    .replace(/(^|[\s"'(=:])(?:\/[\w.~-]+){2,}\/?/g, "$1<path>")
    .replace(/\b(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|home|ts\.net))(?::\d{1,5})?\b/gi, "<host>")
    .slice(0, 200);
}


/** Cluster label as it may appear in public offers: never an address, path or hostname, even if the owner typed one. */
function publicClusterLabel(label) {
  const t = redactClusterDetail(label == null ? "" : String(label)).replace(/<(addr|path|host)>/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  return t || "llama.cpp RPC cluster";
}

const REG = new Map(); // front base url -> { at, res, canaryAt, canaryOk }
const PROG = new Map(); // front base url -> Map(slot id -> { n: tokens decoded so far, at: when it last changed })

function num(v, d, lo, hi) {
  const x = Number(v);
  return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
}
/** Normalised cluster settings from backends.lmstudio, or null when this provider is not a cluster front. */
function clusterConfig(lm) {
  const c = lm && lm.cluster;
  if (!c || typeof c !== "object" || c.enabled === false) return null;
  const workers = (Array.isArray(c.workers) ? c.workers : []).map((w) => String(w).trim()).filter(Boolean).slice(0, 32);
  return {
    workers,
    label: publicClusterLabel(c.label),
    expectedTokensPerSec: Number(c.expectedTokensPerSec) > 0 ? Number(c.expectedTokensPerSec) : null,
    healthTimeoutMs: num(c.healthTimeoutMs, 3000, 200, 30000),
    canaryTimeoutMs: num(c.canaryTimeoutMs, 30000, 1000, 120000),
    canaryMaxAgeMs: num(c.canaryMaxAgeMs, 45000, 0, 600000),
    cacheMs: num(c.cacheMs, 5000, 0, 60000),
    watchEveryMs: num(c.watchEveryMs, 4000, 200, 60000),
    watchFailures: Math.round(num(c.watchFailures, 2, 1, 10)),
    stallSec: num(c.stallSec, 20, 1, 600),
    // time budget of one job on this (slow) cluster; the provider also caps it by the escrow deadline
    jobTimeLimitSec: Math.round(num(c.jobTimeLimitSec, 120, 20, 420)),
    expectedPromptTokensPerSec: Number(c.expectedPromptTokensPerSec) > 0 ? Number(c.expectedPromptTokensPerSec) : null,
    // admission: refuse a job (before any lock) when the time left after reading the prompt covers less of max_tokens than this
    admitFraction: num(c.admitFraction, 0.5, 0, 1),
    // a job that hits the time limit commits its partial text only when it produced at least this share of max_tokens
    // (the dispute verifier needs the length ratio >= 0.25, and no honest answer is longer than max_tokens)
    minPartialFraction: num(c.minPartialFraction, 0.25, 0.25, 1),
    stream: c.stream !== false,
    // reasoning control: "off" = suppress reasoning for every llm_chat on this front unless the buyer asks thinking:true; "auto" = the model decides
    thinking: c.thinking === "off" ? "off" : "auto",
    // reasoning tokens a thinking job is expected to burn before its answer, used by admission until one is measured (0 = unknown)
    thinkingReserveTokens: Math.round(num(c.thinkingReserveTokens, 0, 0, 4096)),
    failCacheMs: num(c.failCacheMs, 10000, 0, 120000),
  };
}

/**
 * A FROZEN shard (machine asleep, cable pulled, process stopped) does not crash the front: /health keeps answering 200
 * and the busy slot just stops producing tokens (measured: 32 s without a single token, then it carried on when the
 * shard came back). Returns how long (ms) a slot has been mid-decode without a new token, 0 when everything moves.
 * Prompt processing (n_decoded still 0) is not judged here: a CPU shard can legitimately take minutes for a long prompt.
 */
function stalledMs(base, slots, now = Date.now()) {
  let m = PROG.get(base);
  if (!m) PROG.set(base, (m = new Map()));
  let worst = 0;
  for (const s of Array.isArray(slots) ? slots : []) {
    const n = s && s.next_token && s.next_token[0] && s.next_token[0].n_decoded;
    if (!s || !s.is_processing || typeof n !== "number") { m.delete(s && s.id); continue; }
    const p = m.get(s.id);
    if (!p || n !== p.n) { m.set(s.id, { n, at: now }); continue; }
    if (n > 0) worst = Math.max(worst, now - p.at);
  }
  return worst;
}

async function timed(url, ms, init = {}) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
}

/** One health evaluation (cached cfg.cacheMs per front). { ok, reason?, nodes, workers, canaryAgeSec, busy } */
async function check({ base, headers = {}, cfg, model }) {
  const key = base;
  const st = REG.get(key) || {};
  const now = Date.now();
  // failures are cached longer than successes: a hung front must not cost every bid a 3 s (or 30 s canary) wait
  if (st.res && now - st.at < (st.res.ok ? cfg.cacheMs : Math.max(cfg.cacheMs, cfg.failCacheMs))) return st.res;
  const nodes = cfg.workers.length + 1;
  const done = (res, patch = {}) => {
    const full = { nodes, workers: cfg.workers.length, ...res };
    if (full.reason != null) full.reason = redactClusterDetail(full.reason);
    REG.set(key, { ...st, ...patch, at: Date.now(), res: full });
    return full;
  };
  try {
    const h = await timed(base + "/health", cfg.healthTimeoutMs, { headers });
    if (!h.ok) return done({ ok: false, reason: `front /health HTTP ${h.status}` }, { canaryOk: false });
  } catch (e) {
    const why = e && (e.name === "TimeoutError" || e.name === "AbortError") ? `front /health did not answer in ${cfg.healthTimeoutMs} ms (hung or crashed after a lost shard?)` : `front unreachable: ${e && e.message}`;
    return done({ ok: false, reason: why }, { canaryOk: false });
  }
  let busy = false;
  try {
    const r = await timed(base + "/slots", 2000, { headers });
    if (r.ok) {
      const s = await r.json();
      busy = Array.isArray(s) && s.length > 0 && s.every((x) => x && x.is_processing);
      const stall = stalledMs(base, s);
      if (stall >= cfg.stallSec * 1000) return done({ ok: false, reason: `decoding made no progress for ${Math.round(stall / 1000)} s (a shard is frozen or unreachable)` }, { canaryOk: false });
    }
  } catch {
    /* /slots disabled: always use the canary */
  }
  const age = st.canaryAt ? now - st.canaryAt : Infinity;
  if (st.canaryOk && (busy || age < cfg.canaryMaxAgeMs)) return done({ ok: true, busy, canaryAgeSec: Math.round(age / 1000) }, {});
  const t0 = Date.now();
  try {
    const r = await timed(base + "/v1/chat/completions", cfg.canaryTimeoutMs, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, temperature: 0, stream: false, cache_prompt: false }),
    });
    if (!r.ok) {
      const t = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      return done({ ok: false, reason: `canary HTTP ${r.status}${t ? ": " + t : ""}` }, { canaryOk: false, canaryAt: Date.now() });
    }
    await r.json();
    return done({ ok: true, busy, canaryMs: Date.now() - t0, canaryAgeSec: 0 }, { canaryOk: true, canaryAt: Date.now() });
  } catch (e) {
    const why = e && (e.name === "TimeoutError" || e.name === "AbortError") ? `canary did not finish in ${cfg.canaryTimeoutMs} ms (a shard is stalled or gone)` : `canary failed: ${e && e.message}`;
    return done({ ok: false, reason: why }, { canaryOk: false, canaryAt: Date.now() });
  }
}

/**
 * Watch the front while a job runs. After `watchFailures` consecutive failed /health polls calls onLost(reason) once
 * (the job is aborted and NOT committed: the escrow stays Funded and refunds after the deadline). Returns stop().
 */
function watch({ base, headers = {}, cfg, onLost, progress = null }) {
  let fails = 0, busy = false, lost = false, stopped = false;
  const tick = async () => {
    if (busy || lost || stopped) return;
    busy = true;
    try {
      const r = await timed(base + "/health", cfg.healthTimeoutMs, { headers });
      fails = r.ok ? 0 : fails + 1;
    } catch {
      fails += 1;
    }
    let stall = 0;
    if (!fails) {
      try {
        const r = await timed(base + "/slots", 2000, { headers });
        if (r.ok) stall = stalledMs(base, await r.json());
      } catch {
        /* /slots disabled (hardened front, --no-slots): the streamed-token clock below applies */
      }
      // the worker streams the job itself, so the time since the last token is known without /slots: a frozen shard keeps
      // /health at 200 but the stream goes silent (only judged once decoding has started: prompt processing can be slow)
      if (progress && progress.at) stall = Math.max(stall, Date.now() - progress.at);
    }
    busy = false;
    if (!stopped && !lost && stall >= cfg.stallSec * 1000) {
      lost = true;
      REG.delete(base);
      onLost(`cluster stalled during the job: no token for ${Math.round(stall / 1000)} s (a shard is frozen or unreachable)`);
    } else if (!stopped && !lost && fails >= cfg.watchFailures) {
      lost = true;
      REG.delete(base);
      onLost(`cluster front stopped answering during the job (${fails} failed health checks): a shard was probably lost`);
    }
  };
  const t = setInterval(tick, cfg.watchEveryMs);
  t.unref?.();
  return () => {
    stopped = true;
    clearInterval(t);
  };
}

// ---------------------------------------------------------------- speed (measured per front) + time-based admission
const SPEED = new Map(); // front base url -> { pp, tg } tokens/s (EWMA of finished jobs)
/** Remember what a finished (or time-limited) job showed: prompt tokens/s and decode tokens/s. */
function recordSpeed(base, { pp, tg, think } = {}) {
  const s = SPEED.get(base) || {};
  const mix = (old, v) => (Number(v) > 0 ? (old ? 0.6 * old + 0.4 * Number(v) : Number(v)) : old);
  // think = reasoning tokens a job with thinking ON spent before its answer (0 is a real observation: a non-thinking model)
  const mixT = (old, v) => (v == null || !Number.isFinite(Number(v)) ? old : old == null ? Number(v) : 0.6 * old + 0.4 * Number(v));
  SPEED.set(base, { pp: mix(s.pp, pp), tg: mix(s.tg, tg), think: mixT(s.think, think) });
}
function speedOf(base) {
  return SPEED.get(base) || {};
}
/**
 * Can this cluster do the job inside the time limit? Uses measured speed when it has one, else the configured
 * expectedTokensPerSec; with no speed at all there is nothing to judge (returns null = admit).
 * { ok, capacity (tokens it can generate after reading the prompt), prefillSec, tg, pp, message? }
 */
function estimate({ base, cfg, promptTokens, maxTokens, limitSec, thinking = "auto" }) {
  const m = speedOf(base);
  const tg = m.tg || cfg.expectedTokensPerSec;
  if (!tg) return null;
  const pp = m.pp || cfg.expectedPromptTokensPerSec || tg * 6; // unknown reading speed: assume a conservative 6x decode
  const limit = limitSec || cfg.jobTimeLimitSec;
  const prefillSec = Math.max(0, promptTokens) / pp;
  const capacity = Math.max(0, Math.floor((limit * 0.9 - prefillSec) * tg));
  const need = Math.ceil(maxTokens * cfg.admitFraction);
  // a thinking model burns tokens on reasoning before the answer; with reasoning suppressed none are reserved
  const reserve = thinking === "off" ? 0 : Math.round(Number.isFinite(m.think) ? m.think : cfg.thinkingReserveTokens || 0);
  const thinkBlocked = reserve > 0 && capacity < maxTokens && capacity - reserve < Math.ceil(maxTokens * cfg.minPartialFraction);
  const ok = capacity >= need && capacity > 0 && !thinkBlocked;
  const res = { ok, capacity, reserve, prefillSec: Math.round(prefillSec * 10) / 10, tg: Math.round(tg * 10) / 10, pp: Math.round(pp), limitSec: limit };
  if (!ok && thinkBlocked && capacity >= need) {
    res.message = `thinking would use ~${reserve} of the ~${capacity} tokens this cluster can do in ${limit} s. Resend with thinking:false, or max_tokens <= ${Math.max(1, capacity - reserve)}`;
  } else if (!ok) {
    res.message = `cluster too slow: ~${res.tg} tok/s (prompt ~${res.pp}), room for ~${capacity} of ${maxTokens} tokens in ${limit} s. Send max_tokens <= ${Math.max(1, capacity)} or a shorter prompt`; // kept short: buyers show only the first ~160 chars
  }
  return res;
}

// ---------------------------------------------------------------- RPC worker liveness (protocol hello)
// llama.cpp rpc-server (protocol 11.x): request = cmd 14 (1 byte) | size u64 LE | 24 zero capability bytes;
// response = size u64 LE | major minor patch flags | 24 capability bytes. A FROZEN worker still accepts the TCP
// connection (kernel backlog) but never answers, so a plain connect says nothing; the hello does.
// rpc-server serves ONE client at a time: only probe a worker while no front is attached to it.
const net = require("node:net");
// IMPORTANT (measured on b13004, Linux): an rpc-server that is frozen and later resumes DIES (SIGPIPE) when it answers a
// client that already hung up. So a probe must never give up by closing the socket while the worker may still answer:
// a timed-out hello stays pending (one connection per worker, reused by the next probe) and is closed politely only
// after the answer arrives. A permanently frozen worker costs one idle socket, not a dead worker after it thaws.
const PENDING = new Map(); // "host:port" -> { sock, settled: Promise<result>, startedAt }
const PENDING_MAX_MS = 30 * 60 * 1000;
function startHello(hostport, m) {
  const t0 = Date.now();
  const s = net.connect({ host: m[1], port: Number(m[2]) });
  let buf = Buffer.alloc(0), done = false, resolveFn;
  const settled = new Promise((r) => (resolveFn = r));
  const fin = (r) => {
    if (done) return;
    done = true;
    clearTimeout(maxTimer);
    resolveFn({ worker: hostport, ms: Date.now() - t0, ...r });
    if (r.ok) s.end(); // the answer is in: closing now cannot make the worker write to a dead socket
    else s.destroy();
  };
  const maxTimer = setTimeout(() => fin({ ok: false, reason: "no hello answer after 30 min, probe dropped" }), PENDING_MAX_MS);
  maxTimer.unref?.();
  s.unref?.();
  s.once("error", (e) => fin({ ok: false, reason: `connect failed: ${e.code || e.message}` }));
  s.once("close", () => fin({ ok: false, reason: "connection closed without a hello answer (protocol mismatch?)" }));
  s.once("connect", () => {
    const req = Buffer.alloc(1 + 8 + 24);
    req[0] = 14; // RPC_CMD_HELLO, fixed by the protocol
    req.writeBigUInt64LE(24n, 1);
    s.write(req);
  });
  s.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length < 8) return;
    const size = Number(buf.readBigUInt64LE(0));
    if (size < 4 || size > 4096) return fin({ ok: false, reason: `unexpected hello size ${size}` });
    if (buf.length < 8 + 4) return;
    fin({ ok: true, version: `${buf[8]}.${buf[9]}.${buf[10]}`, major: buf[8] });
  });
  return { sock: s, settled, startedAt: t0 };
}
function rpcHello(hostport, timeoutMs = 2500) {
  const m = /^(.+):(\d+)$/.exec(String(hostport));
  if (!m) return Promise.resolve({ ok: false, worker: hostport, reason: "bad host:port" });
  let p = PENDING.get(hostport);
  const reused = !!p;
  if (!p) {
    p = startHello(hostport, m);
    PENDING.set(hostport, p);
    p.settled.then(() => { if (PENDING.get(hostport) === p) PENDING.delete(hostport); });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const waited = Math.round((Date.now() - p.startedAt) / 1000);
      resolve({ ok: false, worker: hostport, ms: timeoutMs, reason: `no hello answer ${reused ? `after ${waited} s (the earlier probe connection is still waiting)` : `in ${timeoutMs} ms`}: worker frozen, busy with another front, or not an rpc-server` });
    }, timeoutMs);
    p.settled.then((r) => { clearTimeout(timer); resolve(r); });
  });
}
/** Drop pending probe sockets (tests / shutdown). Only do this when the workers are known to be alive or gone. */
function closeProbes() {
  for (const p of PENDING.values()) p.sock.destroy();
  PENDING.clear();
}
/** Hello every worker (in parallel). Returns { ok, down: [{worker, reason}], workers: [...] }. */
async function probeWorkers(workers, timeoutMs) {
  const r = await Promise.all(workers.map((w) => rpcHello(w, timeoutMs)));
  const down = r.filter((x) => !x.ok).map((x) => ({ worker: x.worker, reason: x.reason }));
  return { ok: down.length === 0, down, workers: r };
}

function reset() {
  REG.clear();
  PROG.clear();
  SPEED.clear();
}

/** Reasoning mode of one llm_chat: the buyer's args.thinking wins; else the provider's setting. -> "off" | "on" | "auto" */
function thinkingMode(args, lm) {
  const t = args && args.thinking;
  if (t === false || (typeof t === "string" && /^(off|false|no|none|0)$/i.test(t.trim()))) return "off";
  if (t === true || (typeof t === "string" && /^(on|true|yes|1)$/i.test(t.trim()))) return "on";
  const c = lm && lm.cluster;
  return (lm && lm.thinking === "off") || (c && c.thinking === "off") ? "off" : "auto";
}


// ---------------------------------------------------------------- worker address validation (LAN + Tailscale CGNAT)
/**
 * Allowed rpc-server worker hosts: private RFC1918 LAN IPs (10/8, 172.16/12, 192.168/16), loopback (127/8, ::1),
 * and Tailscale CGNAT IPs (100.64.0.0/10, i.e. 100.64.x.x - 100.127.x.x).
 * Refuses 0.0.0.0, ::, all public internet IPs, and all hostnames (rpc-server is unauthenticated).
 */
function isAllowedWorkerHost(host) {
  const h = String(host || "").trim();
  if (!h) return false;
  if (h === "::1" || h === "[::1]") return true;
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  return false;
}

/** Validate and normalise a worker entry ("host:port" or "host" -> "host:defaultPort"). Throws on unsafe/bad input. */
function parseWorkerAddress(entry, defaultPort = 50052) {
  const raw = String(entry || "").trim();
  if (!raw) throw new Error("empty rpc worker address");
  let host, portStr;
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracket) {
    host = bracket[1];
    portStr = bracket[2] || String(defaultPort);
  } else {
    const idx = raw.lastIndexOf(":");
    if (idx > -1 && raw.indexOf(":") === idx) {
      host = raw.slice(0, idx);
      portStr = raw.slice(idx + 1);
    } else {
      host = raw;
      portStr = String(defaultPort);
    }
  }
  if (!isAllowedWorkerHost(host)) {
    throw new Error(`rpc worker host "${host}" must be a private LAN IP (10.x, 172.16-31.x, 192.168.x) or Tailscale IP (100.64.x-100.127.x); public IPs and hostnames are refused`);
  }
  if (!/^\d+$/.test(portStr)) throw new Error(`bad rpc worker port in "${raw}"`);
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`bad rpc worker port ${port} in "${raw}" (must be 1024-65535)`);
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * Suggest a safe llama.cpp tensor split ({ rpc, gpus }) where RPC weights come FIRST and stay small so the local
 * GPUs carry the bulk of the model (network shards only take the overflow that does not fit in local VRAM).
 */
function suggestTensorSplit({ localGpusGb = [], workerCount = 1, workerGpusGb = [] } = {}) {
  const gpus = (Array.isArray(localGpusGb) ? localGpusGb : [])
    .map((v) => Math.round(Number(v)))
    .filter((v) => Number.isFinite(v) && v > 0);
  const localWeights = gpus.length ? gpus : [16];
  const nWorkers = Math.max(1, Number(workerCount) || 1);
  const rpcWeights = [];
  for (let i = 0; i < nWorkers; i++) {
    const wg = Number(Array.isArray(workerGpusGb) ? workerGpusGb[i] : 0);
    // Keep network shard weight small: 1 for CPU/unknown workers, or ~1/4 of worker VRAM (capped at 4) so local GPUs dominate
    rpcWeights.push(Number.isFinite(wg) && wg >= 8 ? Math.min(4, Math.max(1, Math.round(wg / 4))) : 1);
  }
  return {
    rpc: rpcWeights,
    gpus: localWeights,
    note: `llama.cpp lists RPC workers first (-ts ${[...rpcWeights, ...localWeights].join(",")}). Keep worker weights small so local GPUs hold as much of the model as fits.`,
  };
}

/** Build validated supervisor cluster.json + provider backends.lmstudio patch from plain inputs. */
function buildClusterFiles({
  workers = [],
  llamaServer = "",
  model = "",
  alias = "cluster-model",
  port = 8082,
  ctx = 8192,
  parallel = 1,
  localGpusGb = [],
  workerGpusGb = [],
  tensorSplit = null,
  label = "LAN / Tailscale cluster",
  expectedTokensPerSec = 7,
  expectedPromptTokensPerSec = 40,
  jobTimeLimitSec = 120,
  thinking = "auto",
  apiKey = "",
  statusFile = "",
} = {}) {
  const list = (Array.isArray(workers) ? workers : String(workers || "").split(/[\s,;]+/))
    .map((w) => String(w || "").trim())
    .filter(Boolean);
  if (!list.length) throw new Error("at least one worker IP (LAN or Tailscale 100.64.x-100.127.x) is required");
  const normalized = [...new Set(list.map((w) => parseWorkerAddress(w)))];
  const p = Number(port) || 8082;
  if (!Number.isInteger(p) || p <= 1023 || p >= 65536) throw new Error("bad front port (must be 1024-65535)");
  const suggested = suggestTensorSplit({ localGpusGb, workerCount: normalized.length, workerGpusGb });
  const split = tensorSplit && Array.isArray(tensorSplit.rpc) && Array.isArray(tensorSplit.gpus)
    ? { rpc: tensorSplit.rpc.map(Number), gpus: tensorSplit.gpus.map(Number) }
    : { rpc: suggested.rpc, gpus: suggested.gpus };
  const cleanAlias = String(alias || "cluster-model").trim().slice(0, 80) || "cluster-model";
  const clusterJson = {
    llamaServer: String(llamaServer || "llama-server").trim(),
    model: String(model || "").trim(),
    alias: cleanAlias,
    host: "127.0.0.1",
    port: p,
    ctx: Math.max(512, Math.round(Number(ctx) || 8192)),
    parallel: Math.max(1, Math.min(8, Math.round(Number(parallel) || 1))),
    rpc: normalized,
    tensorSplit: split,
    ...(statusFile ? { statusFile: String(statusFile) } : {}),
    ...(apiKey ? { apiKey: String(apiKey) } : {}),
    quiet: true,
    helloTimeoutMs: 2500,
    loadStallSec: 120,
    startTimeoutSec: 900,
  };
  const lmstudioPatch = {
    enabled: true,
    url: `http://127.0.0.1:${p}`,
    defaultModel: cleanAlias,
    ...(apiKey ? { apiKey: String(apiKey) } : {}),
    cluster: {
      enabled: true,
      workers: normalized,
      label: publicClusterLabel(label || "LAN / Tailscale cluster"),
      expectedTokensPerSec: Math.max(1, Number(expectedTokensPerSec) || 7),
      expectedPromptTokensPerSec: Math.max(1, Number(expectedPromptTokensPerSec) || 40),
      jobTimeLimitSec: Math.round(num(jobTimeLimitSec, 120, 20, 420)),
      thinking: thinking === "off" ? "off" : "auto",
    },
  };
  return { clusterJson, lmstudioPatch, tensorSplit: split, splitNote: suggested.note, workers: normalized };
}

module.exports = {
  thinkingMode, clusterConfig, check, watch, reset, recordSpeed, speedOf, estimate,
  rpcHello, probeWorkers, closeProbes, redactClusterDetail, publicClusterLabel,
  isAllowedWorkerHost, parseWorkerAddress, suggestTensorSplit, buildClusterFiles,
};
