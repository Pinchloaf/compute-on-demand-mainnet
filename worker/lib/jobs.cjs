"use strict";
// The ONLY things a worker will ever run. The hub sends a job type and plain data
// arguments; each handler below validates them again and talks to a local backend.
// There is no path for the hub to send code, shell commands, workflow JSON or URLs.
const crypto = require("node:crypto");
const { loadWorkflow, workflowHash, fill, Comfy, checkUrl, publicModelId, backendModelId, clusterHealth } = require("./backends.cjs");
const CL = require("./cluster.cjs");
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
  const text = String(input); let nonce; do { nonce = crypto.randomBytes(16).toString("hex"); } while (text.includes(nonce)); const markerPrefix = "\u0000INT" + nonce + ":"; const markerRe = new RegExp("^\u0000INT" + nonce + ":([0-9]+)\u0000$");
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
          rewritten += JSON.stringify(markerPrefix + markers.length + "\u0000");
          markers.push(tok);
          continue;
        }
      }
      rewritten += tok;
    } else (rewritten += c), (i += 1);
  }
  const restore = (v) => {
    if (typeof v === "string") { const m = markerRe.exec(v); if (m) return { __rawInt: markers[Number(m[1])] }; }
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
  async llm_chat(a, { config, caps, signal, perf, promptPerf = null, timeLimitSec, deadlineAt, progress, onDelta = null, heartbeatMs = null }) {
    const emptyMsg = "llm_chat requires a non-empty messages array of {role, content}; refusing to call the LLM backend with empty messages";
    const v11 = a.llm_proto === "1.1" || a.tools != null || a.tool_choice != null || a.response_format != null || a.parallel_tool_calls != null || a.stop != null || a.top_p != null || a.seed != null || (Array.isArray(a.messages) && a.messages.some((m) => m && (m.role === "tool" || m.role === "developer" || m.tool_calls != null)));
    const maxMsgs = v11 ? 400 : 100;
    need(Array.isArray(a.messages) && a.messages.length > 0 && a.messages.length <= maxMsgs, emptyMsg);
    const messages = [];
    for (const m of a.messages) {
      if (!v11) {
        need(m && ["system", "user", "assistant"].includes(m.role) && typeof m.content === "string", "message shape");
        if (m.content.length) messages.push({ role: m.role, content: m.content });
      } else {
        need(m && typeof m === "object", "message shape");
        const role = m.role === "developer" ? "system" : m.role;
        need(["system", "user", "assistant", "tool"].includes(role), "message shape");
        if (role === "tool") {
          need(typeof m.tool_call_id === "string" && m.tool_call_id.length > 0 && typeof m.content === "string", "tool message shape");
          messages.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content, ...(typeof m.name === "string" && m.name ? { name: m.name } : {}) });
        } else if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          const tc = normalizeBackendToolCalls(m.tool_calls);
          need(tc && tc.length > 0, "tool_calls shape");
          messages.push({ role: "assistant", content: typeof m.content === "string" ? m.content : "", tool_calls: tc });
        } else {
          need(typeof m.content === "string", "message shape");
          if (m.content.length) messages.push({ role, content: m.content });
        }
      }
    }
    need(messages.length > 0, emptyMsg);
    const extraParams = {};
    if (v11) {
      if (Array.isArray(a.tools) && a.tools.length) extraParams.tools = a.tools;
      if (a.tool_choice !== undefined) extraParams.tool_choice = a.tool_choice;
      if (typeof a.parallel_tool_calls === "boolean") extraParams.parallel_tool_calls = a.parallel_tool_calls;
      if (a.response_format && typeof a.response_format === "object") extraParams.response_format = a.response_format;
      if (a.stop !== undefined) extraParams.stop = a.stop;
      if (a.top_p !== undefined) extraParams.top_p = Number(a.top_p);
      if (a.seed !== undefined) extraParams.seed = Number(a.seed);
    }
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
    const estInputChars = messages.reduce((n, m) => n + String((m && m.content) || "").length + (Array.isArray(m && m.tool_calls) ? JSON.stringify(m.tool_calls).length : 0), 0) + (v11 && extraParams.tools ? JSON.stringify(extraParams.tools).length : 0);
    const measuredPp = Number(promptPerf && promptPerf[model]) || 0;
    const estPrefillSec = measuredPp > 0 && estInputChars > 0 ? Math.ceil(estInputChars / 3.5) / measuredPp : 0;
    const budget = timeBudgetTokens(perf && perf[model], timeLimitSec, estPrefillSec);
    const maxTokens = budget ? Math.min(asked, budget) : asked;
    const lms = caps.backends.lmstudio || {};
    const label = lms.server || "LLM server";
    const ctx = contextWindow(lms, model);
    // Oversized prompt: fail loudly BEFORE any work so nothing is committed and the escrow stays Funded
    // (the buyer refunds after the deadline), instead of letting the backend silently cut the prompt.
    const fitMessages = v11 && extraParams.tools ? [...messages, { role: "system", content: JSON.stringify(extraParams.tools) }] : messages;
    const floor = promptTokensFloor(messages.map((m) => (m.content || "") + (m.tool_calls ? JSON.stringify(m.tool_calls) : "")).join(""));
    const fit = await promptFit({ base, config, model, messages: fitMessages, ctx, label, signal });
    need(fit.ok, `prompt too long for ${model} on ${label}: ${fit.exact ? "" : "about "}${fit.tokens} tokens do not fit its ${ctx}-token context window; refusing instead of silently truncating it (escrow stays Funded: refund after the deadline)`);
    const tChat = Date.now();
    // Cluster front: stream, so a job that runs into the time limit keeps what it generated instead of losing it all.
    const cl = CL.clusterConfig(config.backends.lmstudio);
    const streaming = !!(cl && cl.stream) || typeof onDelta === "function";
    const softMs = deadlineAt ? Math.max(3000, Math.round((deadlineAt - tChat) * 0.04)) : 0; // time left to commit after the soft stop
    // Reasoning control. thinking "off" (buyer args.thinking:false or the provider's setting) sends chat_template_kwargs
    // enable_thinking:false; a template that ignores it (reasoning arrives anyway) is caught and the job is re-run with an
    // empty <think></think> assistant prefill, which every Qwen3-style template honours.
    const thinking = CL.thinkingMode(a, config.backends.lmstudio);
    let noThinkMode = thinking === "off";
    let prefill = false;
    const chat = (extra = {}) => streaming
      ? lmChatStream(base, config, { model: backendModel, messages, maxTokens, temperature, signal, label, softDeadlineAt: cl && cl.stream && deadlineAt ? deadlineAt - softMs : 0, promptTokensHint: fit.tokens, promptTpsHint: measuredPp, progress, noThink: noThinkMode && !prefill, prefill, abortOnReasoning: noThinkMode && !prefill, extraParams, onDelta, heartbeatMs, ...extra })
      : lmChat(base, config, { model: backendModel, messages, maxTokens, temperature, signal, label, noThink: noThinkMode && !prefill, prefill, extraParams, ...extra });
    let got;
    try { got = await chat(); } catch (e) {
      if (!(e && e.code === "think_ignored")) throw e;
      prefill = true; // this model's template ignores enable_thinking: force an empty think block instead
      got = await chat();
    }
    if (streaming && thinking !== "off" && got.reasoningTokens != null) CL.recordSpeed(base, { think: got.reasoningTokens });
    // Backends with the default "truncate middle" overflow policy accept an over-long prompt and cut it: the
    // reported prompt_tokens is then far below what the text needs. Refuse to commit that as a finished job.
    const pt = got.usage && !got.usage.estimated && Number(got.usage.prompt_tokens);
    need(!(pt > 0 && pt < floor * 0.75), `prompt was truncated by ${label} (${pt} prompt tokens reported, the text needs at least ${floor}); refusing to commit a partial answer (escrow stays Funded: refund after the deadline)`);
    let reasoning = got.reasoning;
    // Thinking models often spend a small budget on reasoning and return content="". Retry once
    // with a larger cap (provider absorbs the extra tokens). If still empty, throw BEFORE the
    // provider commits: escrow stays Funded and the buyer can refund after the deadline.
    let retryNote = "";
    const hasToolCalls = Array.isArray(got.toolCalls) && got.toolCalls.length > 0;
    if (!got.partial && !got.text.trim() && !hasToolCalls && got.finish === "length" && noThinkMode && !prefill) {
      prefill = true; // switch ignored by the template (non-stream path): same fallback, same budget
      got = await chat();
    }
    if (!got.partial && !got.text.trim() && !(Array.isArray(got.toolCalls) && got.toolCalls.length > 0) && got.finish === "length" && !noThinkMode) {
      let bigger = llmRetryBudget(maxTokens);
      if (budget) bigger = Math.min(bigger, Math.max(maxTokens, budget));
      let noThink = false;
      // Slow backends (a split model decodes at a few tok/s): never start a retry that cannot finish before the job's
      // time limit, it would only run into the abort and waste the whole window.
      const usedTok = got.usage && Number(got.usage.completion_tokens);
      const secs = (Date.now() - tChat) / 1000;
      if (deadlineAt && usedTok > 0 && secs > 0.5) {
        const tps = usedTok / secs;
        const left = (deadlineAt - Date.now()) / 1000;
        const afford = Math.floor(tps * left * 0.85);
        if (afford < bigger) {
          // thinking cannot finish in the time left: retry once with thinking switched off (templates that do not know the
          // switch ignore it) so the buyer still gets an answer instead of an expired job
          noThink = afford >= 32;
          bigger = Math.max(maxTokens, afford);
          retryNote = ` (a bigger thinking budget would not finish in the ${Math.max(0, Math.round(left))} s left at ${tps.toFixed(1)} tok/s, so it was not attempted)`;
        }
      }
      if (bigger > maxTokens || noThink) {
        got = await chat({ maxTokens: bigger, noThink: noThink || noThinkMode });
        if (!reasoning && got.reasoning) reasoning = got.reasoning;
        retryNote = "";
      }
    }
    let truncated = false;
    if (got.partial) {
      // Time limit reached mid-answer. The job is paid on max_tokens up front and the escrow has no pro-rata path
      // (that would need a contract change), so a partial answer is committed only when it is a substantial one:
      // >= minPartialFraction of max_tokens (dispute verifiers need length ratio >= 0.25 against any full re-run).
      const n = Number(got.usage && got.usage.completion_tokens) || 0;
      const min = Math.ceil(maxTokens * cl.minPartialFraction);
      need(got.text.trim() && n >= min, `time limit reached after ${n} of the ${maxTokens} requested tokens${got.text.trim() ? "" : " (no answer text yet, only reasoning; resend with thinking:false)"}; refusing to commit less than ${min} tokens (${Math.round(cl.minPartialFraction * 100)}% of max_tokens), so the escrow stays Funded and the buyer can refund after the deadline`);
      truncated = true;
    }
    const finalToolCalls = Array.isArray(got.toolCalls) && got.toolCalls.length > 0 ? got.toolCalls : null;
    if (!got.text.trim() && !finalToolCalls) {
      const why = got.finish === "length" || reasoning ? ` (finish_reason=${got.finish || "unknown"}; token budget spent on reasoning)` : "";
      need(false, `llm_chat produced empty text${why}${retryNote}; refusing to commit an empty result so the escrow stays Funded and the buyer can refund after the deadline`);
    }
    const out = { type: "text", text: got.text, model, usage: got.usage ? publicUsage(got.usage) : null };
    if (got.decodeTps) Object.defineProperty(out, "decodeTps", { value: got.decodeTps, enumerable: false }); // provider-side only, never serialized into the result
    if (got.promptTps) Object.defineProperty(out, "promptTps", { value: got.promptTps, enumerable: false }); // provider-side only, never serialized into the result
    if (maxTokens < asked) out.max_tokens_capped = maxTokens; // GPU-3: tell the buyer why the answer may stop early
    if (reasoning) out.reasoning = reasoning;
    if (finalToolCalls) out.tool_calls = finalToolCalls;
    const finishOut = finalToolCalls && (!got.finish || got.finish === "stop") ? "tool_calls" : got.finish;
    if (finishOut) out.finish_reason = finishOut;
    if (v11) out.llm_proto = "1.1";
    if (truncated) out.truncated = true; // finish_reason is "time_limit": cut by the provider's job time limit, not by max_tokens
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
/** GPU-3: tokens this backend can generate inside the job's time limit (measured tokens/s, 25% + 10 s margin minus prefill), or null if unknown. */
function timeBudgetTokens(tps, timeLimitSec, prefillSec = 0) {
  const r = Number(tps), lim = Math.min(3600, Number(timeLimitSec) || 120);
  if (!(r > 0) || !Number.isFinite(r)) return null;
  const avail = Math.max(5, lim * 0.75 - 10 - Math.max(0, Number(prefillSec) || 0));
  return Math.max(64, Math.floor(r * avail));
}
const DEFAULT_FIT_DECODE_TPS = 10;
const DEFAULT_FIT_PROMPT_TPS = 80;
/**
 * Estimate whether an llm_chat job fits inside the escrow deadline (with safety margin) given measured or
 * conservative default prompt-processing and generation rates. Returns { ok, fits, usableSec, prefillSec,
 * estTotalSec, maxGenTokens, cappedMaxTokens, measured, tg, pp }.
 */
function estimateLlmFit({ inputChars = 0, maxTokens = 2048, deadlineSec = 600, decodeTps = 0, promptTps = 0, loadSec = 0, hardCapSec = 1800 } = {}) {
  const dSec = Number.isFinite(Number(deadlineSec)) && Number(deadlineSec) > 0 ? Number(deadlineSec) : 600;
  const marginSec = Math.max(30, Math.round(dSec * 0.10));
  const usableSec = Math.max(20, Math.min(hardCapSec, Math.floor(dSec - marginSec)));
  const reqMax = Math.max(1, Math.min(LIMITS.maxTokens, Math.round(Number(maxTokens) || 2048)));
  const promptTokens = Math.max(1, Math.ceil(Math.max(0, Number(inputChars) || 0) / 3.5));
  const decNum = Number(decodeTps), prNum = Number(promptTps);
  const hasDec = decNum > 0 && Number.isFinite(decNum);
  const hasPr = prNum > 0 && Number.isFinite(prNum);
  const measured = hasDec || hasPr;
  const tg = hasDec ? decNum : DEFAULT_FIT_DECODE_TPS;
  const pp = hasPr ? prNum : (hasDec ? Math.max(15, decNum * 5) : DEFAULT_FIT_PROMPT_TPS);
  const prefillSec = promptTokens / pp;
  const extraLoad = Math.max(0, Number(loadSec) || 0);
  const genBudgetSec = Math.max(0, usableSec - prefillSec - extraLoad);
  const estTotalSec = extraLoad + prefillSec + reqMax / tg;
  const budgetTokens = Math.floor(genBudgetSec * tg * 0.85);
  const minViable = Math.min(reqMax, Math.max(64, Math.ceil(reqMax * 0.25)));
  const fits = genBudgetSec > 0 && budgetTokens >= minViable;
  const cappedMaxTokens = fits && measured && budgetTokens < reqMax ? Math.max(64, budgetTokens) : reqMax;
  return {
    ok: fits,
    fits,
    usableSec,
    prefillSec: Math.round(prefillSec * 10) / 10,
    estTotalSec: Math.round(estTotalSec * 10) / 10,
    maxGenTokens: Math.max(0, budgetTokens),
    cappedMaxTokens,
    measured,
    tg: Math.round(tg * 10) / 10,
    pp: Math.round(pp * 10) / 10,
  };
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
function normalizeBackendToolCalls(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const out = [];
  for (let i = 0; i < raw.length && i < 64; i++) {
    const tc = raw[i];
    if (!tc || typeof tc !== "object") continue;
    const fn = tc.function;
    if (!fn || typeof fn !== "object" || typeof fn.name !== "string" || !fn.name) continue;
    let argsStr;
    if (typeof fn.arguments === "string") argsStr = fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") argsStr = JSON.stringify(fn.arguments);
    else argsStr = "{}";
    const id = typeof tc.id === "string" && tc.id ? tc.id.slice(0, 128) : "call_" + i + "_" + crypto.randomBytes(4).toString("hex");
    out.push({ id, type: "function", function: { name: fn.name.slice(0, 128), arguments: argsStr } });
  }
  return out.length ? out : null;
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
  const toolCalls = normalizeBackendToolCalls(msg.tool_calls);
  const dps = Number(j && j.timings && j.timings.predicted_per_second); // llama.cpp: decode rate of this request
  return { text, reasoning, toolCalls, finish: (choice && choice.finish_reason) || "", usage: publicUsage(j && j.usage), decodeTps: dps > 0 && Number.isFinite(dps) ? dps : null };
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
async function preflightLlm(a, { config, caps, signal, localOnly = false } = {}) {
  try {
    // Cluster front: refuse BEFORE the buyer locks anything when a shard is down (the buyer then tries another provider).
    // When localOnly is true (Gaming PC mode, model parked / unloaded), never contact the backend.
    const ch = localOnly ? null : await clusterHealth(config);
    if (ch && !ch.ok) return { ok: false, message: `this provider's model cluster is unhealthy right now (${ch.reason}); nothing was locked` };
    const messages = [];
    for (const m of (a && a.messages) || []) {
      if (!m || typeof m !== "object") continue;
      if (["system", "developer", "user", "assistant", "tool"].includes(m.role)) {
        const c = (typeof m.content === "string" ? m.content : "") + (Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls) : "");
        if (c.length) messages.push({ role: m.role === "developer" ? "system" : m.role, content: c });
      }
    }
    if (Array.isArray(a && a.tools) && a.tools.length) messages.push({ role: "system", content: JSON.stringify(a.tools) });
    if (!messages.length) return { ok: false, message: "llm_chat requires a non-empty messages array of {role, content}; refusing to call the LLM backend with empty messages" };
    const lms = (caps && caps.backends && caps.backends.lmstudio) || {};
    const model = publicModelId(lms, a.model || config.backends.lmstudio.defaultModel || (lms.models || [])[0]);
    const ctx = contextWindow(lms, model);
    const label = lms.server || "LLM server";
    // localOnly (Gaming PC mode, model parked / unloaded): never contact the backend, because a tokenize request can make
    // some servers load the model again. The byte-based estimate still refuses prompts that clearly cannot fit.
    const fit = localOnly
      ? await promptFit({ base: null, config, model, messages, ctx, label: "estimate", signal })
      : await promptFit({ base: checkUrl(config.backends.lmstudio.url, config), config, model, messages, ctx, label, signal });
    if (fit.ok) {
      // Cluster front: refuse BEFORE the lock when the measured speed says the job cannot finish inside the time limit (pure math, no backend call).
      const cl = CL.clusterConfig(config.backends.lmstudio);
      if (cl) {
        const buyerSet = a.max_tokens != null && a.max_tokens !== "" && Number.isFinite(Number(a.max_tokens));
        const maxTokens = Math.min(LIMITS.maxTokens, Math.max(1, buyerSet ? Number(a.max_tokens) : defaultLlmMaxTokens(config)));
        const est = CL.estimate({ base: checkUrl(config.backends.lmstudio.url, config), cfg: cl, promptTokens: fit.tokens, maxTokens, limitSec: cl.jobTimeLimitSec, thinking: CL.thinkingMode(a, config.backends.lmstudio) });
        if (est && !est.ok) return { ok: false, tokens: fit.tokens, message: est.message };
      }
    }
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
/** Throw the buyer-readable (and secret-redacted) error for a non-2xx chat response. */
async function chatHttpError(r, label, cfg) {
  let detail = "";
  try {
    const j = await r.json();
    const e = (j && j.error) || {};
    detail = typeof e === "string" ? e : e.message || "";
    if (e.type === "exceed_context_size_error" || /exceeds? the (available )?context/i.test(detail)) detail = `prompt too long for the context window (${e.n_prompt_tokens || "?"} prompt tokens > ${e.n_ctx || "?"} ctx); ${detail}`;
  } catch {
    /* no JSON body */
  }
  detail = redactBackendDetail(String(detail).replace(/\s+/g, " "), cfg).slice(0, 200);
  throw Error(`${label} HTTP ${r.status}${detail ? ": " + detail : ""}`);
}
/** Empty assistant think-block prefill: forces Qwen3-style reasoning templates to skip thinking when enable_thinking is ignored. */
const withThinkPrefill = (messages) => [...messages, { role: "assistant", content: "<think>\n\n</think>\n" }];
/**
 * Streaming chat (SSE). Same result shape as lmChat plus { partial, timings }. When `softDeadlineAt` passes, the stream is
 * cut and what was generated so far is returned with partial=true / finish "time_limit"; a hard abort (job limit, cluster
 * lost) or a dropped connection still throws, nothing is committed for those.
 */
async function lmChatStream(base, config, { model, messages, maxTokens, temperature, signal, label = "LLM server", noThink = false, prefill = false, abortOnReasoning = false, softDeadlineAt = 0, promptTokensHint = 0, promptTpsHint = 0, progress = null, extraParams = null, onDelta = null, heartbeatMs = null }) {
  const ac = new AbortController();
  const relay = () => ac.abort(signal.reason);
  if (signal) signal.aborted ? ac.abort(signal.reason) : signal.addEventListener("abort", relay, { once: true });
  let soft = false;
  const timer = softDeadlineAt ? setTimeout(() => { soft = true; ac.abort(); }, Math.max(0, softDeadlineAt - Date.now())) : null;
  const t0 = Date.now();
  if (progress) progress.at = 0; // a retry re-reads the prompt: no token yet
  let text = "", reasoning = "", finish = "", usage = null, timings = null, chunks = 0, rChunks = 0, cChunks = 0, tFirst = 0, tLast = 0, thinkIgnored = false;
  const tcAcc = new Map(); // index -> { id, type, function: { name, arguments } }
  const hbMsRaw = heartbeatMs != null ? Number(heartbeatMs) : Number(process.env.COD_PROGRESS_HEARTBEAT_MS);
  const hbMs = Number.isFinite(hbMsRaw) && hbMsRaw >= 50 ? hbMsRaw : 5000;
  const hbTimer = typeof onDelta === "function" ? setInterval(() => {
    const elapsedSec = Math.round((Date.now() - t0) / 1000);
    try {
      if (!tFirst) {
        const ppEst = promptTpsHint > 0 ? promptTpsHint : DEFAULT_FIT_PROMPT_TPS;
        const estPrefill = promptTokensHint > 0 ? promptTokensHint / ppEst : 0;
        const pct = estPrefill > 0 ? Math.min(99, Math.round(((Date.now() - t0) / 1000 / estPrefill) * 100)) : null;
        onDelta({ type: "progress", phase: "prompt", ...(pct != null ? { pct } : {}), elapsedSec });
      } else {
        const pct = Math.min(99, Math.round((chunks / Math.max(1, maxTokens)) * 100));
        onDelta({ type: "progress", phase: "generating", tokens: chunks, maxTokens, pct, elapsedSec });
      }
    } catch {}
  }, hbMs) : null;
  if (hbTimer && typeof hbTimer.unref === "function") hbTimer.unref();
  const lost = (e) => {
    if (signal && signal.aborted) return e; // hard abort: keep its reason (time limit, cluster lost)
    const code = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || "connection error";
    return Error(`${label} became unavailable mid-job (${String(code).slice(0, 80)}); the model server or one of its machines probably went away`);
  };
  try {
    let r;
    try {
      r = await fetch(base + "/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json", ...lmAuth(config.backends.lmstudio) }, signal: ac.signal,
        body: JSON.stringify({ model, messages: prefill ? withThinkPrefill(messages) : messages, max_tokens: maxTokens, temperature, stream: true, stream_options: { include_usage: true }, ...(extraParams || {}), ...(/llama/i.test(label) ? { cache_prompt: false } : {}), ...(noThink ? { chat_template_kwargs: { enable_thinking: false } } : {}) }),
      });
    } catch (e) {
      if (soft && !(signal && signal.aborted)) throw Error(`${label}: no response before the time limit (the prompt was still being read)`);
      throw lost(e);
    }
    if (!r.ok) await chatHttpError(r, label, config.backends.lmstudio);
    const dec = new TextDecoder();
    let pending = "";
    // A stream that never sends a newline (broken or hostile backend) must not buffer without bound.
    const MAX_SSE_LINE = 1_000_000;
    const MAX_SSE_TEXT = 4_000_000;
    let sseEvent = "";
    let sseData = [];
    const flushEvent = () => {
      const ev = sseEvent;
      const raw = sseData.join("\n").trim();
      sseEvent = "";
      sseData = [];
      if (!raw || raw === "[DONE]") return;
      let j;
      try { j = JSON.parse(raw); } catch {
        if (ev === "error") throw Object.assign(Error(`${label} generation error: ${raw.slice(0, 200)}`), { code: "backend_stream_error" });
        return;
      }
      if (ev === "error" || (j && j.error)) {
        const em = typeof j.error === "string" ? j.error : (j.error && (j.error.message || j.error.code || JSON.stringify(j.error))) || raw;
        throw Object.assign(Error(`${label} generation error: ${String(em).slice(0, 200)}`), { code: "backend_stream_error" });
      }
      const ch = j.choices && j.choices[0];
      const delta = (ch && ch.delta) || {};
      const c = typeof delta.content === "string" ? delta.content : "";
      const rs = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
      if (rs && abortOnReasoning && !text) { thinkIgnored = true; ac.abort(); return; } // thinking was switched off but the template reasons anyway
      const tcDeltas = Array.isArray(delta.tool_calls) ? delta.tool_calls : null;
      if (tcDeltas && tcDeltas.length) {
        for (const dTc of tcDeltas) {
          if (!dTc || typeof dTc !== "object") continue;
          const idx = Number.isInteger(dTc.index) ? dTc.index : tcAcc.size;
          if (idx < 0 || idx >= 64) continue;
          let cur = tcAcc.get(idx);
          if (!cur) { cur = { id: "", type: "function", function: { name: "", arguments: "" } }; tcAcc.set(idx, cur); }
          if (typeof dTc.id === "string" && dTc.id) cur.id = dTc.id;
          if (dTc.function && typeof dTc.function === "object") {
            if (typeof dTc.function.name === "string") cur.function.name += dTc.function.name;
            if (typeof dTc.function.arguments === "string") cur.function.arguments += dTc.function.arguments;
            else if (dTc.function.arguments && typeof dTc.function.arguments === "object") cur.function.arguments += JSON.stringify(dTc.function.arguments);
          }
        }
      }
      if (c || rs || (tcDeltas && tcDeltas.length)) {
        chunks++;
        if (c) cChunks++;
        if (rs) rChunks++;
        tLast = Date.now();
        if (progress) progress.at = tLast; // streamed-token clock: catches a frozen shard even with --no-slots
        if (!tFirst) tFirst = tLast;
        text += c;
        reasoning += rs;
        if (typeof onDelta === "function") {
          try {
            onDelta({
              ...(c ? { content: c } : {}),
              ...(rs ? { reasoning: rs } : {}),
              ...(tcDeltas && tcDeltas.length ? { tool_calls: tcDeltas } : {}),
            });
          } catch { /* never break backend read on consumer callback */ }
        }
      }
      if (ch && ch.finish_reason) finish = ch.finish_reason;
      if (j.usage) usage = j.usage;
      if (j.timings) timings = j.timings;
    };
    const eat = (line) => {
      if (line === "") { flushEvent(); return; }
      if (line.startsWith("event:")) { sseEvent = line.slice(6).trim(); return; }
      if (line.startsWith("data:")) { sseData.push(line.slice(5).replace(/^ /, "")); return; }
    };
    try {
      for await (const part of r.body) {
        pending += dec.decode(part, { stream: true });
        if (pending.length > MAX_SSE_LINE) throw Object.assign(Error(`${label} sent an oversized stream event; refusing the job (escrow stays Funded: refund after the deadline)`), { code: "sse_limit" });
        if (text.length + reasoning.length > MAX_SSE_TEXT) throw Object.assign(Error(`${label} streamed more text than any job can return; refusing the job (escrow stays Funded: refund after the deadline)`), { code: "sse_limit" });
        let i;
        while ((i = pending.indexOf("\n")) >= 0) {
          eat(pending.slice(0, i).replace(/\r$/, ""));
          pending = pending.slice(i + 1);
        }
      }
      if (pending) eat(pending.replace(/\r$/, ""));
      flushEvent();
    } catch (e) {
      if (thinkIgnored) throw Object.assign(Error("thinking switch ignored by the model's template"), { code: "think_ignored" });
      if (e && (e.code === "sse_limit" || e.code === "backend_stream_error")) throw e; // never turn an oversized or errored stream into a committed partial answer
      if (!(soft && !(signal && signal.aborted))) throw lost(e);
    }
    if (thinkIgnored) throw Object.assign(Error("thinking switch ignored by the model's template"), { code: "think_ignored" });
    const partial = soft && !finish;
    // Partial answer: the >= 25% check must count ANSWER tokens only. Reasoning deltas are streamed too, so counting every
    // chunk let a few characters of answer after a long reasoning phase pass as a substantial partial answer.
    // If the backend did report usage and nothing was reasoning, trust the smaller of the two counts.
    const reported = usage && Number(usage.completion_tokens) > 0 ? Number(usage.completion_tokens) : null;
    const partialTokens = reported != null && rChunks === 0 ? Math.min(reported, cChunks) : cChunks;
    const estTokens = partial ? partialTokens : chunks;
    const rawUsage = (partial || !usage) ? { prompt_tokens: Number(promptTokensHint) || 0, completion_tokens: estTokens, total_tokens: (Number(promptTokensHint) || 0) + estTokens, estimated: true } : usage;
    // what this run showed, for the admission estimate of the next job
    const tg = timings && timings.predicted_per_second ? timings.predicted_per_second : chunks > 3 && tLast > tFirst ? (chunks - 1) / ((tLast - tFirst) / 1000) : 0;
    const pp = timings && timings.prompt_per_second && timings.prompt_n > 64 ? timings.prompt_per_second : !timings && tFirst && promptTokensHint > 512 ? promptTokensHint / ((tFirst - t0) / 1000) : 0;
    CL.recordSpeed(base, { tg, pp });
    const dps = Number(timings && timings.predicted_per_second);
    const toolCalls = tcAcc.size ? normalizeBackendToolCalls([...tcAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)) : null;
    return { text, reasoning, toolCalls, finish: partial ? "time_limit" : finish, usage: rawUsage, timings, partial, reasoningTokens: rChunks, decodeTps: dps > 0 && Number.isFinite(dps) ? dps : null, promptTps: pp > 0 && Number.isFinite(pp) ? pp : null };
  } finally {
    if (hbTimer) clearInterval(hbTimer);
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", relay);
    ac.abort(); // releases the socket (llama-server cancels the task)
  }
}
async function lmChat(base, config, { model, messages, maxTokens, temperature, signal, label = "LLM server", noThink = false, prefill = false, extraParams = null }) {
  let r;
  try {
    r = await fetch(base + "/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json", ...lmAuth(config.backends.lmstudio) }, signal,
      // GPU-4: a llama.cpp server started WITHOUT --no-cache-prompt (any operator-run llama-server; the hardened launcher sets it)
      // reuses the previous request's KV for a shared prefix: the next buyer's latency and cached_tokens then reveal how much of
      // their prompt matches another buyer's. Ask for no reuse per request (llama.cpp honours it; other servers do not get the field).
      body: JSON.stringify({ model, messages: prefill ? withThinkPrefill(messages) : messages, max_tokens: maxTokens, temperature, stream: false, ...(extraParams || {}), ...(/llama/i.test(label) ? { cache_prompt: false } : {}), ...(noThink ? { chat_template_kwargs: { enable_thinking: false } } : {}) }),
    });
  } catch (e) {
    // a bare "fetch failed" tells the buyer nothing; name the cause (a cluster front that lost a shard resets the connection)
    if (signal && signal.aborted) throw e;
    const code = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || "connection error";
    throw Error(`${label} became unavailable mid-job (${String(code).slice(0, 80)}); the model server or one of its machines probably went away`);
  }
  if (!r.ok) await chatHttpError(r, label, config.backends.lmstudio);
  return readChatChoice(await r.json());
}

async function runJob(job, ctx) {
  const h = Object.prototype.hasOwnProperty.call(handlers, job.tool) ? handlers[job.tool] : null;
  need(h, "job type not supported by this worker");
  need(ctx.policy.allowedJobTypes.includes(job.tool), "job type not allowed by the PC owner");
  const ac = new AbortController();
  const progress = { at: 0 }; // time of the last streamed token (0 = none yet)
  const limit = Math.min(3600, Number(job.timeLimitSec) || 120) * 1000;
  const t = setTimeout(() => ac.abort(), limit);
  // A cluster front that loses a shard mid-job hangs instead of failing: watch it and abort fast (nothing is committed).
  let stopWatch = null;
  const lm = ctx.config && ctx.config.backends && ctx.config.backends.lmstudio;
  const cl = job.tool === "llm_chat" ? CL.clusterConfig(lm) : null;
  if (cl && lm.enabled) stopWatch = CL.watch({ base: checkUrl(lm.url, ctx.config), headers: lmAuth(lm), cfg: cl, progress, onLost: (why) => ac.abort(Error(why)) });
  try {
    return await h(job.args || {}, { ...ctx, signal: ac.signal, timeLimitSec: limit / 1000, deadlineAt: Date.now() + limit, progress });
  } finally {
    clearTimeout(t);
    if (stopWatch) stopWatch();
  }
}

module.exports = { publicUsage, readChatChoice, runJob, handlers, redactBackendDetail, cpuTask, defaultLlmMaxTokens, llmRetryBudget, timeBudgetTokens, estimateLlmFit, preflightLlm, promptFit };
