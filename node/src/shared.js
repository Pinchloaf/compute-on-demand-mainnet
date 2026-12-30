// Bridges to the existing CommonJS worker/hub libraries (consent, limits, job handlers, sandbox).
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const C = require(path.join(ROOT, "worker/lib/config.cjs"));
export const HW = require(path.join(ROOT, "worker/lib/hardware.cjs"));
export const BK = require(path.join(ROOT, "worker/lib/backends.cjs"));
export const JOBS = require(path.join(ROOT, "worker/lib/jobs.cjs"));
export const H = require(path.join(ROOT, "worker/lib/hosting.cjs"));
export const OPS = require(path.join(ROOT, "worker/lib/ops.cjs"));
export const PRIV = require(path.join(ROOT, "worker/lib/privacy.cjs"));
export const { AdmissionGate } = require(path.join(ROOT, "worker/lib/admission.cjs"));
export const GM = require(path.join(ROOT, "worker/lib/gaming-mode.cjs"));
export const MM = require(path.join(ROOT, "worker/lib/mining-mode.cjs"));
export const VU = require(path.join(ROOT, "worker/lib/vram-unload.cjs"));
export const GACT = require(path.join(ROOT, "worker/lib/gpu-activity.cjs"));
export const S = require(path.join(ROOT, "hub/lib/safety.cjs"));
export const { ABUSE } = require(path.join(ROOT, "hub/lib/hosting.cjs"));
export function loadPricing(file) {
  return JSON.parse(fs.readFileSync(file || path.join(ROOT, "hub/pricing.json"), "utf8"));
}
// Same formula the hub used: per started minute.
export function hostRate(spec, P) {
  const perHour = P.usdPerHourBase + P.usdPerVcpuHour * spec.cpus + P.usdPerGbRamHour * spec.ram_gb + P.usdPerGpuHour * spec.gpus + P.usdPerGbDiskHour * spec.disk_gb;
  const perMinuteMicro = Math.ceil((perHour * 1e6) / 60);
  return { usdPerHour: Math.round(perHour * 1e6) / 1e6, perMinuteMicro, usdPerMinute: perMinuteMicro / 1e6 };
}
export function normalizeHostSpec(a = {}, P) {
  if (!a || typeof a !== "object" || Array.isArray(a)) a = {}; // peer input (host_open over libp2p): null / string spec
  const L = P.limits;
  const image = String(a.image || "");
  if (!Object.hasOwn(P.images, image)) throw new Error(`image must be one of: ${Object.keys(P.images).join(", ")}`);
  const n = (v, min, max, d, name) => {
    const x = v == null ? d : Number(v);
    if (!Number.isFinite(x) || x < min || x > max) throw new Error(`${name} must be between ${min} and ${max}`);
    return x;
  };
  const network = a.network || P.defaultNetwork;
  if (!Object.hasOwn(P.networkPolicies, network)) throw new Error("bad network policy");
  const allowlist = network === "allowlist" ? (a.allowlist || []).map(String) : [];
  const spec = { image, cpus: n(a.cpus, 0.5, L.maxCpus, 1, "cpus"), ram_gb: n(a.ram_gb, 0.5, L.maxRamGb, 2, "ram_gb"), gpus: Math.round(n(a.gpus, 0, L.maxGpus, 0, "gpus")), disk_gb: n(a.disk_gb, 1, L.maxDiskGb, 5, "disk_gb"), minutes: Math.round(n(a.minutes, P.minMinutes, P.maxMinutes, 30, "minutes")), network, allowlist };
  if (spec.gpus > 0 && !P.images[image].gpu) throw new Error("GPU sessions need a GPU image");
  return spec;
}
