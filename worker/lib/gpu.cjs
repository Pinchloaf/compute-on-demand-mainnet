"use strict";
// Vendor-neutral GPU discovery (NVIDIA + AMD) and the container GPU stack check used by hosting (fix-ops-w1, Darren t253/t254).
// Read-only: runs nvidia-smi / nvidia-ctk / rocm-smi and reads sysfs + /dev. Nothing is installed or changed.
//   NVIDIA: nvidia-smi (NVML) for the cards and free VRAM; containers need the NVIDIA Container Toolkit (docker runtime
//           "nvidia" or a CDI spec) and get "--gpus count=N". Toolkit version gate: min-versions.json.
//   AMD:    sysfs /sys/class/drm/cardN/device (vendor 0x1002, mem_info_vram_total/used, gpu_busy_percent), rocm-smi as a
//           fallback. ROCm containers need the amdgpu kernel driver's /dev/kfd and the card's /dev/dri/renderD* nodes:
//           "--device=/dev/kfd --device=/dev/dri/renderDN --group-add <gid>" (AMD's documented docker flags; never
//           --privileged, never seccomp=unconfined). ROCm version gate: min-versions.json.
// Test hooks (fixtures): COD_SYSFS_ROOT, COD_DEV_ROOT, COD_ROCM_PATH, COD_NVIDIA_SMI_BIN, COD_NVIDIA_CTK_BIN, COD_ROCM_SMI_BIN.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const Gate = require("./runtime-gate.cjs");

function run(cmd, args, timeout = 8000, env = process.env) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1 << 20, env }, (e, stdout) => resolve(e ? null : String(stdout)));
    } catch { resolve(null); }
  });
}
const gb = (bytes) => Math.round((bytes / 1024 ** 3) * 10) / 10;
const rd = (p) => { try { return fs.readFileSync(p, "utf8").trim(); } catch { return null; } };

async function nvidiaGpus(bin = "nvidia-smi", env = process.env) {
  const out = await run(bin, ["--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu,driver_version", "--format=csv,noheader,nounits"], 8000, env);
  if (!out) return [];
  return out.trim().split(/\r?\n/).filter(Boolean).map((l) => {
    const c = l.split(",").map((s) => s.trim());
    // 7 columns as queried; tolerate the older 6-column form (no memory.free) from wrappers / test fakes
    const [index, name, total, used, free, util, driver] = c.length >= 7 ? c : [c[0], c[1], c[2], c[3], "", c[4], c[5]];
    const t = Number(total), u = Number(used), f = free !== "" && Number.isFinite(Number(free)) ? Number(free) : t - u;
    const utilN = Number(util);
    const utilPct = util == null || util === "" || /^n\/?a$/i.test(String(util)) || !Number.isFinite(utilN) ? null : utilN;
    return { vendor: "nvidia", index: Number(index), name, vramMiB: t, vramGb: Math.round((t / 1024) * 10) / 10, vramUsedGb: Math.round((u / 1024) * 10) / 10, vramFreeGb: Math.round((f / 1024) * 10) / 10, utilPct, driver };
  }).filter((g) => Number.isFinite(g.index) && g.vramGb > 0);
}
/** AMD cards from sysfs (Linux amdgpu). Each has its DRI render node(s) for container passthrough. */
function amdGpusSysfs(sysRoot = "/sys") {
  const base = path.join(sysRoot, "class/drm");
  let names = [];
  try { names = fs.readdirSync(base).filter((n) => /^card\d+$/.test(n)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))); } catch { return []; }
  const out = [];
  for (const n of names) {
    const dev = path.join(base, n, "device");
    if ((rd(path.join(dev, "vendor")) || "").toLowerCase() !== "0x1002") continue;
    const total = Number(rd(path.join(dev, "mem_info_vram_total")));
    const usedRaw = rd(path.join(dev, "mem_info_vram_used"));
    const used = usedRaw == null || usedRaw === "" ? null : Number(usedRaw);
    if (!(total > 0)) continue; // an APU's tiny carve-out or a card without the amdgpu VRAM counters
    let renders = [];
    try { renders = fs.readdirSync(path.join(dev, "drm")).filter((x) => /^renderD\d+$/.test(x)); } catch {}
    const usedOk = used != null && Number.isFinite(used) && used >= 0 && used <= total;
    const busyRaw = rd(path.join(dev, "gpu_busy_percent"));
    const busyN = Number(busyRaw);
    out.push({ vendor: "amd", index: out.length, card: n, name: rd(path.join(dev, "product_name")) || "AMD GPU", vramBytes: total, vramGb: gb(total), vramUsedGb: usedOk ? gb(used) : null, vramFreeGb: usedOk ? gb(total - used) : null, utilPct: busyRaw == null || busyRaw === "" || !Number.isFinite(busyN) ? null : busyN, renderNodes: renders.map((r) => "/dev/dri/" + r) });
  }
  return out;
}
/** rocm-smi --json fallback (field names as printed by rocm-smi 6.x/7.x). */
async function amdGpusRocmSmi(bin = "rocm-smi") {
  const out = await run(bin, ["--showmeminfo", "vram", "--showuse", "--showproductname", "--json"]);
  if (!out) return [];
  let j;
  try { j = JSON.parse(out); } catch { return []; }
  return Object.entries(j).filter(([k, v]) => /^card\d+$/.test(k) && v && typeof v === "object").map(([k, v], i) => {
    const total = Number(v["VRAM Total Memory (B)"]), used = Number(v["VRAM Total Used Memory (B)"]);
    const usedOk = Number.isFinite(used) && used >= 0 && used <= total;
    const busyN = Number(v["GPU use (%)"]);
    return { vendor: "amd", index: i, card: k, name: v["Card Series"] || v["Card series"] || v["Card SKU"] || "AMD GPU", vramBytes: total, vramGb: gb(total), vramUsedGb: usedOk ? gb(used) : null, vramFreeGb: usedOk ? gb(total - used) : null, utilPct: Number.isFinite(busyN) ? busyN : null, renderNodes: [] };
  }).filter((g) => g.vramGb > 0);
}
async function listGpus({ env = process.env, nvidiaSmi } = {}) {
  const nv = await nvidiaGpus(env.COD_NVIDIA_SMI_BIN || nvidiaSmi || "nvidia-smi", env);
  let amd = process.platform === "win32" && !env.COD_SYSFS_ROOT ? [] : amdGpusSysfs(env.COD_SYSFS_ROOT || "/sys");
  const rocm = await amdGpusRocmSmi(env.COD_ROCM_SMI_BIN || "rocm-smi");
  if (!amd.length) amd = rocm;
  else if (rocm.length) {
    const have = new Set(amd.map((g) => g.card));
    for (const g of rocm) if (!have.has(g.card)) amd.push({ ...g, index: amd.length });
  }
  return [...nv, ...amd];
}

const DEVICE_OK = /^\/dev\/(kfd|dri\/renderD\d+)$/;
function cdiHasVendor(dirs, vendorRe) {
  for (const d of dirs || []) {
    let files = [];
    try { files = fs.readdirSync(d); } catch { continue; }
    for (const f of files) if (/\.(ya?ml|json)$/.test(f) && vendorRe.test(rd(path.join(d, f)) || "")) return true;
  }
  return false;
}
/**
 * Can this host give a container its GPU, and how? Returns
 *   { gpu, vendor, reason, warnings, toolkit, run }   run = { vendor, devices, groups } for buildRunArgs (null when gpu is false)
 * Missing or vulnerable stacks never throw: gpu is false with a reason a person can act on; CPU hosting is unaffected.
 */
async function containerGpu({ gpus, runtimes = {}, cdiDirs = [], env = process.env }) {
  const warnings = [];
  const devRoot = env.COD_DEV_ROOT || "/dev";
  const results = [];
  if (gpus.some((g) => g.vendor === "nvidia")) {
    const hasRuntime = Object.keys(runtimes || {}).some((k) => /nvidia/i.test(k)) || cdiHasVendor(cdiDirs, /nvidia\.com\/gpu/);
    const ctkOut = await run(env.COD_NVIDIA_CTK_BIN || "nvidia-ctk", ["--version"]);
    const ver = ctkOut && (ctkOut.match(/version\s+v?(\d+\.\d+(?:\.\d+)?\S*)/i) || [])[1];
    if (!hasRuntime && !ctkOut) results.push({ vendor: "nvidia", gpu: false, reason: "NVIDIA GPU found but the container runtime is missing: install the NVIDIA Container Toolkit (1.19.1 or newer), run 'sudo nvidia-ctk runtime configure --runtime=docker' and restart Docker. GPU hosting stays off until then; CPU hosting and GPU jobs that do not use containers (LM Studio, ComfyUI) keep working." });
    else if (!hasRuntime) results.push({ vendor: "nvidia", gpu: false, reason: "NVIDIA Container Toolkit " + (ver || "") + " is installed but Docker has no nvidia runtime or CDI spec: run 'sudo nvidia-ctk runtime configure --runtime=docker' (or 'sudo nvidia-ctk cdi generate') and restart Docker. GPU hosting stays off until then." });
    else {
      const g = Gate.check("nvidiaContainerToolkit", ver, { verified: env.COD_NVIDIA_CTK_VERIFIED });
      warnings.push(...g.warnings);
      results.push(g.ok ? { vendor: "nvidia", gpu: true, toolkit: { name: "nvidia-container-toolkit", version: ver }, run: { vendor: "nvidia", devices: [], groups: [] } } : { vendor: "nvidia", gpu: false, toolkit: { name: "nvidia-container-toolkit", version: ver || null }, reason: "GPU hosting refused: " + g.reason });
    }
  }
  const amd = gpus.filter((g) => g.vendor === "amd");
  if (amd.length) {
    const kfd = path.join(devRoot, "kfd");
    const renders = [...new Set(amd.flatMap((g) => g.renderNodes || []))].filter((r) => fs.existsSync(path.join(devRoot, r.slice(5))));
    if (!fs.existsSync(kfd) || !renders.length) {
      results.push({ vendor: "amd", gpu: false, reason: "AMD GPU found but the container runtime is missing: " + (!fs.existsSync(kfd) ? "/dev/kfd does not exist (the amdgpu kernel driver with ROCm/KFD support is not loaded)" : "no /dev/dri/renderD* node for the card") + ". Install the AMD GPU driver for ROCm (amdgpu-install --usecase=rocm, or the distro's amdgpu + ROCm packages), add this user to the 'render' and 'video' groups, and reboot. GPU hosting stays off until then; CPU hosting and non-container GPU jobs keep working." });
    } else {
      const rocmVer = (rd(path.join(env.COD_ROCM_PATH || "/opt/rocm", ".info/version")) || "").split("-")[0] || null;
      let ok = true, reason = null;
      if (rocmVer) {
        const g = Gate.check("rocm", rocmVer, { verified: env.COD_ROCM_VERIFIED });
        warnings.push(...g.warnings);
        if (!g.ok) (ok = false), (reason = "GPU hosting refused: " + g.reason);
      } else warnings.push("ROCm user-space version unknown (no /opt/rocm/.info/version); the container brings its own ROCm. " + Gate.FLOORS.rocm.kernelDriverNote);
      if (ok) warnings.push(Gate.FLOORS.rocm.kernelDriverNote);
      const gids = [...new Set([kfd, ...renders.map((r) => path.join(devRoot, r.slice(5)))].map((p) => { try { return fs.statSync(p).gid; } catch { return null; } }).filter((x) => Number.isInteger(x) && x > 0))];
      results.push(ok ? { vendor: "amd", gpu: true, toolkit: { name: "rocm", version: rocmVer }, run: { vendor: "amd", devices: ["/dev/kfd", ...renders], groups: gids } } : { vendor: "amd", gpu: false, toolkit: { name: "rocm", version: rocmVer }, reason });
    }
  }
  if (!results.length) return { gpu: false, vendor: null, reason: gpus.length ? "no supported GPU vendor for containers" : "no GPU found", warnings, toolkit: null, run: null };
  const best = results.find((r) => r.gpu) || results[0];
  for (const r of results) if (r !== best && !r.gpu) warnings.push(r.reason);
  return { gpu: !!best.gpu, vendor: best.vendor, reason: best.gpu ? null : best.reason, warnings, toolkit: best.toolkit || null, run: best.gpu ? best.run : null };
}
module.exports = { nvidiaGpus, amdGpusSysfs, amdGpusRocmSmi, listGpus, containerGpu, DEVICE_OK };
