"use strict";
// Local backends the worker can drive. Only loopback URLs are allowed unless the
// owner sets allowRemoteBackends in config.json.
const fs = require("node:fs");
const path = require("node:path");
const CL = require("./cluster.cjs");

const REMBG_CLASSES = ["Image Rembg (Remove Background)", "RMBG", "BRIA_RMBG_Zho", "easy imageRemBg"];

function checkUrl(u, config) {
  const url = new URL(u);
  const loop = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
  if (!loop && !config.allowRemoteBackends) throw Error(`Backend ${u} is not on this PC (loopback only unless allowRemoteBackends=true)`);
  return url.origin;
}
// LM Studio (and other OpenAI-compatible servers) can require an API key: config backends.lmstudio.apiKey or COD_LMSTUDIO_API_KEY.
function authHeaders(cfg) {
  const key = (cfg && cfg.apiKey) || process.env.COD_LMSTUDIO_API_KEY;
  return key ? { authorization: "Bearer " + key } : {};
}
async function getJson(url, ms = 5000, headers = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers });
  if (!r.ok) throw Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

async function probeComfy(cfg, config) {
  if (!cfg.enabled) return { ok: false, reason: "disabled" };
  try {
    const base = checkUrl(cfg.url, config);
    await getJson(base + "/system_stats");
    const info = await getJson(base + "/object_info", 20000);
    const list = (cls, field) => (((info[cls] || {}).input || {}).required || {})[field]?.[0] || [];
    const checkpoints = list("CheckpointLoaderSimple", "ckpt_name");
    const upscalers = list("UpscaleModelLoader", "model_name");
    const loras = list("LoraLoader", "lora_name");
    const features = [];
    if (checkpoints.length) features.push("txt2img");
    if (upscalers.length) features.push("upscale");
    const rembgNode = cfg.rembgNode && info[cfg.rembgNode] ? cfg.rembgNode : REMBG_CLASSES.find((c) => info[c]);
    if (rembgNode) features.push("rembg");
    return { ok: checkpoints.length > 0 || upscalers.length > 0 || !!rembgNode, models: checkpoints, loras, upscaleModels: upscalers, features, rembgNode: rembgNode || null };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
/** An absolute filesystem path used as a model id (POSIX, Windows drive or UNC). "publisher/model" ids are not paths. */
const isPathId = (id) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(String(id));
/** The advertised (public) id for a configured or requested model id: a backend path id maps to its alias. */
function publicModelId(lms, id) {
  if (id == null || !lms || !lms.aliases) return id;
  if (lms.aliases[id]) return id;
  for (const [pub, real] of Object.entries(lms.aliases)) if (real === id) return pub;
  return id;
}
/** The id to send to the backend for an advertised model id. */
const backendModelId = (lms, id) => (lms && lms.aliases && lms.aliases[id]) || id;

const toolProbeCache = new Map(); // base + "|" + model -> { at, supportsTools }
const TOOL_PROBE_TTL_MS = 10 * 60_000;
/** Lightweight 1-token tool-support probe for OpenAI-compatible backends (cached). Returns true, false, or null on inconclusive error. */
async function probeToolSupport(base, backendModel, hdr = {}, { ttlMs = TOOL_PROBE_TTL_MS } = {}) {
  const key = base + "|" + backendModel;
  const hit = toolProbeCache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.supportsTools;
  try {
    const r = await fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", ...hdr },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        model: backendModel,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        temperature: 0,
        stream: false,
        tools: [{ type: "function", function: { name: "ping", description: "ping", parameters: { type: "object", properties: {} } } }],
        tool_choice: "none",
      }),
    });
    let supportsTools = null;
    if (r.ok) supportsTools = true;
    else if (r.status === 400 || r.status === 422) {
      const txt = await r.text().catch(() => "");
      if (/does not support tools|tool[s ]*(?:not|un)supported|tools?.*not.*support|invalid.*tools/i.test(txt)) supportsTools = false;
    }
    if (supportsTools !== null) toolProbeCache.set(key, { at: Date.now(), supportsTools });
    return supportsTools;
  } catch {
    return null;
  }
}

async function probeLmStudio(cfg, config) {
  if (!cfg.enabled) return { ok: false, reason: "disabled" };
  try {
    const base = checkUrl(cfg.url, config);
    const hdr = authHeaders(cfg);
    const j = await getJson(base + "/v1/models", 5000, hdr).catch((e) => {
      throw Error(/HTTP 401|HTTP 403/.test(e.message) ? `LM Studio at ${base} requires an API key (HTTP ${e.message.match(/HTTP (\d{3})/)[1]}): set backends.lmstudio.apiKey in config.json or COD_LMSTUDIO_API_KEY` : e.message);
    });
    // A genuine OpenAI/Ollama-compatible catalog is a 2xx JSON object with a data array. HTML, unrelated JSON,
    // and HTTP errors must not look like an empty model list (that used to preselect Sell on first-run setup).
    if (!j || typeof j !== "object" || !Array.isArray(j.data)) throw Error(`${base}/v1/models did not return an OpenAI-compatible model list`);
    // LR-1: llama-server (and some other servers) name a model by its file path ("/home/<user>/models/x.gguf",
    // "G:\\models\\x.gguf"). Offers and DHT keys must not carry the OS user name or disk layout, so a path id is
    // advertised by its file name and mapped back (aliases) when the backend is called.
    const aliases = {};
    const rawIds = j.data.map((m) => m && m.id).filter((id) => typeof id === "string" && id);
    const embedBase = (id) => /embed/i.test(String(id).split(/[\\/]/).pop() || "");
    const literals = new Set(rawIds.filter((id) => !isPathId(id)));
    const models = rawIds.filter((id) => !embedBase(id)).map((id) => {
      if (!isPathId(id)) return id;
      let pub = id.split(/[\\/]/).pop() || "model";
      // A literal id such as chat.gguf keeps that name; a path alias must not steal it.
      if (literals.has(pub) || (aliases[pub] && aliases[pub] !== id)) {
        const stem = pub;
        for (let i = 2; literals.has(pub) || (aliases[pub] && aliases[pub] !== id); i++) pub = stem + "~" + i;
      }
      aliases[pub] = id;
      return pub;
    });
    const realToPub = Object.fromEntries(Object.entries(aliases).map(([k, v]) => [v, k]));
    // What is really behind the port (error messages must name it: llama-server is not LM Studio).
    const owner = String(((j.data || [])[0] || {}).owned_by || "").toLowerCase();
    let server = cfg.label || process.env.COD_LMS_LABEL || (/llama/.test(owner) ? "llama.cpp" : /vllm/.test(owner) ? "vLLM" : /ollama/.test(owner) ? "Ollama" : null);
    // LM Studio's REST API (/api/v0/models) adds quantization, context length and architecture.
    const details = {};
    // Phase2 L-24: with JIT model loading on (LM Studio's default), /v1/models lists every DOWNLOADED model, loaded or not, and
    // a chat request for an unloaded one makes LM Studio load it: any buyer could pick a 27B model the owner never offered and
    // fill the owner's VRAM (and evict what the owner's own apps use). Only models whose /api/v0 state is "loaded" are offered
    // and runnable, unless the owner opts in with backends.lmstudio.allowJitLoad = true (or COD_LMS_ALLOW_JIT=1).
    const notLoaded = new Set();
    try {
      const v0 = await getJson(base + "/api/v0/models", 3000, hdr);
      for (const m of v0.data || []) {
        if (!m || !m.id) continue;
        details[realToPub[m.id] || m.id] = { quant: m.quantization || null, contextLength: Number(m.max_context_length) || null, loadedContext: Number(m.loaded_context_length) || null, arch: m.arch || null, publisher: m.publisher || null };
        if (typeof m.state === "string" && m.state !== "loaded") notLoaded.add(realToPub[m.id] || m.id);
      }
      server = server || "LM Studio";
    } catch {
      // older LM Studio / other OpenAI-compatible servers: ids only
    }
    const allowJit = cfg.allowJitLoad === true || process.env.COD_LMS_ALLOW_JIT === "1";
    // BUG-008: Ollama's native /api/tags reports details.parameter_size ("0.5B", "1.7B"). Use it when present; the
    // model id parser (models.js paramsB) remains the fallback for every other server.
    if (/ollama/i.test(server || "") || models.some((id) => /:[\w.-]+$/.test(id) && !/[\\/]/.test(id))) {
      try {
        const tags = await getJson(base + "/api/tags", 3000, hdr);
        for (const m of (tags && tags.models) || []) {
          const id = m && (m.name || m.model);
          if (!id) continue;
          const ps = m && m.details && m.details.parameter_size;
          const quant = m && m.details && m.details.quantization_level;
          const key = realToPub[id] || id;
          details[key] = { ...(details[key] || {}), ...(typeof ps === "string" ? { parameterSize: ps } : {}), quant: (details[key] && details[key].quant) || quant || null };
        }
        if (Object.values(details).some((d) => d.parameterSize || d.quant)) server = server || "Ollama";
      } catch {
        // not Ollama, or /api/tags unavailable: fall back to the id
      }
    }
    // BUG-016: Ollama lists every downloaded model on /v1/models. Loaded models are on /api/ps.
    if (/ollama/i.test(server || "") || models.some((id) => /:[\w.-]+$/.test(id) && !/[\\/]/.test(id))) {
      try {
        const ps = await getJson(base + "/api/ps", 3000, hdr);
        const loaded = new Set(((ps && ps.models) || []).map((m) => m && (m.name || m.model)).filter(Boolean));
        for (const id of models) {
          const real = (aliases && aliases[id]) || id;
          if (!loaded.has(id) && !loaded.has(real)) notLoaded.add(id);
        }
      } catch {
        // /api/ps unavailable: keep the LM Studio loaded-only set
      }
    }
    if (!allowJit && notLoaded.size) {
      const kept = models.filter((id) => !notLoaded.has(id));
      models.length = 0;
      models.push(...kept);
    }
    let loadedContext = null; // llama.cpp: n_ctx of one slot (prompt + completion must fit)
    let slots = null; // llama.cpp: parallel decoding slots (total_slots), the backend's real parallelism
    // Always read /props: total_slots (parallel slots) is only reported there, even when LM Studio already gave loaded_context_length.
    {
      try {
        const props = await getJson(base + "/props", 2000, hdr);
        const n = Number(props && props.default_generation_settings && props.default_generation_settings.n_ctx);
        if (n > 0) { loadedContext = n; server = server || "llama.cpp"; }
        const ts = Number(props && props.total_slots);
        if (ts > 0) slots = ts;
        // llama-server serves one GGUF under an alias: the basename tells the real size / quantisation (cluster fronts use an alias; never full path)
        const file = props && typeof props.model_path === "string" ? path.basename(props.model_path.replace(/\\/g, "/")) : "";
        if (file && models.length === 1) details[models[0]] = { ...(details[models[0]] || {}), file: file.slice(0, 120) };
      } catch {
        // not llama-server
      }
    }
    const aliasField = Object.keys(aliases).length ? { aliases } : {};
    const unloadedHint = /ollama/i.test(server || "")
      ? `no chat model loaded (${notLoaded.size} downloaded but not loaded; keep a model loaded with keep_alive, or set backends.lmstudio.allowJitLoad to let buyers load them)`
      : `no chat model loaded (${notLoaded.size} downloaded but not loaded; load one in LM Studio, or set backends.lmstudio.allowJitLoad to let buyers load them)`;
    // Cluster front (llama-server --rpc ...): the offer is only as good as every shard being alive.
    const cl = CL.clusterConfig(cfg);
    if (cl && models.length) {
      const pubModel = cfg.defaultModel && models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
      const h = await CL.check({ base, headers: hdr, cfg: cl, model: backendModelId(aliasField, pubModel) });
      const cluster = { label: cl.label, nodes: h.nodes, workers: h.workers, expectedTokensPerSec: cl.expectedTokensPerSec, healthy: h.ok, canaryAgeSec: h.canaryAgeSec };
      if (!h.ok) return { ok: false, compatible: true, models: [], details, ...aliasField, server: server || "llama.cpp", loadedContext, slots, cluster, reason: "cluster unhealthy: " + h.reason };
      return { ok: true, compatible: true, models, details, ...aliasField, server: server || "llama.cpp", loadedContext, slots, cluster };
    }
    // Apply owner tool-support overrides and optional lightweight tool probe for loaded models.
    const toolMap = cfg && cfg.toolModels && typeof cfg.toolModels === "object" ? cfg.toolModels : null;
    for (const id of models) {
      details[id] = details[id] || {};
      if (toolMap && typeof toolMap[id] === "boolean") details[id].supportsTools = toolMap[id];
      else if (typeof cfg.supportsTools === "boolean") details[id].supportsTools = cfg.supportsTools;
      else if (cfg.probeTools === true && !notLoaded.has(id)) {
        const real = (aliases && aliases[id]) || id;
        const probed = await probeToolSupport(base, real, hdr);
        if (typeof probed === "boolean") details[id].supportsTools = probed;
      }
    }
    return { ok: models.length > 0, compatible: true, models, details, ...aliasField, server: server || "LLM server", loadedContext, slots, reason: models.length ? undefined : notLoaded.size && !allowJit ? unloadedHint : "no chat model loaded" };
  } catch (e) {
    // a cluster front that hangs after a lost shard shows up here first (the /v1/models call times out): say so
    return { ok: false, compatible: false, reason: CL.clusterConfig(cfg) ? "cluster unhealthy: front did not answer (" + CL.redactClusterDetail(e && e.message) + ")" : e.message };
  }
}
/** Cached cluster health of this worker's LLM front (null when it is not a cluster front). Cheap enough for every bid. */
async function clusterHealth(config) {
  const cfg = config && config.backends && config.backends.lmstudio;
  const cl = CL.clusterConfig(cfg);
  if (!cl || !cfg.enabled) return null;
  try {
    const base = checkUrl(cfg.url, config);
    return await CL.check({ base, headers: authHeaders(cfg), cfg: cl, model: cfg.defaultModel || undefined });
  } catch (e) {
    return { ok: false, reason: CL.redactClusterDetail(e && e.message), nodes: cl.workers.length + 1, workers: cl.workers.length };
  }
}
/** Job time limit for a cluster front (undefined = not a cluster: the worker default applies). roomSec = time to the escrow deadline. */
function clusterJobLimitSec(config, roomSec) {
  const cl = CL.clusterConfig(config && config.backends && config.backends.lmstudio);
  if (!cl) return undefined;
  const room = Number.isFinite(Number(roomSec)) ? Number(roomSec) : Infinity;
  return Math.max(20, Math.min(cl.jobTimeLimitSec, Math.floor(room)));
}
/**
 * Job execution time limit tied to the escrow deadline (roomSec = seconds remaining until on-chain deadline).
 * Leaves a safety margin of max(30 s, 10%) for delivery + settlement, with a configurable hard cap
 * (config.jobTimeLimitSec, config.backends.lmstudio.jobTimeLimitSec, or COD_JOB_TIME_LIMIT_SEC; default 1800 s).
 * When roomSec is omitted, falls back to the legacy 120 s limit (or override if lower).
 */
function jobTimeLimitSec(config, roomSec, { tool } = {}) {
  const lm = config && config.backends && config.backends.lmstudio;
  const rawOverride = config && config.jobTimeLimitSec != null ? config.jobTimeLimitSec
    : lm && lm.jobTimeLimitSec != null ? lm.jobTimeLimitSec
    : process.env.COD_JOB_TIME_LIMIT_SEC;
  const ov = Number(rawOverride);
  const hardCap = Number.isFinite(ov) && ov > 0 ? Math.min(3600, Math.floor(ov)) : 1800;
  const cl = tool === "llm_chat" ? CL.clusterConfig(lm) : null;
  const cap = cl ? Math.min(cl.jobTimeLimitSec, hardCap) : hardCap;
  if (roomSec == null || !Number.isFinite(Number(roomSec))) return Math.max(20, Math.min(cap, 120));
  const room = Number(roomSec);
  const margin = Math.max(30, Math.round(room * 0.10));
  const usable = Math.floor(room - margin);
  return Math.max(20, Math.min(cap, usable));
}
async function probeWhisper(cfg, config) {
  if (!cfg.enabled) return { ok: false, reason: "disabled" };
  try {
    const base = checkUrl(cfg.url, config);
    const r = await fetch(base + "/v1/models", { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw Error("HTTP " + r.status);
    let j;
    try { j = await r.json(); } catch { throw Error("Whisper /v1/models did not return JSON"); }
    if (!j || typeof j !== "object") throw Error("Whisper /v1/models did not return JSON");
    const listed = (j.data || []).map((m) => m && m.id).filter((id) => typeof id === "string" && id);
    const models = listed.length ? listed : [cfg.model || "whisper-1"];
    return { ok: true, models };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function probeAll(config) {
  const b = config.backends;
  const [comfyui, lmstudio, whisper] = await Promise.all([probeComfy(b.comfyui, config), probeLmStudio(b.lmstudio, config), probeWhisper(b.whisper, config)]);
  return { comfyui, lmstudio, whisper, cpu: { ok: true } };
}

// Which job types this PC can actually run (before owner limits).
function runnableTypes(backends) {
  const out = ["run_cpu_task"];
  const c = backends.comfyui || {};
  if (c.ok && (c.features || []).includes("txt2img")) out.push("generate_image");
  if (c.ok && (c.features || []).includes("upscale")) out.push("upscale_image");
  if (c.ok && (c.features || []).includes("rembg")) out.push("remove_background");
  if ((backends.lmstudio || {}).ok) out.push("llm_chat");
  if ((backends.whisper || {}).ok) out.push("transcribe_audio");
  return out;
}

// SWEEP-J2: market jobs (every runJob call unless the caller passes market: false) always use the built-in workflow; a
// workflowsDir override (steps, sampler, resolution chosen by the provider, outside the job spec) applies to local use only.
// workflowHash() names the workflow in image results so a verifier can tell a different one apart.
function loadWorkflow(name, config, { market = true } = {}) {
  const custom = !market && config.workflowsDir && path.join(config.workflowsDir, name + ".json");
  const p = custom && fs.existsSync(custom) ? custom : path.join(__dirname, "..", "workflows", name + ".json");
  const wf = JSON.parse(fs.readFileSync(p, "utf8"));
  delete wf._comment;
  return wf;
}
function workflowHash(name, config, opts) {
  return "sha256:" + require("node:crypto").createHash("sha256").update(JSON.stringify(loadWorkflow(name, config, opts))).digest("hex").slice(0, 16);
}
// Replace values that are exactly "{{key}}". No string interpolation, so prompt text
// can never change the workflow's structure.
function fill(node, vars) {
  if (Array.isArray(node)) return node.map((n) => fill(n, vars));
  if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fill(v, vars)]));
  if (typeof node === "string") {
    const m = node.match(/^\{\{(\w+)\}\}$/);
    if (m) {
      if (!(m[1] in vars)) throw Error("workflow placeholder without a value: " + m[1]);
      return vars[m[1]];
    }
  }
  return node;
}

class Comfy {
  async interruptIfRunning(id) {
    const q = await getJson(`${this.base}/queue`);
    const running = (q && q.queue_running) || [];
    if (!running.some((e) => Array.isArray(e) && e[1] === id)) return false;
    await fetch(this.base + "/interrupt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt_id: id }) });
    return true;
  }
  constructor(cfg, config) {
    this.base = checkUrl(cfg.url, config);
    this.clientId = "cod-worker";
  }
  async upload(buf, name, signal) {
    const fd = new FormData();
    fd.append("image", new Blob([buf]), name);
    fd.append("subfolder", "cod");
    fd.append("type", "input");
    fd.append("overwrite", "true");
    const r = await fetch(this.base + "/upload/image", { method: "POST", body: fd, signal });
    if (!r.ok) throw Error("ComfyUI upload failed: HTTP " + r.status);
    const j = await r.json();
    return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
  }
  async run(workflow, signal) {
    const r = await fetch(this.base + "/prompt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: workflow, client_id: this.clientId }), signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.prompt_id) throw Error("ComfyUI rejected the workflow: " + JSON.stringify(j.error || j.node_errors || r.status).slice(0, 300));
    const id = j.prompt_id;
    try {
      for (;;) {
        if (signal && signal.aborted) throw Error("time limit reached");
        let h, lastErr;
        for (let i = 0; i < 3; i++) {
          try { h = await getJson(`${this.base}/history/${id}`); lastErr = null; break; }
          catch (e) { lastErr = e; await new Promise((res) => setTimeout(res, 200)); }
        }
        if (lastErr) throw lastErr;
        const entry = h[id];
        if (entry) {
          if (entry.status && entry.status.status_str === "error") throw Error("ComfyUI execution error");
          for (const out of Object.values(entry.outputs || {})) {
            const img = (out.images || [])[0];
            if (img) {
              const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || "", type: img.type || "output" });
              const v = await fetch(`${this.base}/view?${q}`, { signal });
              if (!v.ok) throw Error("ComfyUI /view failed");
              return Buffer.from(await v.arrayBuffer());
            }
          }
          if (entry.status && entry.status.completed) throw Error("ComfyUI finished without an image");
        }
        await new Promise((res) => setTimeout(res, 300));
      }
    } catch (e) {
      // Best effort: drop it from the queue / interrupt so the GPU is released.
      fetch(this.base + "/queue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ delete: [id] }) }).catch(() => {});
      // R2-6: /interrupt stops whatever ComfyUI is executing - possibly the owner's own generation while ours was still
      // queued. Interrupt only when our prompt is the running one (prompt_id body: newer ComfyUI scopes it too).
      // Also run this after a terminal history-read failure so a running prompt is not left behind.
      this.interruptIfRunning(id).catch(() => {});
      throw e;
    }
  }
}

/**
 * Sensible default for the owner's maxConcurrentJobs on THIS machine (issue #23), from what the backends can really
 * run in parallel. The owner's consent limit stays the cap; this is only the value "auto" resolves to.
 *  - image / audio backends share one GPU with the LLM: 1
 *  - LLM only on llama.cpp: its decoding slots (/props total_slots), at most 4
 *  - LLM only on LM Studio / other servers: 1 (their parallelism is not reported); COD_LMS_PARALLEL=n overrides
 */
function suggestConcurrency(backends, env = process.env) {
  const runnable = runnableTypes(backends || {});
  const heavy = runnable.filter((t) => !["run_cpu_task", "llm_chat"].includes(t));
  if (heavy.length) return { value: 1, why: `${heavy.join(", ")} share the GPU with the chat model` };
  const l = (backends || {}).lmstudio || {};
  if (!l.ok) return { value: 1, why: "no LLM backend" };
  const forced = Math.round(Number(env.COD_LMS_PARALLEL));
  if (forced >= 1) return { value: Math.min(8, forced), why: "COD_LMS_PARALLEL" };
  if (l.slots >= 1) return { value: Math.min(4, l.slots), why: `${l.server || "llama.cpp"} reports ${l.slots} parallel slot${l.slots === 1 ? "" : "s"}` };
  return { value: 1, why: `${l.server || "LLM server"} does not report its parallelism (set COD_LMS_PARALLEL or --max-concurrent N)` };
}

module.exports = { clusterHealth, clusterJobLimitSec, jobTimeLimitSec, publicModelId, backendModelId, isPathId, suggestConcurrency, probeAll, probeComfy, probeLmStudio, probeToolSupport, probeWhisper, runnableTypes, loadWorkflow, workflowHash, fill, Comfy, checkUrl, REMBG_CLASSES };
