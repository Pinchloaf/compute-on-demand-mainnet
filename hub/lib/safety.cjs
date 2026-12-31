"use strict";
// Argument validation, pricing, content filtering and result checks for hub jobs.
const crypto = require("node:crypto");
const path = require("node:path");
const zlib = require("node:zlib");

function bad(msg, status = 400) {
  return Object.assign(new Error(msg), { status });
}
function int(v, min, max, dflt) {
  if (v == null || v === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`Expected a number, got ${JSON.stringify(v)}`);
  return Math.max(min, Math.min(max, Math.round(n)));
}
function str(v, max, name, required = false) {
  if (v == null || v === "") {
    if (required) throw bad(`${name} is required`);
    return "";
  }
  if (typeof v !== "string") throw bad(`${name} must be a string`);
  if (v.length > max) throw bad(`${name} is longer than ${max} characters`);
  return v;
}
function b64(v, maxBytes, name) {
  if (typeof v !== "string" || !v) throw bad(`${name} (base64) is required`);
  const s = v.replace(/^data:[^;]+;base64,/, "");
  if (!/^[A-Za-z0-9+/=\s]+$/.test(s)) throw bad(`${name} is not base64`);
  const bytes = Math.floor((s.replace(/\s/g, "").length * 3) / 4);
  if (bytes > maxBytes) throw bad(`${name} is larger than ${maxBytes} bytes`, 413);
  return s.replace(/\s/g, "");
}
function round64(n) {
  return Math.max(256, Math.round(n / 64) * 64);
}

const CPU_TASKS = Object.freeze(["sha256", "text_stats", "json_canonicalize"]);
const DEFAULT_LLM_MAX_TOKENS = 2048; // when the buyer omits max_tokens (thinking models often need >= 1024)

// Local models often send llm_chat args as `message` (string/object/array), a bare
// prompt string, or `messages` as a string / JSON string. Coerce to messages[].

function isLlmV11(a = {}) {
  if (!a || typeof a !== "object") return false;
  if (a.llm_proto === "1.1") return true;
  if (a.tools != null || a.tool_choice != null || a.response_format != null || a.parallel_tool_calls != null || a.stop != null || a.top_p != null || a.seed != null) return true;
  if (Array.isArray(a.messages)) {
    for (const m of a.messages) {
      if (!m || typeof m !== "object") continue;
      if (m.role === "tool" || m.role === "developer" || m.tool_calls != null || m.tool_call_id != null || Array.isArray(m.content) || m.content === null) return true;
    }
  }
  return false;
}

function flattenContentParts(raw) {
  if (typeof raw === "string") return raw;
  if (raw == null) return "";
  if (Array.isArray(raw)) {
    const parts = [];
    for (const p of raw) {
      if (typeof p === "string") { parts.push(p); continue; }
      if (p && typeof p === "object" && p.type === "text" && typeof p.text === "string") { parts.push(p.text); continue; }
      throw bad("Only text content parts are supported in llm_chat messages");
    }
    return parts.join("");
  }
  throw bad("message content must be a string or array of text parts");
}

function normalizeToolCalls(raw, { required = true } = {}) {
  if (raw == null) {
    if (required) throw bad("tool_calls must be a non-empty array");
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) throw bad("tool_calls must be a non-empty array");
  if (raw.length > 64) throw bad("At most 64 tool_calls per message");
  return raw.map((tc, i) => {
    if (!tc || typeof tc !== "object" || Array.isArray(tc)) throw bad("Invalid tool_call entry");
    const type = tc.type == null ? "function" : tc.type;
    if (type !== "function") throw bad("tool_call type must be 'function'");
    const fn = tc.function;
    if (!fn || typeof fn !== "object" || Array.isArray(fn)) throw bad("tool_call.function is required");
    const name = str(fn.name, 128, "tool_call.function.name", true);
    let argsStr;
    if (typeof fn.arguments === "string") argsStr = fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") argsStr = JSON.stringify(fn.arguments);
    else if (fn.arguments == null) argsStr = "{}";
    else throw bad("tool_call.function.arguments must be a string or object");
    if (argsStr.length > 100000) throw bad("tool_call.function.arguments too long", 413);
    const id = typeof tc.id === "string" && tc.id.length > 0 ? str(tc.id, 128, "tool_call.id") : "call_" + i;
    return { id, type: "function", function: { name, arguments: argsStr } };
  });
}

function validateToolCalls(tc) {
  if (!Array.isArray(tc) || tc.length === 0 || tc.length > 64) return false;
  for (const item of tc) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    if (item.type !== "function") return false;
    if (typeof item.id !== "string" || !item.id || item.id.length > 128) return false;
    const fn = item.function;
    if (!fn || typeof fn !== "object" || Array.isArray(fn)) return false;
    if (typeof fn.name !== "string" || !fn.name || fn.name.length > 128) return false;
    if (typeof fn.arguments !== "string" || fn.arguments.length > 100000) return false;
  }
  return true;
}

function hasLlmContent(result) {
  if (!result || typeof result !== "object" || result.type !== "text") return false;
  if (typeof result.text === "string" && result.text.trim().length > 0) return true;
  if (validateToolCalls(result.tool_calls)) return true;
  return false;
}

function normalizeTools(raw) {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw bad("tools must be an array");
  if (raw.length === 0) return undefined;
  if (raw.length > 128) throw bad("At most 128 tools");
  const out = raw.map((t) => {
    if (!t || typeof t !== "object" || Array.isArray(t)) throw bad("Invalid tool entry");
    if (t.type !== "function") throw bad("tool.type must be 'function'");
    const fn = t.function;
    if (!fn || typeof fn !== "object" || Array.isArray(fn)) throw bad("tool.function is required");
    const name = str(fn.name, 128, "tool.function.name", true);
    const f = { name };
    if (fn.description != null && fn.description !== "") f.description = str(fn.description, 4000, "tool.function.description");
    if (fn.parameters != null) {
      if (typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) throw bad("tool.function.parameters must be an object");
      f.parameters = fn.parameters;
    }
    if (typeof fn.strict === "boolean") f.strict = fn.strict;
    return { type: "function", function: f };
  });
  const totalJson = JSON.stringify(out);
  if (totalJson.length > 200000) throw bad("tools definitions too large", 413);
  return out;
}

function normalizeToolChoice(raw) {
  if (raw == null) return undefined;
  if (typeof raw === "string") {
    if (!["auto", "none", "required"].includes(raw)) throw bad("tool_choice must be 'auto', 'none', 'required', or a function object");
    return raw;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.type !== "function" || !raw.function || typeof raw.function !== "object") throw bad("tool_choice object must have { type: 'function', function: { name } }");
    return { type: "function", function: { name: str(raw.function.name, 128, "tool_choice.function.name", true) } };
  }
  throw bad("Invalid tool_choice");
}

function normalizeResponseFormat(raw) {
  if (raw == null) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("response_format must be an object");
  if (raw.type === "text" || raw.type === "json_object") return { type: raw.type };
  if (raw.type === "json_schema") {
    const js = raw.json_schema;
    if (!js || typeof js !== "object" || Array.isArray(js)) throw bad("response_format.json_schema is required");
    const out = { name: str(js.name, 128, "response_format.json_schema.name", true) };
    if (js.description != null && js.description !== "") out.description = str(js.description, 1000, "response_format.json_schema.description");
    if (js.schema != null) {
      if (typeof js.schema !== "object" || Array.isArray(js.schema)) throw bad("response_format.json_schema.schema must be an object");
      if (JSON.stringify(js.schema).length > 100000) throw bad("response_format.json_schema.schema too large", 413);
      out.schema = js.schema;
    }
    if (typeof js.strict === "boolean") out.strict = js.strict;
    return { type: "json_schema", json_schema: out };
  }
  throw bad("response_format.type must be 'text', 'json_object', or 'json_schema'");
}

function coerceLlmChatMessages(a = {}) {
  if (isLlmV11(a) && Array.isArray(a.messages) && a.messages.length) return a.messages;
  const fromValue = (v) => {
    if (v == null || v === "") return null;
    if (typeof v === "string") {
      const s = v.trim();
      if ((s.startsWith("[") || s.startsWith("{")) && s.length <= 400000) {
        try {
          const fromJson = fromValue(JSON.parse(s));
          if (fromJson && fromJson.length) return fromJson;
        } catch {
          /* plain prompt */
        }
      }
      return s ? [{ role: "user", content: v }] : null;
    }
    if (Array.isArray(v)) {
      const out = [];
      for (const m of v) {
        if (typeof m === "string") {
          if (m) out.push({ role: "user", content: m });
          continue;
        }
        if (m && typeof m === "object") {
          const role = ["system", "user", "assistant"].includes(m.role) ? m.role : "user";
          const content = typeof m.content === "string" ? m.content : null;
          if (content) out.push({ role, content });
        }
      }
      return out.length ? out : null;
    }
    if (typeof v === "object") {
      const role = ["system", "user", "assistant"].includes(v.role) ? v.role : "user";
      const content = typeof v.content === "string" ? v.content : typeof v.text === "string" ? v.text : null;
      return content ? [{ role, content }] : null;
    }
    return null;
  };
  for (const key of ["messages", "message"]) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    const out = fromValue(a[key]);
    if (out && out.length) return out;
  }
  for (const key of ["prompt", "input", "text", "content"]) {
    if (typeof a[key] === "string" && a[key]) {
      const out = fromValue(a[key]);
      if (out && out.length) return out;
    }
  }
  return null;
}


// Returns normalized args. Unknown fields are dropped so nothing unexpected reaches a worker.
function normalizeArgs(tool, args = {}, pricing, { free = false } = {}) {
  const L = pricing.limits;
  const F = pricing.freeTier || {};
  const a = args || {};
  switch (tool) {
    case "generate_image": {
      const maxSide = free ? F.maxImageSide || 512 : 1536;
      const out = {
        prompt: str(a.prompt, 2000, "prompt", true),
        negative_prompt: str(a.negative_prompt, 1000, "negative_prompt"),
        width: round64(int(a.width, 256, maxSide, free ? 512 : 1024)),
        height: round64(int(a.height, 256, maxSide, free ? 512 : 1024)),
        steps: int(a.steps, 1, free ? F.maxSteps || 20 : 50, free ? 20 : 25),
        seed: int(a.seed, 0, 2 ** 31 - 1, crypto.randomInt(0, 2 ** 31 - 1)),
        model: str(a.model, 200, "model"),
      };
      out.width = Math.min(out.width, maxSide);
      out.height = Math.min(out.height, maxSide);
      return out;
    }
    case "upscale_image": {
      // R1-10: every format is sized from its header (a JPEG / WebP used to skip the limit and be priced as 1 MP: a
      // decompression bomb of 30000x30000 px for a cent). Formats we cannot size are refused.
      const image_base64 = b64(a.image_base64, L.maxInputBytes, "image_base64");
      const info = imageInfo(Buffer.from(image_base64.slice(0, 87384), "base64"));
      if (!info) throw bad("image_base64 must be a PNG, JPEG, WebP, GIF or BMP image");
      if (info.width > 2048 || info.height > 2048) throw bad("upscale input must be at most 2048px per side", 413);
      const input_megapixels = (info.width * info.height) / 1e6;
      return { image_base64, scale: [2, 4].includes(Number(a.scale)) ? Number(a.scale) : 2, input_megapixels };
    }
    case "remove_background": {
      const image_base64 = b64(a.image_base64, L.maxInputBytes, "image_base64");
      const info = imageInfo(Buffer.from(image_base64.slice(0, 87384), "base64"));
      if (!info) throw bad("image_base64 must be a PNG, JPEG, WebP, GIF or BMP image");
      if (info.width > 4096 || info.height > 4096 || info.width * info.height > 16.8e6) throw bad("remove_background input must be at most 4096px per side and 16.8 MP", 413);
      return { image_base64 };
    }
    case "llm_chat": {
      const v11 = isLlmV11(a);
      const src = v11 ? a.messages : (coerceLlmChatMessages(a) || a.messages);
      if (!Array.isArray(src) || !src.length) throw bad("messages must be a non-empty array of {role, content}");
      const maxMsgs = v11 ? 400 : 100;
      if (src.length > maxMsgs) throw bad(`At most ${maxMsgs} messages`);
      let total = 0;
      const messages = src.map((m) => {
        if (!v11) {
          const role = ["system", "user", "assistant"].includes(m && m.role) ? m.role : null;
          if (!role) throw bad("message role must be system, user or assistant");
          const content = str(m.content, 200000, "message content", true);
          total += content.length;
          return { role, content };
        }
        if (!m || typeof m !== "object" || Array.isArray(m)) throw bad("Invalid message entry");
        const rawRole = m.role === "developer" ? "system" : m.role;
        const role = ["system", "user", "assistant", "tool"].includes(rawRole) ? rawRole : null;
        if (!role) throw bad("message role must be system, developer, user, assistant or tool");
        if (role === "tool") {
          const tool_call_id = str(m.tool_call_id, 128, "tool_call_id", true);
          const content = flattenContentParts(m.content);
          if (content.length > 200000) throw bad("message content is longer than 200000 characters");
          total += content.length + tool_call_id.length;
          const outMsg = { role: "tool", tool_call_id, content };
          if (typeof m.name === "string" && m.name) outMsg.name = str(m.name, 128, "message name");
          return outMsg;
        }
        if (role === "assistant" && m.tool_calls != null) {
          const tool_calls = normalizeToolCalls(m.tool_calls, { required: true });
          const content = flattenContentParts(m.content);
          if (content.length > 200000) throw bad("message content is longer than 200000 characters");
          total += content.length + JSON.stringify(tool_calls).length;
          return { role: "assistant", content, tool_calls };
        }
        const content = flattenContentParts(m.content);
        if (!content) throw bad("message content is required");
        if (content.length > 200000) throw bad("message content is longer than 200000 characters");
        total += content.length;
        return { role, content };
      });
      const out = {
        messages,
        model: str(a.model, 200, "model"),
        max_tokens: int(a.max_tokens, 1, free ? F.maxTokens || 256 : 4096, free ? 256 : DEFAULT_LLM_MAX_TOKENS),
        temperature: Math.max(0, Math.min(2, Number.isFinite(Number(a.temperature)) ? Number(a.temperature) : 0.7)),
      };
      if (v11) {
        out.llm_proto = "1.1";
        const tools = normalizeTools(a.tools);
        if (tools) { out.tools = tools; total += JSON.stringify(tools).length; }
        const tool_choice = normalizeToolChoice(a.tool_choice);
        if (tool_choice !== undefined) out.tool_choice = tool_choice;
        if (typeof a.parallel_tool_calls === "boolean") out.parallel_tool_calls = a.parallel_tool_calls;
        const response_format = normalizeResponseFormat(a.response_format);
        if (response_format) out.response_format = response_format;
        if (a.stop != null) {
          if (typeof a.stop === "string") {
            if (!a.stop || a.stop.length > 100) throw bad("stop string must be 1..100 characters");
            out.stop = a.stop;
          } else if (Array.isArray(a.stop)) {
            if (a.stop.length > 4) throw bad("At most 4 stop sequences");
            const stops = a.stop.map((s) => str(s, 100, "stop", true));
            if (stops.length) out.stop = stops;
          } else throw bad("stop must be a string or array of strings");
        }
        if (a.top_p != null && a.top_p !== "") {
          const tp = Number(a.top_p);
          if (!Number.isFinite(tp) || tp <= 0 || tp > 1) throw bad("top_p must be in (0, 1]");
          out.top_p = tp;
        }
        if (a.seed != null && a.seed !== "") {
          const sd = Number(a.seed);
          if (!Number.isInteger(sd)) throw bad("seed must be an integer");
          out.seed = sd;
        }
      }
      if (total > 400000) throw bad("Conversation too long", 413);
      return out;
    }
    case "transcribe_audio": {
      const audio_base64 = b64(a.audio_base64, L.maxInputBytes, "audio_base64");
      const duration_seconds = int(a.duration_seconds, 1, free ? F.maxAudioSeconds || 60 : 3600, 60);
      // R1-11: the price is per declared second, so the audio may not be longer than that: exact for WAV, otherwise at most
      // 40 KB per paid second (320 kbps; lower-bitrate formats are additionally bounded by the worker's time limit).
      const min = audioMinSeconds(Buffer.from(audio_base64, "base64"));
      if (min > duration_seconds * 1.05 + 1) throw bad(`audio is about ${Math.ceil(min)} s long but duration_seconds is ${duration_seconds}: pay for the real length`, 413);
      return { audio_base64, duration_seconds, language: str(a.language, 10, "language"), model: str(a.model, 200, "model") };
    }
    case "run_cpu_task": {
      if (!CPU_TASKS.includes(a.task)) throw bad(`task must be one of ${CPU_TASKS.join(", ")}`);
      // Worker accepts a blank string; missing / non-string input is still refused.
      if (a.input == null) throw bad("input is required");
      if (typeof a.input !== "string") throw bad("input must be a string");
      if (a.input.length > 1000000) throw bad("input is longer than 1000000 characters");
      return { task: a.task, input: a.input };
    }
    default:
      throw bad("Unknown tool", 404);
  }
}

// True when explicitly requested parameters go beyond the free tier. Anonymous calls that
// exceed it get a 402 (pay) instead of being silently shrunk.
function exceedsFree(tool, a = {}, pricing) {
  const F = pricing.freeTier || {};
  const over = (v, max) => v != null && v !== "" && Number(v) > max;
  if (!(F.tools || []).includes(tool)) return true;
  if (tool === "generate_image") return over(a.width, F.maxImageSide) || over(a.height, F.maxImageSide) || over(a.steps, F.maxSteps);
  if (tool === "llm_chat") return over(a.max_tokens, F.maxTokens);
  if (tool === "transcribe_audio") return over(a.duration_seconds, F.maxAudioSeconds);
  return false;
}

function llmInputChars(args = {}) {
  if (args.input_chars != null && Number.isFinite(Number(args.input_chars))) {
    return Math.min(400000, Math.max(0, Math.floor(Number(args.input_chars))));
  }
  if (!Array.isArray(args.messages)) return 0;
  let chars = 0;
  for (const m of args.messages) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.content === "string") chars += m.content.length;
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
  }
  if (Array.isArray(args.tools)) chars += JSON.stringify(args.tools).length;
  return Math.min(400000, chars);
}

function priceUsd(pricing, tool, args = {}) {
  const t = pricing.tools[tool];
  if (!t) throw bad("Unknown tool", 404);
  let usd = Number(t.usd) || 0;
  if (tool === "generate_image") usd += Number(t.usdPerMegapixelStep || 0) * ((args.width * args.height) / 1e6) * args.steps;
  if (tool === "upscale_image") usd += Number(t.usdPerOutputMegapixel || 0) * args.input_megapixels * args.scale * args.scale;
  if (tool === "llm_chat") {
    usd += Number(t.usdPer1kTokens || 0) * ((Number(args.max_tokens) || 0) / 1000);
    const inChars = llmInputChars(args);
    if (inChars > 0) usd += Number(t.usdPer1kInputTokens || 0) * (inChars / 4000);
  }
  if (tool === "transcribe_audio") usd += Number(t.usdPerMinute || 0) * (args.duration_seconds / 60);
  if (t.usdMax != null) usd = Math.min(usd, Number(t.usdMax));
  return Math.round(usd * 1e6) / 1e6;
}

// ---- Content filter hook ----------------------------------------------------
// Default: a small blocklist for clearly prohibited requests. Replace or extend by
// pointing COD_CONTENT_FILTER_MODULE at a module that exports
//   async function check({ tool, args }) -> { ok: boolean, reason?: string }
// (e.g. a call to a moderation API). Runs before payment is taken.
const DEFAULT_BLOCK = [
  /\b(child|minor|underage|preteen|loli|shota)\b[\s\S]{0,40}\b(nude|naked|sex|sexual|explicit|porn)/i,
  /\b(nude|naked|sex|sexual|explicit|porn)\b[\s\S]{0,40}\b(child|minor|underage|preteen|loli|shota)\b/i,
  /\bcsam\b/i,
  /\b(make|build|synthes[iy]ze)\b[\s\S]{0,30}\b(nerve agent|sarin|vx gas|bioweapon|pipe bomb)\b/i,
];
function textOf(tool, args) {
  if (tool === "generate_image") return `${args.prompt}\n${args.negative_prompt || ""}`;
  if (tool === "llm_chat") {
    const parts = (args.messages || []).map((m) => [m.content || "", ...(Array.isArray(m.tool_calls) ? m.tool_calls.map((tc) => tc.function && tc.function.arguments || "") : [])].join("\n"));
    if (Array.isArray(args.tools)) parts.push(JSON.stringify(args.tools));
    return parts.join("\n");
  }
  if (tool === "run_cpu_task") return "";
  return "";
}
function makeContentFilter(env = process.env) {
  const mod = env.COD_CONTENT_FILTER_MODULE;
  const custom = mod ? require(path.resolve(mod)) : null;
  return async function check({ tool, args }) {
    const text = textOf(tool, args);
    for (const re of DEFAULT_BLOCK) if (re.test(text)) return { ok: false, reason: "Request blocked by the content policy" };
    if (custom) {
      const r = await (custom.check || custom)({ tool, args });
      if (!r || r.ok !== true) return { ok: false, reason: (r && r.reason) || "Request blocked by the content policy" };
    }
    return { ok: true };
  };
}

// ---- Result checks ------------------------------------------------------------
/** Width / height from an image header (PNG, JPEG, WebP, GIF, BMP), or null when the format is not recognised. */
function imageInfo(buf) {
  if (!buf || buf.length < 26) return null;
  const png = pngInfo(buf);
  if (png) return png;
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 < buf.length; ) {
      if (buf[i] !== 0xff) return null;
      const m = buf[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      if (m === 0xd9 || m === 0xda) return null;
      i += 2 + len;
    }
    return null;
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const k = buf.toString("ascii", 12, 16);
    if (k === "VP8X" && buf.length >= 30) return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    if (k === "VP8L" && buf.length >= 25) { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
    if (k === "VP8 " && buf.length >= 30) return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (buf.toString("ascii", 0, 3) === "GIF") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.toString("ascii", 0, 2) === "BM") return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) };
  return null;
}
/** Lower bound on an audio file's length in seconds: exact for PCM WAV, else size / 40 KB (320 kbps). */
function audioMinSeconds(buf) {
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
    let i = 12, fmt = null, dataBytes = 0, sawData = false;
    while (i + 8 <= buf.length) {
      const id = buf.toString("ascii", i, i + 4), len = buf.readUInt32LE(i + 4);
      const start = i + 8;
      if (start > buf.length) break;
      const avail = Math.min(len, buf.length - start);
      if (id === "fmt " && avail >= 16) {
        fmt = {
          audioFormat: buf.readUInt16LE(start),
          channels: buf.readUInt16LE(start + 2),
          sampleRate: buf.readUInt32LE(start + 4),
          byteRate: buf.readUInt32LE(start + 8),
          blockAlign: buf.readUInt16LE(start + 12),
          bitsPerSample: buf.readUInt16LE(start + 14),
        };
        // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the SubFormat GUID.
        if (fmt.audioFormat === 0xfffe && avail >= 40) fmt.audioFormat = buf.readUInt16LE(start + 24);
      }
      if (id === "data") {
        dataBytes = avail;
        sawData = true;
        break;
      }
      const step = 8 + len + (len & 1);
      if (step < 8) break;
      i += step;
    }
    if (fmt && sawData && fmt.sampleRate > 0 && fmt.channels > 0) {
      const pcm = fmt.audioFormat === 1 || fmt.audioFormat === 3; // PCM or IEEE float
      const bytesPerSample = fmt.bitsPerSample / 8;
      const derivedAlign = Number.isInteger(bytesPerSample) && bytesPerSample > 0 ? fmt.channels * bytesPerSample : 0;
      if (pcm && derivedAlign > 0) {
        // BUG-070: duration is data size / (sampleRate * frame size). The header byteRate is attacker-controlled
        // and is ignored; a larger blockAlign only lengthens the measured duration (fail closed on underpayment).
        const frame = Math.max(fmt.blockAlign || 0, derivedAlign);
        return dataBytes / (fmt.sampleRate * frame);
      }
      // Compressed WAV: an inflated byteRate must not shrink the billed length below the opaque-format floor.
      const byHeader = fmt.byteRate > 0 ? dataBytes / fmt.byteRate : 0;
      return Math.max(byHeader, dataBytes / 40000, buf.length / 40000);
    }
  }
  return buf.length / 40000;
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Header-only PNG info for sizing an input (imageInfo may only see a prefix of a large file). */
function pngInfo(buf) {
  if (!buf || buf.length < 33) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIG)) return null;
  if (buf.readUInt32BE(8) !== 13 || buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  if (!width || !height) return null;
  return { width, height, colorType: buf[25] };
}
/** Full PNG result check: signature, IHDR, chunk CRCs, at least one IDAT, IEND, no trailing bytes. */
function pngComplete(buf) {
  const header = pngInfo(buf);
  if (!header) return null;
  let off = 8, sawIHDR = false, sawIDAT = false, sawIEND = false, idatClosed = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len > buf.length - off - 12) return null;
    const type = buf.toString("ascii", off + 4, off + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    const crcGot = buf.readUInt32BE(off + 8 + len);
    const crcExp = zlib.crc32(buf.subarray(off + 4, off + 8 + len)) >>> 0;
    if (crcGot !== crcExp) return null;
    if (!sawIHDR) {
      if (type !== "IHDR" || len !== 13) return null;
      sawIHDR = true;
    } else if (type === "IHDR") return null;
    if (type === "IDAT") {
      if (idatClosed) return null;
      sawIDAT = true;
    } else if (sawIDAT && type !== "IEND") {
      idatClosed = true;
    }
    off += 12 + len;
    if (type === "IEND") {
      if (len !== 0 || !sawIDAT) return null;
      sawIEND = true;
      break;
    }
  }
  if (!sawIHDR || !sawIDAT || !sawIEND || off !== buf.length) return null;
  return header;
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
  throw bad("unknown cpu task");
}
// Returns { ok, reason, hard } where hard=true means "provider returned something wrong"
// (reputation penalty) rather than a transient failure.
function validateResult(tool, args, result, pricing) {
  if (!result || typeof result !== "object") return { ok: false, hard: true, reason: "empty result" };
  const size = Buffer.byteLength(JSON.stringify(result));
  if (size > pricing.limits.maxResultBytes) return { ok: false, hard: true, reason: "result too large" };
  if (["generate_image", "upscale_image", "remove_background"].includes(tool)) {
    if (result.type !== "image" || result.mime !== "image/png") return { ok: false, hard: true, reason: "expected a PNG image" };
    const info = pngComplete(Buffer.from(result.base64 || "", "base64"));
    if (!info) return { ok: false, hard: true, reason: "not a valid PNG" };
    if (tool === "generate_image" && (info.width !== args.width || info.height !== args.height))
      return { ok: false, hard: true, reason: `wrong size ${info.width}x${info.height}, expected ${args.width}x${args.height}` };
    if (tool === "remove_background" && info.colorType !== 6) return { ok: false, hard: true, reason: "expected an RGBA PNG with transparency" };
    return { ok: true, info };
  }
  if (tool === "llm_chat" || tool === "transcribe_audio") {
    if (result.type !== "text" || typeof result.text !== "string") return { ok: false, hard: true, reason: "expected text" };
    if (tool === "llm_chat" && result.tool_calls !== undefined && !validateToolCalls(result.tool_calls)) {
      return { ok: false, hard: true, reason: "invalid tool_calls shape" };
    }
    return { ok: true };
  }
  if (tool === "run_cpu_task") {
    // Deterministic, so the hub recomputes it: every CPU job is fully verified.
    const expect = cpuTask(args.task, args.input);
    if (result.type !== "json" || JSON.stringify(result.value) !== JSON.stringify(expect)) return { ok: false, hard: true, reason: "cpu result mismatch" };
    return { ok: true };
  }
  return { ok: false, hard: true, reason: "unknown tool" };
}

module.exports = { normalizeArgs, coerceLlmChatMessages, isLlmV11, normalizeToolCalls, validateToolCalls, hasLlmContent, exceedsFree, priceUsd, llmInputChars, makeContentFilter, validateResult, pngInfo, imageInfo, audioMinSeconds, cpuTask, CPU_TASKS, DEFAULT_LLM_MAX_TOKENS, bad };
