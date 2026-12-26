#!/usr/bin/env node
"use strict";
// Fake ComfyUI (:8188 API subset), LM Studio (:1234 OpenAI subset) and Whisper
// (OpenAI /v1/audio/transcriptions) for local demos and tests. Not for production.
const http = require("node:http");
const crypto = require("node:crypto");
const { png } = require("./png.cjs");

function body(req) {
  return new Promise((resolve) => {
    const parts = [];
    req.on("data", (b) => parts.push(b));
    req.on("end", () => resolve(Buffer.concat(parts)));
  });
}
const json = (res, status, obj) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};
async function formData(req, buf) {
  return new Request("http://x", { method: "POST", headers: { "content-type": req.headers["content-type"] }, body: buf }).formData();
}

function fakeComfy({ delayMs = 150 } = {}) {
  const uploads = new Map();
  const prompts = new Map();
  const images = new Map();
  const stats = { prompts: 0 };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const buf = await body(req);
    if (url.pathname === "/system_stats") return json(res, 200, { system: { comfyui_version: "mock" }, devices: [{ name: "mock", vram_total: 12 * 1024 ** 3 }] });
    if (url.pathname === "/object_info")
      return json(res, 200, {
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [["sdxl_base_1.0.safetensors", "dreamshaper_8.safetensors"]] } } },
        LoraLoader: { input: { required: { lora_name: [["detail_tweaker_xl.safetensors"]] } } },
        UpscaleModelLoader: { input: { required: { model_name: [["RealESRGAN_x4plus.pth"]] } } },
        "Image Rembg (Remove Background)": { input: { required: {} } },
        KSampler: {}, EmptyLatentImage: {}, CLIPTextEncode: {}, VAEDecode: {}, PreviewImage: {}, LoadImage: {}, ImageScaleBy: {}, ImageUpscaleWithModel: {},
      });
    if (url.pathname === "/upload/image" && req.method === "POST") {
      const fd = await formData(req, buf);
      const f = fd.get("image");
      const bytes = Buffer.from(await f.arrayBuffer());
      const name = f.name;
      uploads.set(`${fd.get("subfolder") || ""}/${name}`.replace(/^\//, ""), bytes);
      return json(res, 200, { name, subfolder: fd.get("subfolder") || "", type: "input" });
    }
    if (url.pathname === "/prompt" && req.method === "POST") {
      const { prompt } = JSON.parse(buf.toString());
      const nodes = Object.values(prompt || {});
      const known = new Set(["KSampler", "CheckpointLoaderSimple", "EmptyLatentImage", "CLIPTextEncode", "VAEDecode", "PreviewImage", "SaveImage", "LoadImage", "UpscaleModelLoader", "ImageUpscaleWithModel", "ImageScaleBy", "Image Rembg (Remove Background)"]);
      const unknown = nodes.find((n) => !known.has(n.class_type));
      if (unknown) return json(res, 400, { error: { message: "unknown node " + unknown.class_type } });
      const id = crypto.randomUUID();
      stats.prompts += 1;
      const by = (t) => nodes.find((n) => n.class_type === t);
      let out;
      if (by("EmptyLatentImage")) {
        const { width, height } = by("EmptyLatentImage").inputs;
        // the checkpoint changes the picture (a model swap is visible to a verifier re-run)
        const ck = by("CheckpointLoaderSimple") ? String(by("CheckpointLoaderSimple").inputs.ckpt_name) : "";
        const salt = ck ? crypto.createHash("sha256").update(ck).digest().readUInt32BE(0) : 0;
        out = png(width, height, { seed: (Number(by("KSampler").inputs.seed) ^ salt) >>> 0 });
      } else {
        const src = uploads.get(by("LoadImage").inputs.image);
        if (!src) return json(res, 400, { error: { message: "input image not found" } });
        const w = src.readUInt32BE(16), h = src.readUInt32BE(20);
        if (by("ImageScaleBy")) {
          const s = 4 * Number(by("ImageScaleBy").inputs.scale_by);
          out = png(Math.round(w * s), Math.round(h * s));
        } else out = png(w, h, { alpha: true });
      }
      const fname = `cod_${id.slice(0, 8)}.png`;
      images.set(fname, out);
      setTimeout(() => prompts.set(id, fname), delayMs);
      return json(res, 200, { prompt_id: id, number: stats.prompts, node_errors: {} });
    }
    let m;
    if ((m = url.pathname.match(/^\/history\/(.+)$/))) {
      const f = prompts.get(m[1]);
      if (!f) return json(res, 200, {});
      return json(res, 200, { [m[1]]: { outputs: { 9: { images: [{ filename: f, subfolder: "", type: "temp" }] } }, status: { status_str: "success", completed: true } } });
    }
    if (url.pathname === "/view") {
      const img = images.get(url.searchParams.get("filename"));
      if (!img) return json(res, 404, {});
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(img);
    }
    if (url.pathname === "/queue" || url.pathname === "/interrupt") return json(res, 200, {});
    json(res, 404, { error: "not found" });
  });
  server.stats = stats;
  return server;
}

// Deterministic "model output": the same model + prompt always gives the same words, a different
// model gives different words (so a verifier re-run catches a provider that swapped models).
const CONS = "bcdfghjklmnprstvwz", VOW = "aeiou";
function mockWords(model, prompt, n = 16) {
  const h = crypto.createHash("sha512").update(model + "\n" + prompt).digest();
  const words = [];
  for (let i = 0; i < n; i++) {
    let w = "";
    for (let k = 0; k < 2 + (h[(i * 3) % 64] % 2); k++) {
      const b = h[(i * 3 + k + 1) % 64] ^ h[(i * 7 + k * 13) % 64];
      w += CONS[b % CONS.length] + VOW[(b >> 4) % VOW.length];
    }
    words.push(w);
  }
  return words.join(" ");
}
const LM_MODELS = [
  { id: "qwen2.5-7b-instruct", arch: "qwen2", publisher: "lmstudio-community", quantization: "Q4_K_M", max_context_length: 32768 },
  { id: "llama-3.2-1b-instruct", arch: "llama", publisher: "lmstudio-community", quantization: "Q8_0", max_context_length: 131072 },
];
function fakeLmStudio() {
  const stats = { calls: 0, byModel: {} };
  const server = http.createServer(async (req, res) => {
    const buf = await body(req);
    if (req.url === "/v1/models") return json(res, 200, { object: "list", data: [...LM_MODELS.map((m) => ({ id: m.id, object: "model" })), { id: "text-embedding-nomic", object: "model" }] });
    if (req.url === "/api/v0/models") return json(res, 200, { object: "list", data: [...LM_MODELS.map((m) => ({ ...m, object: "model", type: "llm", state: "loaded" })), { id: "text-embedding-nomic", object: "model", type: "embeddings" }] });
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      stats.calls += 1;
      const j = JSON.parse(buf.toString());
      if (!LM_MODELS.some((m) => m.id === j.model)) return json(res, 404, { error: { message: "model not loaded: " + j.model } });
      stats.byModel[j.model] = (stats.byModel[j.model] || 0) + 1;
      const last = [...j.messages].reverse().find((m) => m.role === "user");
      const text = mockCanaryAnswer(String(last && last.content)) || `${mockWords(j.model, String(last && last.content))}.`;
      return json(res, 200, { id: "chatcmpl-mock", object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } });
    }
    json(res, 404, { error: "not found" });
  });
  server.stats = stats;
  return server;
}

// Sec-2 #4: the hub now spot-checks llm_chat and transcribe_audio with known-answer canaries. Like a real model, the mock LM
// answers "repeat this code" / "what is A + B", and the mock Whisper recognises the spoken-digit clips the canaries are built
// from (by correlation with hub/assets/canary-digits.json, gain-independent), so demos and tests keep passing them.
function mockCanaryAnswer(content) {
  let m = content.match(/Reply with exactly this code and nothing else: (\S+)/);
  if (m) return m[1];
  m = content.match(/What is (\d+) \+ (\d+)\?/);
  if (m) return String(Number(m[1]) + Number(m[2]));
  return null;
}
let DIGIT_REFS = null;
function mockHearDigits(buf) {
  try {
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
    if (!DIGIT_REFS) DIGIT_REFS = require("../hub/lib/canary.cjs").digitSamples();
    const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + 44, buf.byteOffset + buf.length - ((buf.length - 44) % 2)));
    const minGap = Math.round(DIGIT_REFS.rate * 0.2);
    const segs = [];
    let start = -1, zeros = 0;
    for (let i = 0; i <= pcm.length; i++) {
      const z = i === pcm.length || pcm[i] === 0;
      if (!z) { if (start < 0) start = i; zeros = 0; } else if (start >= 0 && (++zeros >= minGap || i === pcm.length)) { segs.push(pcm.subarray(start, i - zeros + 1)); start = -1; zeros = 0; }
    }
    const out = [];
    for (const s of segs) {
      let best = -1, bestScore = 0.9;
      DIGIT_REFS.pcm.forEach((ref, d) => {
        let lead = 0;
        while (lead < ref.length && ref[lead] === 0) lead++;
        const r = ref.subarray(lead);
        const n = Math.min(r.length, s.length);
        if (n < 100 || Math.abs(r.length - s.length) > r.length * 0.1) return;
        let xy = 0, xx = 0, yy = 0;
        for (let i = 0; i < n; i++) { xy += r[i] * s[i]; xx += r[i] * r[i]; yy += s[i] * s[i]; }
        const score = xy / Math.sqrt(xx * yy || 1);
        if (score > bestScore) { bestScore = score; best = d; }
      });
      if (best >= 0) out.push(best);
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

function fakeWhisper() {
  const server = http.createServer(async (req, res) => {
    const buf = await body(req);
    if (req.url === "/v1/models") return json(res, 200, { data: [{ id: "whisper-large-v3" }] });
    if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
      const fd = await formData(req, buf);
      const f = fd.get("file");
      const audio = Buffer.from(await f.arrayBuffer());
      const digits = mockHearDigits(audio);
      return json(res, 200, { text: digits ? digits.join(", ") + "." : `mock transcript of ${audio.byteLength} bytes` });
    }
    json(res, 404, {});
  });
  return server;
}

async function startMocks({ comfyPort = 18188, lmPort = 11234, whisperPort = 18000, host = "127.0.0.1" } = {}) {
  const comfy = fakeComfy();
  const lm = fakeLmStudio();
  const whisper = fakeWhisper();
  await Promise.all([[comfy, comfyPort], [lm, lmPort], [whisper, whisperPort]].map(([s, p]) => new Promise((r) => s.listen(p, host, r))));
  return {
    comfy, lm, whisper,
    urls: { comfyui: `http://${host}:${comfy.address().port}`, lmstudio: `http://${host}:${lm.address().port}`, whisper: `http://${host}:${whisper.address().port}` },
    close: () => Promise.all([comfy, lm, whisper].map((s) => new Promise((r) => s.close(r)))),
  };
}

if (require.main === module) {
  startMocks().then((m) => console.log("[mocks] " + JSON.stringify(m.urls)));
}
module.exports = { startMocks, fakeComfy, fakeLmStudio, fakeWhisper };
