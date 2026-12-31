// Audit t346 #11: a gossip offer is signed, but its fields are whatever the peer wrote. One offer with `capabilities: 7` or
// `models: { llm: [null] }` made the starter's /api/state answer 500 (and could break a buyer's provider search). Offers are
// reduced to the shape every reader relies on when they arrive: wrong-typed entries are dropped, the rest is kept.
const obj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v, max, len = 200) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.length <= len).slice(0, max) : []);
const text = (v, len = 200) => (typeof v === "string" ? v.slice(0, len) : null);
const number = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const NUMERIC = ["paramsB", "contextLength", "tokensPerSec", "maxResolution"];
const TEXT = ["family", "quant"];

// A cluster label is free text chosen by the provider: drop anything that looks like an IP, path or local hostname.
function cleanClusterLabel(v) {
  if (typeof v !== "string") return null;
  return v
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b/g, "")
    .replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, "")
    .replace(/(^|[\s"'(=:])(?:\/[\w.~-]+){2,}\/?/g, "$1")
    .replace(/\b(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|home|ts\.net))(?::\d{1,5})?\b/gi, "")
    .replace(/\s+/g, " ").trim().slice(0, 60);
}

function cleanModel(m) {
  if (!obj(m) || typeof m.id !== "string" || !m.id || m.id.length > 300) return null;
  const out = { ...m };
  for (const k of NUMERIC) if (k in m) out[k] = number(m[k]);
  for (const k of TEXT) if (k in m) out[k] = text(m[k]);
  if ("loras" in m) out.loras = strings(m.loras, 50);
  if ("supportsTools" in m) out.supportsTools = typeof m.supportsTools === "boolean" ? m.supportsTools : null;
  // Never allow worker IPs or extra cluster fields through gossip offers
  if ("cluster" in m) {
    if (obj(m.cluster)) out.cluster = { nodes: number(m.cluster.nodes), label: cleanClusterLabel(m.cluster.label) };
    else delete out.cluster;
  }
  return out;
}

/** A verified offer / avail message with every field in the expected shape, or null when it cannot be used at all. */
export function cleanOffer(o) {
  if (!obj(o) || typeof o.peerId !== "string" || typeof o.wallet !== "string" || number(o.ts) == null) return null;
  if (o.kind === "avail") return { ...o, busyJobs: number(o.busyJobs) };
  if (o.kind !== "offer") return o;
  const models = obj(o.models) ? o.models : {};
  return {
    ...o,
    name: text(o.name),
    capabilities: strings(o.capabilities, 500),
    tools: strings(o.tools, 100),
    models: Object.fromEntries(["llm", "image", "audio"].map((k) => [k, (Array.isArray(models[k]) ? models[k] : []).map(cleanModel).filter(Boolean).slice(0, 500)])),
    gpus: (Array.isArray(o.gpus) ? o.gpus : []).filter(obj).slice(0, 64),
    prices: obj(o.prices) ? o.prices : {},
    hosting: obj(o.hosting) ? o.hosting : null,
    ...("llmProto" in o ? { llmProto: text(o.llmProto, 16) } : {}),
    ...("llmStream" in o ? { llmStream: typeof o.llmStream === "boolean" ? o.llmStream : false } : {}),
    ...("bundleProto" in o ? { bundleProto: text(o.bundleProto, 16) } : {}),
    ...("bundleMaxTasks" in o ? { bundleMaxTasks: number(o.bundleMaxTasks) } : {}),
  };
}
