"use strict";
// Hardware + idle detection. Read-only: runs nvidia-smi and (on Windows) a tiny
// PowerShell query for last keyboard/mouse input. Nothing is changed on the PC.
const os = require("node:os");
const { execFile } = require("node:child_process");

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (e, stdout) => resolve(e ? null : String(stdout)));
  });
}

// Vendor-neutral since fix-ops-w1: NVIDIA (nvidia-smi) and AMD (sysfs / rocm-smi) cards, each with vramFreeGb.
async function gpus(nvidiaSmi = "nvidia-smi", env = process.env) {
  return require("./gpu.cjs").listGpus({ env, nvidiaSmi });
}

async function detect(config = {}) {
  const g = await gpus(config.nvidiaSmi);
  const cpus = os.cpus();
  return {
    os: `${os.platform()} ${os.release()}`,
    cpu: { model: (cpus[0] && cpus[0].model) || "unknown", cores: cpus.length },
    ramGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    freeRamGb: require("./resources.cjs").freeRamGb(), // live (MemAvailable on Linux), fix-ops-w1
    gpus: g,
    totalVramGb: Math.round(g.reduce((a, x) => a + (Number(x.vramMiB) > 0 ? x.vramMiB / 1024 : Number(x.vramBytes) > 0 ? x.vramBytes / 1024 ** 3 : Number(x.vramGb) || 0), 0) * 10) / 10,
  };
}

// Steering 2026-12-12 (Darren): provider caps advertise FREE VRAM, not the card's total: another app (a game, LM Studio, a
// browser) may hold most of it, and a buyer routed by total VRAM gets a job this PC cannot run now. vramGb in advertised
// caps is the free VRAM when the reading has it (nvidia-smi / sysfs), else the total; vramTotalGb keeps the card size.
function advertisedVramGb(g) {
  const free = Number(g && g.vramFreeGb);
  if (g && g.vramFreeGb != null && Number.isFinite(free)) return Math.max(0, Math.round(free * 10) / 10);
  return Number((g && (g.vramGb ?? g.memoryGb)) || 0);
}
function advertisedGpus(gpus) {
  return (gpus || []).map((g) => ({ name: g.name, vramGb: advertisedVramGb(g), vramTotalGb: Number(g.vramGb ?? g.memoryGb ?? 0) }));
}

let idleCache = { at: 0, seconds: null };
// Seconds since the last keyboard/mouse input. Windows: GetLastInputInfo via PowerShell.
// Linux: xprintidle if installed. Otherwise null (unknown). COD_FAKE_IDLE_SECONDS overrides for tests.
async function userIdleSeconds(env = process.env) {
  if (env.COD_FAKE_IDLE_SECONDS != null) return Number(env.COD_FAKE_IDLE_SECONDS);
  if (Date.now() - idleCache.at < 15000) return idleCache.seconds;
  let s = null;
  if (process.platform === "win32") {
    const ps = `Add-Type @'
using System; using System.Runtime.InteropServices;
public static class CodIdle { [StructLayout(LayoutKind.Sequential)] struct L { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] static extern bool GetLastInputInfo(ref L l);
public static uint Ms() { L l = new L(); l.cbSize = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return ((uint)Environment.TickCount - l.dwTime); } }
'@; [CodIdle]::Ms()`;
    const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], 10000);
    if (out && /^\d+/.test(out.trim())) s = Math.floor(Number(out.trim()) / 1000);
  } else {
    const out = await run("xprintidle", [], 3000);
    if (out && /^\d+/.test(out.trim())) s = Math.floor(Number(out.trim()) / 1000);
  }
  idleCache = { at: Date.now(), seconds: s };
  return s;
}

module.exports = { advertisedVramGb, advertisedGpus, detect, gpus, userIdleSeconds };
