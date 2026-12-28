"use strict";
// Argument validation, pricing, content filtering and result checks for hub jobs.
const crypto = require("node:crypto");
const path = require("node:path");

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
function coerceLlmChatMessages(a = {}) {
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
      const src = coerceLlmChatMessages(a) || a.messages;
      if (!Array.isArray(src) || !src.length) throw bad("messages must be a non-empty array of {role, content}");
      if (src.length > 100) throw bad("At most 100 messages");
      let total = 0;
      const messages = src.map((m) => {
        const role = ["system", "user", "assistant"].includes(m && m.role) ? m.role : null;
        if (!role) throw bad("message role must be system, user or assistant");
        const content = str(m.content, 200000, "message content", true);
        total += content.length;
        return { role, content };
      });
      if (total > 400000) throw bad("Conversation too long", 413);
      return {
        messages,
        model: str(a.model, 200, "model"),
        max_tokens: int(a.max_tokens, 1, free ? F.maxTokens || 256 : 4096, free ? 256 : DEFAULT_LLM_MAX_TOKENS),
        temperature: Math.max(0, Math.min(2, Number.isFinite(Number(a.temperature)) ? Number(a.temperature) : 0.7)),
      };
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
      return { task: a.task, input: str(a.input, 1000000, "input", true) };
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

function priceUsd(pricing, tool, args = {}) {
  const t = pricing.tools[tool];
  if (!t) throw bad("Unknown tool", 404);
  let usd = Number(t.usd) || 0;
  if (tool === "generate_image") usd += Number(t.usdPerMegapixelStep || 0) * ((args.width * args.height) / 1e6) * args.steps;
  if (tool === "upscale_image") usd += Number(t.usdPerOutputMegapixel || 0) * args.input_megapixels * args.scale * args.scale;
  if (tool === "llm_chat") usd += Number(t.usdPer1kTokens || 0) * (args.max_tokens / 1000);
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
  if (tool === "llm_chat") return args.messages.map((m) => m.content).join("\n");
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
  if (buf.length >= 44 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WAVE") {
    let i = 12, rate = 0;
    while (i + 8 <= buf.length) {
      const id = buf.toString("ascii", i, i + 4), len = buf.readUInt32LE(i + 4);
      if (id === "fmt " && i + 16 <= buf.length) rate = buf.readUInt32LE(i + 16);
      if (id === "data" && rate > 0) return Math.min(len, buf.length - i - 8) / rate;
      i += 8 + len + (len & 1);
    }
  }
  return buf.length / 40000;
}
function pngInfo(buf) {
  if (!buf || buf.length < 33) return null;
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] };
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
    const info = pngInfo(Buffer.from(result.base64 || "", "base64"));
    if (!info) return { ok: false, hard: true, reason: "not a valid PNG" };
    if (tool === "generate_image" && (info.width !== args.width || info.height !== args.height))
      return { ok: false, hard: true, reason: `wrong size ${info.width}x${info.height}, expected ${args.width}x${args.height}` };
    if (tool === "remove_background" && info.colorType !== 6) return { ok: false, hard: true, reason: "expected an RGBA PNG with transparency" };
    return { ok: true, info };
  }
  if (tool === "llm_chat" || tool === "transcribe_audio") {
    if (result.type !== "text" || typeof result.text !== "string") return { ok: false, hard: true, reason: "expected text" };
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

module.exports = { normalizeArgs, coerceLlmChatMessages, exceedsFree, priceUsd, makeContentFilter, validateResult, pngInfo, imageInfo, audioMinSeconds, cpuTask, CPU_TASKS, DEFAULT_LLM_MAX_TOKENS, bad };
