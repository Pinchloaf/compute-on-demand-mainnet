// Exact model ids per capability, auto-detected from the local backends:
//   LLM   - LM Studio /v1/models (+ /api/v0/models: quantization, context length, arch)
//   image - ComfyUI /object_info: CheckpointLoaderSimple checkpoints, LoraLoader LoRAs
//   audio - Whisper-compatible /v1/models
// Offers (gossip) and DHT records carry these; buyers bid for a model or for constraints
// (family, min params, min context, quant, min resolution); the provider pins the exact model id
// in the job args, so it is part of the on-chain specHash and a verifier re-runs the same model.

export const MODEL_TOOLS = { llm_chat: "llm", generate_image: "image", transcribe_audio: "audio" };
export const modelKind = (tool) => MODEL_TOOLS[tool] || null;

/** DHT-safe slug: lower case, no file extension, [a-z0-9._-] only. */
export function slug(id) {
  return String(id || "")
    .toLowerCase()
    .replace(/\.(safetensors|ckpt|gguf|pt|pth|bin)$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}
const FAMILIES = ["qwen", "llama", "mistral", "mixtral", "gemma", "phi", "deepseek", "command-r", "yi", "falcon", "gpt-oss"];
function familyToken(text, family) {
  const esc = family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match a family as its own token so "dolphin" is not classified as "phi".
  return new RegExp(`(?:^|[^a-z0-9])${esc}(?:[^a-z]|$)`).test(text);
}
export function llmFamily(id, arch) {
  const s = String(id).toLowerCase();
  // Publisher prefixes such as mistralai/ must not hide the basename family (Mixtral).
  const base = s.split(/[\\/]/).pop() || s;
  const hit = FAMILIES.find((f) => familyToken(base, f)) || FAMILIES.find((f) => familyToken(s, f));
  if (hit) return hit;
  if (arch) return String(arch).toLowerCase().replace(/\d+$/, "") || "unknown";
  return "unknown";
}
/** "qwen2.5-7b-instruct" -> 7, "llama-3.2-1b" -> 1, "mixtral-8x7b" -> 56. */
export function paramsB(id) {
  const s = String(id).toLowerCase();
  const moe = s.match(/(\d+)x(\d+(?:\.\d+)?)b(?:\b|[-_:]|$)/);
  if (moe) return Number(moe[1]) * Number(moe[2]);
  // chenyiheng162-byte (BUG-008): Ollama ids separate the tag with ':' (qwen2.5:0.5b), and a '.' between two digits is a
  // version separator (qwen2.5), not a size prefix. So ':' is a prefix, and '.' only counts when no digit precedes it.
  const m = s.match(/(?:^|[-_ :]|(?<!\d)\.)(\d+(?:\.\d+)?)b(?:\b|[-_:])/);
  if (m) return Number(m[1]);
  const mega = s.match(/(?:^|[-_ :]|(?<!\d)\.)(\d+(?:\.\d+)?)m(?:\b|[-_:])/);
  return mega ? Number(mega[1]) / 1000 : null;
}
/** Ollama details.parameter_size ("0.5B", "1.7B", "8B", "360M") -> billions of parameters, or null. */
export function paramsFromSize(ps) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([bm])\s*$/i.exec(String(ps ?? ""));
  if (!m) return null;
  const n = Number(m[1]);
  return m[2].toLowerCase() === "m" ? Math.round(n * 1e6) / 1e9 : n;
}
const QUANT_TOKEN = /(?:^|[-_.])((?:IQ\d(?:_(?:XXS|XS|S|M|NL))?)|(?:Q\d(?:_K(?:_[MSL])?|_[01])?)|F16|FP16|BF16|INT4|INT8|AWQ|GPTQ)(?=$|[-_.])/i;
const quantFromId = (id) => (String(id).match(QUANT_TOKEN) || [])[1]?.toUpperCase() || null;
export function imageFamily(id) {
  const s = String(id).toLowerCase();
  if (s.includes("flux")) return "flux";
  if (/sd-?3|sd_3|stable-diffusion-3/.test(s)) return "sd3";
  if (/xl|sdxl|pony|illustrious/.test(s)) return "sdxl";
  return "sd1.5";
}
const FILE_EXT = /\.(safetensors|ckpt|gguf|pt|pth|bin)$/i;
const ctxTokens = (n) => {
  const k = n / 1024;
  const rounded = Math.round(k * 10) / 10;
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, "")) + "k ctx";
};
const MAX_RES = { flux: 1536, sd3: 1536, sdxl: 1536, "sd1.5": 768 };

/**
 * Model catalog from probeAll() results. `config.backends.<b>.offerModels` (array of ids) limits
 * what is offered; `perf` holds measured tokens/s per LLM id.
 */

const TOOL_CAPABLE_RE = /(?:qwen(?:2\.5|3)|llama[-_ ]?3\.[1-9]|mistral|mixtral|deepseek|command[-_ ]?r|gpt[-_ ]?oss|gemma[-_ ]?[34]|hermes|functionary|firefunction|phi[-_ ]?4)/i;
const NON_TOOL_RE = /(?:\bbase\b|[-_]base(?:$|[-_.])|embed|rerank|whisper|clip|vision-only)/i;
/** Heuristic + owner override for whether an LLM model supports OpenAI function/tool calling. Returns true, false, or null (unknown). */
export function inferSupportsTools(id, arch = null, lmCfg = null, sizeB = null) {
  if (lmCfg && typeof lmCfg === "object") {
    if (lmCfg.toolModels && typeof lmCfg.toolModels === "object" && typeof lmCfg.toolModels[id] === "boolean") return lmCfg.toolModels[id];
    if (typeof lmCfg.supportsTools === "boolean") return lmCfg.supportsTools;
  }
  const s = String(id || "");
  if (NON_TOOL_RE.test(s)) return false;
  const p = sizeB != null ? sizeB : paramsB(s);
  if (p != null && p < 3) return false;
  if (TOOL_CAPABLE_RE.test(s) || (arch && TOOL_CAPABLE_RE.test(String(arch)))) return true;
  return null;
}

export function modelCatalog(backends = {}, config = {}, perf = {}) {
  const B = config.backends || {};
  const only = (b, ids) => (Array.isArray((B[b] || {}).offerModels) && B[b].offerModels.length ? ids.filter((id) => B[b].offerModels.includes(id)) : ids);
  const out = { llm: [], image: [], audio: [] };
  const lm = backends.lmstudio || {};
  if (lm.ok) {
    for (const id of only("lmstudio", lm.models || [])) {
      const d = (lm.details || {})[id] || {};
      // Match the worker: loaded window first, then the slot window, then the theoretical maximum.
      const contextLength = Number(d.loadedContext) || Number(lm.loadedContext) || Number(d.contextLength) || null;
      // a llama-server alias (e.g. a cluster front's "cluster-model") hides the real model: its GGUF file name tells the size / quant
      const file = d.file || "";
      const tps = perf[id] != null ? Math.round(perf[id] * 10) / 10 : lm.cluster && lm.cluster.expectedTokensPerSec ? lm.cluster.expectedTokensPerSec : null;
      // Never include worker IPs in offers: only node count + label
      const pb = paramsFromSize(d.parameterSize) ?? paramsB(id) ?? (file ? paramsB(file) : null);
      const supportsTools = typeof d.supportsTools === "boolean" ? d.supportsTools : inferSupportsTools(id, d.arch, B.lmstudio, pb);
      out.llm.push({ id, family: llmFamily(id, d.arch) !== "unknown" ? llmFamily(id, d.arch) : llmFamily(file, d.arch), paramsB: pb, quant: d.quant || quantFromId(id) || (file ? quantFromId(file) : null), contextLength, tokensPerSec: tps, ...(supportsTools != null ? { supportsTools } : {}), ...(lm.cluster ? { cluster: { nodes: lm.cluster.nodes, label: lm.cluster.label } } : {}) });
    }
  }
  const cf = backends.comfyui || {};
  if (cf.ok && (cf.features || []).includes("txt2img")) {
    for (const id of only("comfyui", cf.models || [])) {
      const family = imageFamily(id);
      out.image.push({ id, family, maxResolution: MAX_RES[family], loras: (cf.loras || []).slice(0, 50) });
    }
  }
  const wh = backends.whisper || {};
  if (wh.ok) for (const id of only("whisper", wh.models || [])) out.audio.push({ id });
  return out;
}
/** DHT keys /cod/llm/<slug>, /cod/image/<slug>, /cod/audio/<slug>. */
export function modelKeys(catalog = {}) {
  const keys = [];
  for (const kind of ["llm", "image", "audio"]) for (const m of catalog[kind] || []) keys.push(`/cod/${kind}/${slug(m.id)}`);
  return keys;
}
export const modelKey = (tool, id) => `/cod/${modelKind(tool)}/${slug(id)}`;

/** Normalize a buyer's model constraint (bid field `want`). */
export function normalizeWant(w = {}) {
  if (!w || typeof w !== "object") return {};
  const out = {};
  if (typeof w.model === "string" && w.model) out.model = w.model.slice(0, 300);
  if (typeof w.family === "string" && w.family) out.family = w.family.toLowerCase().slice(0, 40);
  if (typeof w.quant === "string" && w.quant) out.quant = w.quant.toUpperCase().slice(0, 20);
  for (const k of ["minParamsB", "minContext", "minResolution"]) if (Number(w[k]) > 0) out[k] = Number(w[k]);
  if (typeof w.lora === "string" && w.lora) out.lora = w.lora.slice(0, 200);
  if (w.tools === true) out.tools = true;
  if (typeof w.llmProto === "string" && w.llmProto) out.llmProto = w.llmProto.slice(0, 16);
  return out;
}
/** Does a model entry satisfy the constraint? Returns null or a reason string. */
export function unmet(m, want = {}) {
  if (!m) return "no model";
  if (want.model && m.id !== want.model) {
    // An explicit filename keeps its extension; slug matching is only for discovery ids.
    const wantSlug = slug(want.model), gotSlug = slug(m.id);
    // Empty slugs (non-Latin ids) must not compare equal; exact ids already matched above.
    if (FILE_EXT.test(want.model) || FILE_EXT.test(m.id) || !wantSlug || !gotSlug || gotSlug !== wantSlug) return `model ${m.id} != ${want.model}`;
  }
  if (want.family && String(m.family || "").toLowerCase() !== want.family) return `family ${m.family} != ${want.family}`;
  if (want.quant && String(m.quant || "").toUpperCase() !== want.quant) return `quant ${m.quant} != ${want.quant}`;
  if (want.minParamsB && !(m.paramsB >= want.minParamsB)) return `params ${m.paramsB ?? "?"}B < ${want.minParamsB}B`;
  if (want.minContext && !(m.contextLength >= want.minContext)) return `context ${m.contextLength ?? "?"} < ${want.minContext}`;
  if (want.minResolution && !(m.maxResolution >= want.minResolution)) return `max resolution ${m.maxResolution} < ${want.minResolution}`;
  if (want.lora && !(m.loras || []).includes(want.lora)) return `LoRA ${want.lora} not installed`;
  if (want.tools === true && m.supportsTools === false) return `model ${m.id} does not support tools`;
  return null;
}
/**
 * Pick the model this provider would run for a job: an explicit args.model / want.model must be
 * offered; otherwise the configured default if it satisfies the constraint, else the first that does.
 */
export function pickModel(catalog, tool, args = {}, want = {}, defaults = {}) {
  const kind = modelKind(tool);
  if (!kind) return null;
  const list = catalog[kind] || [];
  const w = { ...normalizeWant(want) };
  if (args.model) w.model = args.model;
  if (tool === "generate_image") {
    const side = Math.max(Number(args.width) || 0, Number(args.height) || 0);
    if (side > (w.minResolution || 0)) w.minResolution = side;
  }
  const ok = list.filter((m) => !unmet(m, w));
  if (!ok.length) return null;
  // An explicit args.model / want.model is a literal request: keep that id even when a configured
  // default slug-matches a different filename (lab/whisper-base vs lab-whisper-base).
  if (w.model) {
    const exact = ok.find((m) => m.id === w.model);
    if (exact) return exact;
  }
  const def = defaults[kind] && ok.find((m) => m.id === defaults[kind]);
  return def || ok[0];
}
/** Short label for logs / the dashboard. */
export function modelLabel(m) {
  if (!m) return "";
  if (m.maxResolution != null) return `${m.id} (${m.family || "image"}, max ${m.maxResolution}px${m.loras && m.loras.length ? ", LoRAs: " + m.loras.join(" ") : ""})`;
  if (m.paramsB != null || m.contextLength || m.quant || m.family) return `${m.id} (${[m.family, m.paramsB != null ? m.paramsB + "B" : null, m.quant, m.contextLength ? ctxTokens(m.contextLength) : null, m.tokensPerSec ? m.tokensPerSec + " tok/s" : null].filter(Boolean).join(", ")})`;
  return m.id;
}

/**
 * GPU-2 (Z640 GTX 1070 run): is an offer's GPU claim consistent with its own measured LLM speed? `gpus` in an offer is
 * self-reported (nvidia-smi on the provider, or anything a dishonest provider writes); `tokensPerSec` is the provider's
 * measured end-to-end rate. A provider whose llama-server silently fell back to the CPU (CUDA missing, -ngl 0,
 * CUDA_VISIBLE_DEVICES empty) still lists its card. Measured on the Z640 (decode tok/s, GPU vs 12-core Xeon CPU):
 * 1.5B 121 vs 23, 4B 58 vs 9.9, 7B Q8 24 vs 3.3, 12B 25 vs 3.8, i.e. GPU >= ~170/paramsB (12B hybrid ~300) and CPU <= ~46/paramsB.
 * Flag models where a GPU is claimed but the advertised rate is CPU-class (< 60/paramsB). Informational: an honest
 * offer is never hidden, and a provider lying about BOTH fields is only caught by the buyer's own timing (docs/gpu-provider.md).
 */
export const GPU_MIN_TPS_PER_B = 60;
export function gpuClaimCheck(offer) {
  const gpus = (offer && Array.isArray(offer.gpus) && offer.gpus) || [];
  const llm = (offer && offer.models && Array.isArray(offer.models.llm) && offer.models.llm) || [];
  if (!gpus.some((g) => Number(g && g.vramGb) > 0)) return { claimsGpu: false, suspect: [] };
  const suspect = [];
  for (const m of llm) {
    const p = Number(m && m.paramsB != null ? m.paramsB : paramsB(m && m.id));
    const t = Number(m && m.tokensPerSec);
    if (!(p > 0) || !(t > 0)) continue;
    if (t < GPU_MIN_TPS_PER_B / p) suspect.push({ model: m.id, tokensPerSec: t, paramsB: p, expectedMinGpuTps: Math.round((GPU_MIN_TPS_PER_B / p) * 10) / 10 });
  }
  return { claimsGpu: true, suspect };
}
