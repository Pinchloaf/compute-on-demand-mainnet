"use strict";
// fix-ops-w1 (Darren t253/t254): resource-aware admission. Other programs on the PC (LM Studio, games, the browser) hold RAM
// and VRAM, so the configured totals say little about what a job can use right now. This reads the LIVE free RAM and free
// VRAM per GPU and decides whether a job or a hosted session fits, with a safety margin, instead of starting it and OOMing.
//   settings: config.json "resources": { check, ramMarginGb, vramMarginGb, sessionMinVramGb, needs: { tool: { ramGb, vramGb } } }
//             env overrides COD_RESOURCE_CHECK=0, COD_RAM_MARGIN_GB, COD_VRAM_MARGIN_GB
//   readings: Linux MemAvailable (/proc/meminfo; MemFree ignores reclaimable cache), elsewhere os.freemem(); GPUs via gpu.cjs
const fs = require("node:fs");
const os = require("node:os");
const GPU = require("./gpu.cjs");

// Extra memory a job needs on top of what is already loaded. llm_chat assumes the model is resident in the LLM server
// (KV cache + batch buffers only); image / audio jobs load their pipelines on the GPU. Owners can override per tool.
const DEFAULT_NEEDS = {
  run_cpu_task: { ramGb: 0.25, vramGb: 0 },
  llm_chat: { ramGb: 0.5, vramGb: 0.5 },
  generate_image: { ramGb: 2, vramGb: 4 },
  upscale_image: { ramGb: 1, vramGb: 2 },
  remove_background: { ramGb: 1, vramGb: 1 },
  transcribe_audio: { ramGb: 1, vramGb: 1.5 },
};
const r1 = (x) => Math.round(x * 10) / 10;
const num = (v, d) => (v != null && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

function settings(env = process.env, config = {}) {
  const c = (config && config.resources) || {};
  const needs = { ...DEFAULT_NEEDS };
  for (const [k, v] of Object.entries(c.needs || {})) if (v && typeof v === "object") needs[k] = { ramGb: num(v.ramGb, (needs[k] || {}).ramGb || 0), vramGb: num(v.vramGb, (needs[k] || {}).vramGb || 0) };
  return {
    enabled: env.COD_RESOURCE_CHECK !== "0" && c.check !== false,
    ramMarginGb: num(env.COD_RAM_MARGIN_GB, num(c.ramMarginGb, 0.5)),
    vramMarginGb: num(env.COD_VRAM_MARGIN_GB, num(c.vramMarginGb, 0.3)),
    sessionMinVramGb: num(c.sessionMinVramGb, 2),
    needs,
  };
}
function freeRamGb(env = process.env) {
  const p = env.COD_MEMINFO_PATH || (process.platform === "linux" ? "/proc/meminfo" : null);
  if (p) {
    try {
      const m = fs.readFileSync(p, "utf8").match(/^MemAvailable:\s+(\d+)\s*kB/m);
      if (m) return Number(m[1]) / 1024 ** 2;
    } catch {}
  }
  return os.freemem() / 1024 ** 3;
}
/** Live reading: { at, freeRamGb, totalRamGb, gpus: [{ vendor, index, name, vramGb, vramFreeGb }] }. */
async function snapshot({ env = process.env, nvidiaSmi, listGpus = (o) => GPU.listGpus(o) } = {}) {
  const gpus = await listGpus({ env, nvidiaSmi }).catch(() => []);
  return { at: Date.now(), freeRamGb: freeRamGb(env), totalRamGb: r1(os.totalmem() / 1024 ** 3), gpus: (gpus || []).map(({ vendor, index, name, vramGb, vramFreeGb }) => ({ vendor, index, name, vramGb, vramFreeGb })) };
}
const sumPending = (pending, k) => (pending || []).reduce((a, p) => a + (Number(p[k]) || 0), 0);
/**
 * Does one job of this tool fit the reading? null when it does, else a "busy (...)" reason (busy = temporary: the provider
 * declines the bid as busy, the buyer tries someone else). pending = needs of jobs admitted moments ago that the reading may
 * not show yet. Without a reading (null) everything fits: the re-check right before the job starts still applies.
 */
function fitJob(tool, snap, set, pending = []) {
  if (!set.enabled || !snap) return null;
  const need = set.needs[tool] || { ramGb: 0.5, vramGb: 0 };
  const why = [];
  const fits = (free, needGb, margin) => free + 1e-9 >= needGb + margin;
  if (need.ramGb > 0 && !fits(snap.freeRamGb - sumPending(pending, "ramGb"), need.ramGb, set.ramMarginGb)) why.push("insufficient free RAM: " + tool + " needs " + need.ramGb + " GB + " + set.ramMarginGb + " GB margin, " + r1(Math.max(0, snap.freeRamGb - sumPending(pending, "ramGb"))) + " GB free");
  if (need.vramGb > 0 && snap.gpus && snap.gpus.length) {
    const best = Math.max(...snap.gpus.map((g) => Number(g.vramFreeGb) || 0)) - sumPending(pending, "vramGb");
    if (!fits(best, need.vramGb, set.vramMarginGb)) why.push("insufficient free VRAM: " + tool + " needs " + need.vramGb + " GB + " + set.vramMarginGb + " GB margin, " + r1(Math.max(0, best)) + " GB free on the best GPU");
  }
  return why.length ? "busy (" + why.join("; ") + ")" : null;
}
/** Hosted container session: its RAM (+ tmpfs scratch) and, for GPU sessions, enough GPUs with sessionMinVramGb free. */
function fitSession(spec, snap, set, { tmpfsDisk = false, pending = [] } = {}) {
  if (!set.enabled || !snap || !spec) return null;
  const ram = Number(spec.ram_gb || 0) + (tmpfsDisk ? Number(spec.disk_gb || 0) : 0);
  const free = snap.freeRamGb - sumPending(pending, "ramGb");
  if (free + 1e-9 < ram + set.ramMarginGb) return "busy (insufficient free RAM: the session needs " + ram + " GB + " + set.ramMarginGb + " GB margin, " + r1(Math.max(0, free)) + " GB free)";
  if (spec.gpus > 0) {
    const pendingVram = sumPending(pending, "vramGb");
    const ok = (snap.gpus || []).filter((g) => (Number(g.vramFreeGb) || 0) - pendingVram + 1e-9 >= set.sessionMinVramGb + set.vramMarginGb);
    if (ok.length < spec.gpus) return "busy (insufficient free VRAM: the session needs " + spec.gpus + " GPU(s) with " + set.sessionMinVramGb + " GB + " + set.vramMarginGb + " GB margin free; " + ((snap.gpus || []).map((g) => g.name + " " + g.vramFreeGb + " GB free").join(", ") || "no GPU") + ")";
  }
  return null;
}
function capacity(tools, snap, set, pending = []) {
  return { at: snap ? snap.at : null, freeRamGb: snap ? snap.freeRamGb : null, gpus: snap ? snap.gpus : [], marginGb: { ram: set.ramMarginGb, vram: set.vramMarginGb }, fits: (tools || []).filter((t) => !fitJob(t, snap, set, pending)) };
}
module.exports = { DEFAULT_NEEDS, settings, freeRamGb, snapshot, fitJob, fitSession, capacity };
