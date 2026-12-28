"use strict";
// Cross-platform gaming / active GPU-use detection with zero extra system installs.
// Read-only probes: nvidia-smi (utilization + per-process graphics/compute memory), Linux AMD sysfs,
// built-in OS process listing (tasklist on Windows, ps on POSIX), and optional Windows foreground
// fullscreen check via PowerShell + user32.dll.
// Test hooks: COD_NVIDIA_SMI_BIN, COD_FAKE_FOREGROUND (JSON), COD_FAKE_PROCESSES (comma/newline list).
const path = require("node:path");
const { execFile } = require("node:child_process");
const GPU = require("./gpu.cjs");

const OWN_OR_SYSTEM_PROCS = new Set([
  "llama-server", "llama-server.exe",
  "lm studio", "lm studio.exe", "lmstudio", "lmstudio.exe", "lms", "lms.exe",
  "ollama", "ollama.exe", "ollama_llama_server", "ollama_llama_server.exe",
  "node", "node.exe",
  "xorg", "xwayland", "gnome-shell", "kwin", "kwin_wayland", "kwin_x11", "sway", "hyprland", "weston",
  "dwm.exe", "csrss.exe", "winlogon.exe", "explorer.exe", "shellexperiencehost.exe",
  "searchhost.exe", "startmenuexperiencehost.exe", "lockapp.exe", "applicationframehost.exe",
  "textinputhost.exe", "nvidia share.exe", "nvcontainer.exe",
  "firefox", "firefox.exe", "chrome", "chrome.exe", "msedge.exe", "brave.exe", "electron", "electron.exe",
]);

function defaultRun(cmd, args, timeout = 6000, env = process.env) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1 << 20, env }, (e, stdout) => {
        resolve(e ? null : String(stdout));
      });
    } catch {
      resolve(null);
    }
  });
}

function normName(raw) {
  const s = String(raw || "").trim().replace(/^"|"$/g, "");
  if (!s) return "";
  // Windows paths may contain backslashes even when tested on Linux
  const base = s.split(/[\\/]/).pop() || s;
  return base.toLowerCase();
}

/** Parse nvidia-smi pmon -c 1 -s m output: "# gpu pid type fb ccpm command" (or similar). */
function parsePmon(out) {
  if (!out) return [];
  const rows = [];
  for (const line of String(out).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 5) continue;
    const gpu = Number(parts[0]);
    const pid = Number(parts[1]);
    const type = String(parts[2] || "").toUpperCase(); // G, C, C+G, or -
    if (!Number.isFinite(pid) || pid <= 0 || type === "-") continue;
    const fb = Number(parts[3]);
    const command = parts[parts.length - 1];
    rows.push({
      gpu: Number.isFinite(gpu) ? gpu : 0,
      pid,
      type,
      vramMb: Number.isFinite(fb) ? fb : 0,
      name: normName(command),
      rawName: command,
    });
  }
  return rows;
}

/** Parse nvidia-smi --query-compute-apps=pid,process_name,used_gpu_memory --format=csv,noheader,nounits */
function parseComputeApps(out) {
  if (!out) return [];
  const rows = [];
  for (const line of String(out).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const cols = t.split(",").map((s) => s.trim());
    if (cols.length < 2) continue;
    const pid = Number(cols[0]);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const vramMb = Number(cols[2]);
    rows.push({
      pid,
      type: "C",
      vramMb: Number.isFinite(vramMb) ? vramMb : 0,
      name: normName(cols[1]),
      rawName: cols[1],
    });
  }
  return rows;
}

async function queryNvidiaProcesses({ bin = "nvidia-smi", env = process.env, runFn = defaultRun } = {}) {
  const [pmonOut, compOut] = await Promise.all([
    runFn(bin, ["pmon", "-c", "1", "-s", "m"], 5000, env),
    runFn(bin, ["--query-compute-apps=pid,process_name,used_gpu_memory", "--format=csv,noheader,nounits"], 5000, env),
  ]);
  const pmon = parsePmon(pmonOut);
  const comp = parseComputeApps(compOut);
  const byPid = new Map();
  for (const r of pmon) byPid.set(r.pid, r);
  for (const r of comp) {
    const prev = byPid.get(r.pid);
    if (!prev) byPid.set(r.pid, r);
    else if (r.vramMb > prev.vramMb) prev.vramMb = r.vramMb;
  }
  return [...byPid.values()];
}

async function listRunningProcesses({ env = process.env, platform = process.platform, runFn = defaultRun } = {}) {
  if (env.COD_FAKE_PROCESSES != null) {
    return String(env.COD_FAKE_PROCESSES)
      .split(/[\r\n,]+/)
      .map((s) => normName(s))
      .filter(Boolean);
  }
  if (platform === "win32") {
    const out = await runFn("tasklist", ["/FO", "CSV", "/NH"], 5000);
    if (!out) return [];
    const names = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)"/);
      if (m) names.push(normName(m[1]));
    }
    return names;
  }
  const out = await runFn("ps", ["-eo", "comm="], 4000);
  if (!out) return [];
  return out.split(/\r?\n/).map((s) => normName(s)).filter(Boolean);
}

/** Windows-only foreground window fullscreen & process check (zero extra installs). */
async function windowsForeground({ env = process.env, platform = process.platform, runFn = defaultRun } = {}) {
  if (env.COD_FAKE_FOREGROUND != null) {
    try {
      const j = JSON.parse(env.COD_FAKE_FOREGROUND);
      return j ? { processName: normName(j.processName), fullscreen: !!j.fullscreen } : null;
    } catch {
      return null;
    }
  }
  if (platform !== "win32") return null;
  const ps = `Add-Type @'
using System; using System.Runtime.InteropServices;
public static class CodFg {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MI { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr m, ref MI mi);
  public static string Info() {
    IntPtr h = GetForegroundWindow(); if (h == IntPtr.Zero) return "";
    uint pid = 0; GetWindowThreadProcessId(h, out pid);
    RECT r; if (!GetWindowRect(h, out r)) return pid + "|0";
    MI mi = new MI(); mi.cbSize = Marshal.SizeOf(typeof(MI));
    IntPtr m = MonitorFromWindow(h, 2);
    bool fs = false;
    if (m != IntPtr.Zero && GetMonitorInfo(m, ref mi)) {
      fs = (r.R - r.L) >= (mi.rcMonitor.R - mi.rcMonitor.L) && (r.B - r.T) >= (mi.rcMonitor.B - mi.rcMonitor.T);
    }
    return pid + "|" + (fs ? "1" : "0");
  }
}
'@
$info = [CodFg]::Info()
if ($info) {
  $p = $info.Split("|")
  $proc = Get-Process -Id ([int]$p[0]) -ErrorAction SilentlyContinue
  $name = if ($proc) { $proc.ProcessName + ".exe" } else { "" }
  Write-Output ($name + "|" + $p[1])
}`;
  const out = await runFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], 8000);
  if (!out || !out.trim()) return null;
  const [name, fsFlag] = out.trim().split("|");
  return { processName: normName(name), fullscreen: fsFlag === "1" };
}

function matchesWatchlist(name, watchSet) {
  if (!name || !watchSet.size) return false;
  if (watchSet.has(name)) return true;
  if (name.endsWith(".exe") && watchSet.has(name.slice(0, -4))) return true;
  if (!name.endsWith(".exe") && watchSet.has(name + ".exe")) return true;
  return false;
}

/**
 * Inspect live GPU & process activity to decide whether a game or heavy non-COD GPU app is active.
 * Never mistakes COD's own processes or local inference backends for a game.
 */
async function detectActivity({ config = {}, env = process.env, runningCodJobs = 0, ownPids = [], probes = {} } = {}) {
  const g = (config && config.gaming) || {};
  const nvidiaBin = env.COD_NVIDIA_SMI_BIN || config.nvidiaSmi || "nvidia-smi";
  const utilThreshold = Number.isFinite(Number(g.gpuUtilThresholdPct)) ? Number(g.gpuUtilThresholdPct) : 35;
  const vramThresholdMb = Number.isFinite(Number(g.vramOtherProcessMb)) ? Number(g.vramOtherProcessMb) : 512;
  const watchSet = new Set((g.gameProcesses || []).map(normName).filter(Boolean));
  const ownPidSet = new Set([process.pid, ...(ownPids || [])].map(Number).filter((x) => Number.isFinite(x) && x > 0));

  const listGpusFn = probes.listGpus || (() => GPU.listGpus({ env, nvidiaSmi: nvidiaBin }));
  const nvProcsFn = probes.nvProcesses || (() => queryNvidiaProcesses({ bin: nvidiaBin, env, runFn: probes.runFn || defaultRun }));
  const osProcsFn = probes.osProcesses || (() => listRunningProcesses({ env, platform: probes.platform || process.platform, runFn: probes.runFn || defaultRun }));
  const fgFn = probes.foreground || (() => windowsForeground({ env, platform: probes.platform || process.platform, runFn: probes.runFn || defaultRun }));

  const [gpus, nvProcs, osProcs, fg] = await Promise.all([
    Promise.resolve().then(listGpusFn).catch(() => []),
    Promise.resolve().then(nvProcsFn).catch(() => []),
    Promise.resolve().then(osProcsFn).catch(() => []),
    Promise.resolve().then(fgFn).catch(() => null),
  ]);

  const reasons = [];
  const graphicsApps = [];
  const computeApps = [];
  const watchlistHits = new Set();

  for (const p of nvProcs || []) {
    if (ownPidSet.has(Number(p.pid))) continue;
    const name = normName(p.name || p.rawName);
    if (OWN_OR_SYSTEM_PROCS.has(name)) continue;
    const isGraphics = String(p.type || "").includes("G");
    const isWatched = matchesWatchlist(name, watchSet);
    if (isWatched) watchlistHits.add(name);
    if (isGraphics) {
      graphicsApps.push({ pid: p.pid, name, vramMb: Number(p.vramMb) || 0 });
      if (isWatched || (Number(p.vramMb) || 0) >= vramThresholdMb) {
        reasons.push(`GPU graphics app ${name || "pid " + p.pid} (${Number(p.vramMb) || 0} MB VRAM)`);
      }
    } else {
      computeApps.push({ pid: p.pid, name, vramMb: Number(p.vramMb) || 0 });
      if (isWatched) reasons.push(`watched GPU app ${name}`);
    }
  }

  for (const name of osProcs || []) {
    const n = normName(name);
    if (OWN_OR_SYSTEM_PROCS.has(n)) continue;
    if (matchesWatchlist(n, watchSet) && !watchlistHits.has(n)) {
      watchlistHits.add(n);
      reasons.push(`watched game/app ${n}`);
    }
  }

  if (fg && fg.fullscreen && fg.processName && !OWN_OR_SYSTEM_PROCS.has(normName(fg.processName))) {
    reasons.push(`fullscreen app ${normName(fg.processName)}`);
  }

  const maxGpuUtilPct = (gpus || []).length ? Math.max(...gpus.map((x) => Number(x.utilPct) || 0)) : 0;
  if (runningCodJobs === 0 && maxGpuUtilPct >= utilThreshold) {
    reasons.push(`GPU busy (${maxGpuUtilPct}% >= ${utilThreshold}%)`);
  }

  return {
    active: reasons.length > 0,
    reasons,
    signals: {
      graphicsApps,
      computeApps,
      watchlistHits: [...watchlistHits],
      foreground: fg || null,
      maxGpuUtilPct,
    },
  };
}

module.exports = {
  OWN_OR_SYSTEM_PROCS,
  normName,
  parsePmon,
  parseComputeApps,
  queryNvidiaProcesses,
  listRunningProcesses,
  windowsForeground,
  detectActivity,
};
