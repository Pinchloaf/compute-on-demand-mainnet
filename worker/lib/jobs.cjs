"use strict";
// The ONLY things a worker will ever run. The hub sends a job type and plain data
// arguments; each handler below validates them again and talks to a local backend.
// There is no path for the hub to send code, shell commands, workflow JSON or URLs.
const crypto = require("node:crypto");
const { loadWorkflow, workflowHash, fill, Comfy, checkUrl, publicModelId, backendModelId } = require("./backends.cjs");
const { estimateMessagesTokens, utf8Split } = require("./tokens.cjs");

const LIMITS = { maxPrompt: 2000, maxSide: 1536, maxSteps: 50, maxInputBytes: 8_000_000, maxTokens: 4096, maxText: 1_000_000 };

function need(cond, msg) {
  if (!cond) throw Object.assign(Error("rejected: " + msg), { rejected: true });
}
function b64buf(s, max) {
  need(typeof s === "string" && /^[A-Za-z0-9+/=]+$/.test(s), "input is not base64");
  const buf = Buffer.from(s, "base64");
  need(buf.length > 0 && buf.length <= max, "input too large");
  return buf;
}
function pngSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  return {};
}
function image(buf) {
  need(buf.readUInt32BE(0) === 0x89504e47, "backend did not return a PNG");
  return { type: "image", mime: "image/png", base64: buf.toString("base64"), ...pngSize(buf) };
}

function cpuTask(task, input) {
  if (task === "sha256") return { sha256: crypto.createHash("sha256").update(input, "utf8").digest("hex") };
  if (task === "text_stats") {
    const words = input.trim() ? input.trim().split(/\s+/).length : 0;
    return { chars: [...input].length, words, lines: input.split(/\r\n|\r|\n/).length };
  }
  if (task === "json_canonicalize") {
    try {
      return { json: canonicalizeJson(input) };
    } catch {
      return { error: "invalid JSON" };
    }
  }
  need(false, "unknown cpu task");
}
/** Parse JSON without rounding integers outside Number.MAX_SAFE_INTEGER, then emit sorted keys. */
function canonicalizeJson(input) {
  const markers = [];
  let rewritten = "", i = 0, str = false;
  const text = String(input);
  while (i < text.length) {
    const c = text[i];
    if (str) {
      rewritten += c;
      if (c === "\\") (rewritten += text[i + 1] ?? ""), (i += 2);
      else (str = c !== '"'), (i += 1);
      continue;
    }
    if (c === '"') (str = true), (rewritten += c), (i += 1);
    else if (c === "-" || (c >= "0" && c <= "9")) {
      const start = i;
      if (text[i] === "-") i++;
      while (i < text.length && text[i] >= "0" && text[i] <= "9") i++;
      if (text[i] === ".") { i++; while (i < text.length && text[i] >= "0" && text[i] <= "9") i++; }
      if (text[i] === "e" || text[i] === "E") { i++; if (text[i] === "+" || text[i] === "-") i++; while (i < text.length && text[i] >= "0" && text[i] <= "9") i++; }
      const tok = text.slice(start, i);
      if (/^-?\d+$/.test(tok)) {
        const bi = BigInt(tok);
        if (bi > BigInt(Number.MAX_SAFE_INTEGER) || bi < BigInt(Number.MIN_SAFE_INTEGER)) {
          rewritten += JSON.stringify("\u0000INT" + markers.length + "\u0000");
          markers.push(tok);
          continue;
        }
      }
      rewritten += tok;
    } else (rewritten += c), (i += 1);
  }
  const restore = (v) => {
    if (typeof v === "string" && /^\u0000INT\d+\u0000$/.test(v)) return { __rawInt: markers[Number(v.slice(4, -1))] };
    if (Array.isArray(v)) return v.map(restore);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).map((k) => [k, restore(v[k])]));
    return v;
  };
  const emit = (v) => {
    if (v && typeof v === "object" && v.__rawInt) return v.__rawInt;
    if (Array.isArray(v)) return "[" + v.map(emit).join(",") + "]";
    if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + emit(v[k])).join(",") + "}";
    return JSON.stringify(v);
  };
  return emit(restore(JSON.parse(rewritten)));
}

const handlers = {
  async generate_image(a, { config, caps, signal, market }) {
    need(typeof a.prompt === "string" && a.prompt.length > 0 && a.prompt.length <= LIMITS.maxPrompt, "prompt");
    const w = Number(a.width), h = Number(a.height), steps = Number(a.steps);
    need(Number.isInteger(w) && Number.isInteger(h) && w >= 256 && h >= 256 && w <= LIMITS.maxSide && h <= LIMITS.maxSide && w % 64 === 0 && h % 64 === 0, "size");
    need(Number.isInteger(steps) && steps >= 1 && steps <= LIMITS.maxSteps, "steps");
    const models = (caps.backends.comfyui || {}).models || [];
    const checkpoint = a.model || config.backends.comfyui.defaultCheckpoint || models[0];
    need(checkpoint && models.includes(checkpoint), "checkpoint not installed");
    const wopt = { market: market !== false };
    const wf = fill(loadWorkflow("generate_image", config, wopt), {
      prompt: a.prompt, negative_prompt: String(a.negative_prompt || ""), width: w, height: h, steps, seed: Number(a.seed) >>> 0, checkpoint,
    });
    return { ...image(await new Comfy(config.backends.comfyui, config).run(wf, signal)), model: checkpoint, workflow: workflowHash("generate_image", config, wopt) };
  },
  async upscale_image(a, { config, caps, signal }) {
    const buf = b64buf(a.image_base64, LIMITS.maxInputBytes);
    const scale = Number(a.scale) === 4 ? 4 : 2;
    const cfg = config.backends.comfyui;
    const ups = (caps.backends.comfyui || {}).upscaleModels || [];
    const model = ups.includes(cfg.upscaleModel) ? cfg.upscaleModel : ups[0];
    need(model, "no upscale model installed");
    const comfy = new Comfy(cfg, config);
    const name = await comfy.upload(buf, `cod_${crypto.randomBytes(6).toString("hex")}.png`, signal);
    const wf = fill(loadWorkflow("upscale_image", config), { input_image: name, upscale_model: model, scale_by: scale / (Number(cfg.upscaleModelScale) || 4) });
    return image(await comfy.run(wf, signal));
  },
  async remove_background(a, { config, caps, signal }) {
    const buf = b64buf(a.image_base64, LIMITS.maxInputBytes);
    const node = (caps.backends.comfyui || {}).rembgNode;
    need(node, "no background-removal node installed");
    const comfy = new Comfy(config.backends.comfyui, config);
    const name = await comfy.upload(buf, `cod_${crypto.randomBytes(6).toString("hex")}.png`, signal);
    const wf = fill(loadWorkflow("remove_background", config), { input_image: name, rembg_node: node });
    return image(await comfy.run(wf, signal));
  },
  async llm_chat(a, { config, caps, signal, perf, timeLimitSec }) {
    const emptyMsg = "llm_chat requires a non-empty messages array of {role, content}; refusing to call the LLM backend with empty messages";
    need(Array.isArray(a.messages) && a.messages.length > 0 && a.messages.length <= 100, emptyMsg);
    const messages = [];
    for (const m of a.messages) {
      need(m && ["system", "user", "assistant"].includes(m.role) && typeof m.content === "string", "message shape");
      if (m.content.length) messages.push({ role: m.role, content: m.content });
    }
    need(messages.length > 0, emptyMsg);
    const models = (caps.backends.lmstudio || {}).models || [];
    const model = publicModelId(caps.backends.lmstudio, a.model || config.backends.lmstudio.defaultModel || models[0]);
    const backendModel = backendModelId(caps.backends.lmstudio, model);
    need(model && models.includes(model), "model not loaded");
    const base = checkUrl(config.backends.lmstudio.url, config);
    const temperature = Number(a.temperature) || 0;
    const buyerSet = a.max_tokens != null && a.max_tokens !== "" && Number.isFinite(Number(a.max_tokens));
    const asked = Math.min(LIMITS.maxTokens, Math.max(1, Math.round(buyerSet ? Number(a.max_tokens) : defaultLlmMaxTokens(config))));
    // GPU-3: never ask the backend for more tokens than it can produce before the job's time limit. On a slow model
    // (12B on a GTX 1070: ~25 tok/s) max_tokens 4096 took ~160 s, past the 120 s limit: the job was aborted, refunded,
    // and the GPU time was lost, so any buyer could keep a provider's GPU busy for free. With a measured rate the cap
    // makes the job finish (finish_reason "length") and get paid instead.
    const budget = timeBudgetTokens(perf && perf[model], timeLimitSec);
    const maxTokens = budget ? Math.min(asked, budget) : asked;
    const lms = caps.backends.lmstudio || {};
    const label = lms.server || "LLM server";
    const ctx = contextWindow(lms, model);
    // Oversized prompt: fail loudly BEFORE any work so nothing is committed and the escrow stays Funded
    // (the buyer refunds after the deadline), instead of letting the backend silently cut the prompt.
    const chars = messages.reduce((n, m) => n + m.content.length, 0);
    const floor = promptTokensFloor(messages.map((m) => m.content).join(""));
    const fit = await promptFit({ base, config, model, messages, ctx, label, signal });
    need(fit.ok, `prompt too long for ${model} on ${label}: ${fit.exact ? "" : "about "}${fit.tokens} tokens do not fit its ${ctx}-token context window; refusing instead of silently truncating it (escrow stays Funded: refund after the deadline)`);
    let got = await lmChat(base, config, { model: backendModel, messages, maxTokens, temperature, signal, label });
    // Backends with the default "truncate middle" overflow policy accept an over-long prompt and cut it: the
    // reported prompt_tokens is then far below what the text needs. Refuse to commit that as a finished job.
    const pt = got.usage && Number(got.usage.prompt_tokens);
    need(!(pt > 0 && pt < floor * 0.75), `prompt was truncated by ${label} (${pt} prompt tokens reported, the text needs at least ${floor}); refusing to commit a partial answer (escrow stays Funded: refund after the deadline)`);
    let reasoning = got.reasoning;
    // Thinking models often spend a small budget on reasoning and return content="". Retry once
    // with a larger cap (provider absorbs the extra tokens). If still empty, throw BEFORE the
    // provider commits: escrow stays Funded and the buyer can refund after the deadline.
    if (!got.text.trim() && got.finish === "length") {
      const bigger = llmRetryBudget(maxTokens);
      if (bigger > maxTokens) {
        got = await lmChat(base, config, { model: backendModel, messages, maxTokens: budget ? Math.min(bigger, Math.max(maxTokens, budget)) : bigger, temperature, signal, label });
        if (!reasoning && got.reasoning) reasoning = got.reasoning;
      }
    }
    if (!got.text.trim()) {
      const why = got.finish === "length" || reasoning ? ` (finish_reason=${got.finish || "unknown"}; token budget spent on reasoning)` : "";
      need(false, `llm_chat produced empty text${why}; refusing to commit an empty result so the escrow stays Funded and the buyer can refund after the deadline`);
    }
    const out = { type: "text", text: got.text, model, usage: got.usage };
    if (got.decodeTps) Object.defineProperty(out, "decodeTps", { value: got.decodeTps, enumerable: false }); // provider-side only, never serialized into the result
    if (maxTokens < asked) out.max_tokens_capped = maxTokens; // GPU-3: tell the buyer why the answer may stop early
    if (reasoning) out.reasoning = reasoning;
    if (got.finish) out.finish_reason = got.finish;
    return out;
  },
  async transcribe_audio(a, { config, caps, signal }) {
    const buf = b64buf(a.audio_base64, LIMITS.maxInputBytes);
    const cfg = config.backends.whisper;
    const installed = ((caps && caps.backends && caps.backends.whisper) || {}).models || [];
    const model = a.model || (installed.includes(cfg.model) ? cfg.model : installed[0]) || cfg.model || "whisper-1";
    need(!a.model || !installed.length || installed.includes(a.model), "transcription model not installed");
    const fd = new FormData();
    fd.append("file", new Blob([buf]), "audio");
    fd.append("model", model);
    if (a.language) fd.append("language", String(a.language).slice(0, 10));
    // compute is bounded by what was paid (R1-11): 30 s + 2 s per paid second of audio
    const paid = Math.max(1, Math.min(3600, Number(a.duration_seconds) || 60));
    const r = await fetch(checkUrl(cfg.url, config) + "/v1/audio/transcriptions", { method: "POST", body: fd, signal: AbortSignal.any([signal, AbortSignal.timeout((30 + 2 * paid) * 1000)].filter(Boolean)) });
    if (!r.ok) throw Error("Whisper HTTP " + r.status);
    const j = await r.json();
    need(typeof j.text === "string", "Whisper returned no text");
    return { type: "text", text: j.text, model };
  },
  async run_cpu_task(a) {
    need(["sha256", "text_stats", "json_canonicalize"].includes(a.task), "task");
    need(typeof a.input === "string" && a.input.length <= LIMITS.maxText, "input");
    return { type: "json", value: cpuTask(a.task, a.input) };
  },
};

function lmAuth(cfg) {
  const key = (cfg && cfg.apiKey) || process.env.COD_LMSTUDIO_API_KEY;
  return key ? { authorization: "Bearer " + key } : {};
}
function defaultLlmMaxTokens(config) {
  const raw = config && config.backends && config.backends.lmstudio && config.backends.lmstudio.defaultMaxTokens != null
    ? config.backends.lmstudio.defaultMaxTokens
    : process.env.COD_LMS_DEFAULT_MAX_TOKENS;
  const n = Number(raw);
  return Math.min(LIMITS.maxTokens, Math.max(1, Number.isFinite(n) && n > 0 ? Math.round(n) : 2048));
}
/** GPU-3: tokens this backend can generate inside the job's time limit (measured tokens/s incl. prompt time, 25% + 10 s margin), or null if unknown. */
function timeBudgetTokens(tps, timeLimitSec) {
  const r = Number(tps), lim = Math.min(600, Number(timeLimitSec) || 120);
  if (!(r > 0) || !Number.isFinite(r)) return null;
  return Math.max(64, Math.floor(r * Math.max(5, lim * 0.75 - 10)));
}
function llmRetryBudget(used) {
  return Math.min(LIMITS.maxTokens, Math.max(used * 4, 2048));
}
/**
 * GPU-5: the usage block that reaches the buyer: token counts only. llama.cpp / LM Studio add prompt_tokens_details.cached_tokens
 * (and llama.cpp timings.cache_n), which on a shared server tells a buyer how many tokens of their prompt matched the previous
 * job's prompt: a prefix oracle over another buyer's prompt (llama.cpp issue 32336). Never forwarded.
 */
function publicUsage(u) {
  if (!u || typeof u !== "object") return null;
  const out = {};
  for (const k of ["prompt_tokens", "completion_tokens", "total_tokens"]) if (Number.isFinite(Number(u[k])) && u[k] != null) out[k] = Number(u[k]);
  return out;
}
function readChatChoice(j) {
  const choice = j && j.choices && j.choices[0];
  const msg = (choice && choice.message) || {};
  const raw = msg.content;
  const text = typeof raw === "string" ? raw
    : Array.isArray(raw) ? raw.map((p) => (typeof p === "string" ? p : p && typeof p.text === "string" ? p.text : "")).join("")
    : raw == null ? "" : String(raw);
  const reasoning = typeof msg.reasoning_content === "string" && msg.reasoning_content
    ? msg.reasoning_content
    : typeof msg.reasoning === "string" && msg.reasoning
      ? msg.reasoning
      : "";
  const dps = Number(j && j.timings && j.timings.predicted_per_second); // llama.cpp: decode rate of this request
  return { text, reasoning, finish: (choice && choice.finish_reason) || "", usage: publicUsage(j && j.usage), decodeTps: dps > 0 && Number.isFinite(dps) ? dps : null };
}
/**
 * Does the prompt fit the model's loaded context window? Byte-based estimate first (tokens.cjs); when it is not
 * clearly small and the backend has a tokenizer endpoint (llama.cpp POST /tokenize), the exact count decides.
 * Returns { ok, tokens, exact, ctx }. Unknown context window = ok.
 */
async function promptFit({ base, config, model, messages, ctx, label, signal }) {
  const est = estimateMessagesTokens(messages);
  if (!ctx) return { ok: true, tokens: est, exact: false, ctx: null };
  if (est <= ctx * 0.25) return { ok: true, tokens: est, exact: false, ctx }; // clearly fits: no extra request
  if (/llama\.cpp/i.test(String(label))) {
    try {
      const text = messages.map((m) => m.content).join("\n");
      const r = await fetch(base + "/tokenize", {
        method: "POST", headers: { "content-type": "application/json", ...lmAuth(config.backends.lmstudio) },
        signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(3000)].filter(Boolean)) : signal,
        body: JSON.stringify({ content: text, add_special: true }),
      });
      if (r.ok) {
        const j = await r.json();
        if (j && Array.isArray(j.tokens)) {
          const n = j.tokens.length + messages.length * 4 + 8; // + chat template markers
          return { ok: n <= ctx, tokens: n, exact: true, ctx };
        }
      }
    } catch {
      /* no tokenizer endpoint: keep the estimate */
    }
  }
  return { ok: est <= ctx, tokens: est, exact: false, ctx };
}
/**
 * Provider pre-flight for a chat job BEFORE the buyer locks anything (provider reserve request): same message
 * normalisation and model choice as the llm_chat handler, then the context-window check. { ok, message?, tokens }.
 */
async function preflightLlm(a, { config, caps, signal } = {}) {
  try {
    const messages = [];
    for (const m of (a && a.messages) || []) if (m && typeof m.content === "string" && m.content.length && ["system", "user", "assistant"].includes(m.role)) messages.push({ role: m.role, content: m.content });
    if (!messages.length) return { ok: false, message: "llm_chat requires a non-empty messages array of {role, content}; refusing to call the LLM backend with empty messages" };
    const lms = (caps && caps.backends && caps.backends.lmstudio) || {};
    const model = publicModelId(lms, a.model || config.backends.lmstudio.defaultModel || (lms.models || [])[0]);
    const ctx = contextWindow(lms, model);
    const label = lms.server || "LLM server";
    const fit = await promptFit({ base: checkUrl(config.backends.lmstudio.url, config), config, model, messages, ctx, label, signal });
    return fit.ok ? { ok: true, tokens: fit.tokens } : { ok: false, tokens: fit.tokens, message: `prompt too long for ${model} on ${label}: ${fit.exact ? "" : "about "}${fit.tokens} tokens do not fit its ${ctx}-token context window; nothing was locked` };
  } catch {
    return { ok: true }; // never block a job on a failed pre-check; the run-time check still applies
  }
}
/** Loaded context window of a model on the backend (tokens), or null when it is not known. */
function contextWindow(lms, model) {
  const d = (lms.details || {})[model] || {};
  return Number(d.loadedContext) || Number(lms.loadedContext) || null;
}
/** A lower bound of the tokens a text needs (real tokenizers use <= ~4 chars/token for English, far fewer for code / CJK). */
function promptTokensFloor(text) {
  if (typeof text === "number") return Math.ceil(text / 6); // plain character count (ASCII)
  const { ascii, other } = utf8Split(text); // non-ASCII text is denser: ~4 bytes per token at the very least
  return Math.ceil(ascii / 6 + other / 4);
}
/**
 * A backend's error text goes back to the (remote, untrusted) buyer. A buggy or hostile backend may echo the
 * Authorization header, env vars or key-looking strings, so strip anything secret-shaped before it leaves:
 * the configured apiKey, Bearer/Basic credentials, NAME=value / "name": "value" pairs with a secret-ish name,
 * well-known key formats (sk-, AKIA, ghp_, 0x+64 hex, PEM blocks) and the value of any secret-named env var.
 */
function redactBackendDetail(text, cfg, env = process.env) {
  // R7-1: the key=value pattern used unbounded name runs and took ~30 s on 10 KB of "api_key" repeated (polynomial
  // backtracking) while the event loop was blocked; backend error text can echo buyer input (proxies such as LiteLLM do).
  // Callers keep only the first few hundred characters, so cap the input and bound every run.
  let t = String(text).slice(0, 8192);
  const secrets = new Set();
  if (cfg && cfg.apiKey) secrets.add(String(cfg.apiKey));
  for (const [k, v] of Object.entries(env || {})) if (/KEY|TOKEN|SECRET|PASS|PRIVATE|MNEMONIC|SEED|CRED/i.test(k) && typeof v === "string" && v.length >= 8) secrets.add(v);
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) t = t.split(s).join("<redacted>");
  return t
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "<redacted>")
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{6,}/gi, "$1 <redacted>")
    .replace(/(["']?[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|token|secret|passw(?:or)?d|private[_-]?key|mnemonic|seed|authorization|credential)[A-Za-z0-9_.-]{0,48}["']?\s{0,8}[:=]\s{0,8})(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1<redacted>")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bAKIA[0-9A-Z]{12,}|\bgh[pousr]_[A-Za-z0-9]{16,}|\bxox[abp]-[A-Za-z0-9-]{10,}|\b0x[0-9a-fA-F]{64}\b/g, "<redacted>");
}
async function lmChat(base, config, { model, messages, maxTokens, temperature, signal, label = "LLM server" }) {
  const r = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json", ...lmAuth(config.backends.lmstudio) }, signal,
    // GPU-4: a llama.cpp server started WITHOUT --no-cache-prompt (any operator-run llama-server; the hardened launcher sets it)
    // reuses the previous request's KV for a shared prefix: the next buyer's latency and cached_tokens then reveal how much of
    // their prompt matches another buyer's. Ask for no reuse per request (llama.cpp honours it; other servers do not get the field).
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, stream: false, ...(/llama/i.test(label) ? { cache_prompt: false } : {}) }),
  });
  if (!r.ok) {
    let detail = "";
    try {
      const j = await r.json();
      const e = (j && j.error) || {};
      detail = typeof e === "string" ? e : e.message || "";
      if (e.type === "exceed_context_size_error" || /exceeds? the (available )?context/i.test(detail)) detail = `prompt too long for the context window (${e.n_prompt_tokens || "?"} prompt tokens > ${e.n_ctx || "?"} ctx); ${detail}`;
    } catch {
      /* no JSON body */
    }
    detail = redactBackendDetail(String(detail).replace(/\s+/g, " "), config.backends.lmstudio).slice(0, 200);
    throw Error(`${label} HTTP ${r.status}${detail ? ": " + detail : ""}`);
  }
  return readChatChoice(await r.json());
}

async function runJob(job, ctx) {
  const h = Object.prototype.hasOwnProperty.call(handlers, job.tool) ? handlers[job.tool] : null;
  need(h, "job type not supported by this worker");
  need(ctx.policy.allowedJobTypes.includes(job.tool), "job type not allowed by the PC owner");
  const ac = new AbortController();
  const limit = Math.min(600, Number(job.timeLimitSec) || 120) * 1000;
  const t = setTimeout(() => ac.abort(), limit);
  try {
    return await h(job.args || {}, { ...ctx, signal: ac.signal, timeLimitSec: limit / 1000 });
  } finally {
    clearTimeout(t);
  }
}

module.exports = { publicUsage, readChatChoice, runJob, handlers, redactBackendDetail, cpuTask, defaultLlmMaxTokens, llmRetryBudget, timeBudgetTokens, preflightLlm, promptFit };
