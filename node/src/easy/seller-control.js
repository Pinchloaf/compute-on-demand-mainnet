// Seller controls shared by LM Studio's chat (MCP seller_* tools), the tray and the CLI. The seller itself is a
// separate background process (cli.js seller): these functions only read its status file and write the owner
// control file / ask file it watches, or start it. Nothing here can widen what the owner consented to:
// pause / stop / resume / start only switch selling on and off inside the consent, prices cannot go below the
// owner's floor, and changing the limits or the floor needs the owner passphrase in the setup app.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { C, OPS, GM, MM } from "../shared.js";
import { saveAsk } from "../provider.js";
import { readJson, writeJson, settings } from "./paths.js";
import { updateStatus } from "./updates.js";

export const MAX_ASK_RATIO = 10;
const workerEnv = (L) => ({ ...process.env, COD_WORKER_HOME: L.sellerWorker });

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
export function runningPid(L) {
  const pid = Number((readJson(L.sellerPid, null) || {}).pid || 0);
  return pidAlive(pid) ? pid : 0;
}
export function control(L) {
  return C.read("control.json", {}, workerEnv(L)) || {};
}
function setControl(L, patch) {
  const c = control(L);
  C.write("control.json", { ...c, ...patch, changedAt: new Date().toISOString() }, workerEnv(L));
  return { ...c, ...patch };
}

export function consentSummary(L) {
  const c = C.read("consent.json", null, workerEnv(L));
  if (!c) return null;
  const p = C.effectivePolicy(workerEnv(L));
  return { approvedBy: c.consentedBy, approvedAt: c.consentedAt, allowedJobTypes: p.allowedJobTypes, maxConcurrentJobs: p.maxConcurrentJobs, idleOnly: p.idleOnly, maxJobsPerDay: p.maxJobsPerDay, minAskRatio: p.minAskRatio };
}

export function status(L) {
  const st = readJson(L.sellerStatus, {}) || {};
  const pid = runningPid(L);
  const c = control(L);
  const consent = consentSummary(L);
  const asks = readJson(L.askFile, {}) || {};
  const sellOn = !!(settings(L).mode || {}).sell;
  const gCfg = GM.gamingSettings(workerEnv(L));
  const gState = GM.readGamingState(workerEnv(L));
  const gamingPaused = !!(gState && gState.enabled && gState.paused);
  let state;
  if (!consent) state = "not_set_up";
  else if (c.stopped) state = pid ? "stopping" : "stopped";
  else if (!pid) state = "not_running";
  else if (c.paused) state = "paused";
  else if (gamingPaused) state = "paused_gaming";
  else state = st.state || "starting";
  return {
    state,
    selling: state === "earning",
    sellEnabledInSetup: sellOn,
    pid: pid || null,
    paused: !!c.paused,
    stopped: !!c.stopped,
    lmStudio: st.lmStudio || null,
    modelsOffered: state === "stopped" || state === "not_running" || state === "not_set_up" ? [] : (st.models || []),
    wallet: st.wallet || null,
    peerId: st.peerId || null,
    listen: st.listen || null,
    lastError: st.error || null,
    updatedAt: st.updatedAt || null,
    asks: { default: asks.defaultAskRatio ?? null, perTool: asks.askRatios || {} },
    limits: consent,
    gaming: {
      enabled: !!gCfg.enabled,
      unloadAfterIdleMin: gCfg.unloadAfterIdleMin,
      pauseWhileGaming: !!gCfg.pauseWhileGaming,
      state: gState ? gState.state : "active",
      paused: gamingPaused,
      reason: gamingPaused ? gState.reason : null,
      parkedModels: gState && Array.isArray(gState.parkedModels) ? gState.parkedModels.map((m) => m.publicId || m) : [],
    },
    mining: (() => { const m = miningStatus(L); const { pauseCmd, resumeCmd, ...rest } = m; return rest; })(),
    updates: updateStatus(L),
    note: !consent ? "Selling is not set up on this PC. The owner runs the Compute on Demand setup app (Start menu) first." : state === "not_running" ? "The seller is not running. Use seller_start, or sign out and in again (it starts at login)." : undefined,
  };
}

export function pause(L, reason = "paused from chat") {
  if (!consentSummary(L)) throw Object.assign(new Error("Selling is not set up on this PC (run the setup app first)"), { code: "not_set_up" });
  OPS.setPaused(workerEnv(L), true, reason);
  return { paused: true, note: "No new jobs are accepted; a job already running finishes. seller_resume takes jobs again." };
}
export function resume(L) {
  if (!consentSummary(L)) throw Object.assign(new Error("Selling is not set up on this PC (run the setup app first)"), { code: "not_set_up" });
  OPS.setPaused(workerEnv(L), false);
  const running = !!runningPid(L);
  if (!running) return { paused: false, running: false, note: "Resumed, but the seller process is not running: call seller_start." };
  const st = status(L);
  if (st.selling) return { paused: false, running: true, note: "Taking jobs again." };
  if (st.state === "waiting_for_lmstudio") return { paused: false, running: true, selling: false, note: "Pause cleared; the seller is still waiting for LM Studio." };
  return { paused: false, running: true, selling: false, note: `Pause cleared; seller state is ${st.state}.` };
}
/** Stop the background seller (it exits within a few seconds). Stays stopped across restarts until seller_start. */
export function stop(L) {
  setControl(L, { stopped: true });
  return { stopped: true, wasRunning: !!runningPid(L), note: "The seller shuts down within a few seconds and stays off (also after a restart) until seller_start." };
}

/** Clear stop / pause without launching anything (the tray then starts its restarting launcher). */
export function enable(L) {
  if (!consentSummary(L)) throw Object.assign(new Error("Selling is not set up on this PC (run the setup app first)"), { code: "not_set_up" });
  setControl(L, { stopped: false, paused: false });
  return { stopped: false, paused: false, running: !!runningPid(L) };
}
/** Start selling: clear stop/pause and launch the background seller if it is not running. */
export function start(L, { spawnFn = spawnSeller } = {}) {
  if (!consentSummary(L)) throw Object.assign(new Error("Selling is not set up on this PC. The owner runs the setup app (approve limits, choose a passphrase) first; that cannot be done from chat."), { code: "not_set_up" });
  setControl(L, { stopped: false, paused: false });
  const pid = runningPid(L);
  if (pid) return { started: false, alreadyRunning: true, pid };
  const child = spawnFn(L);
  return { started: true, pid: child && child.pid, note: "The seller is starting: it waits for LM Studio's server, then registers and takes jobs (seller_status shows progress)." };
}
export function spawnSeller(L) {
  fs.mkdirSync(L.seller, { recursive: true });
  // Windows with start-at-login: run it under the same restarting hidden launcher the login shortcut uses
  const vbs = path.join(L.appRoot, "installer", "windows", "seller-hidden.vbs");
  if (process.platform === "win32" && settings(L).autostart && fs.existsSync(vbs)) {
    const child = spawn("wscript.exe", [vbs, process.execPath, L.easyCli, L.data], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return child;
  }
  const fd = fs.openSync(L.sellerLog, "a");
  const child = spawn(process.execPath, [L.easyCli, "seller"], { env: { ...process.env, COD_EASY_HOME: L.data }, detached: true, stdio: ["ignore", fd, fd], windowsHide: true });
  child.unref();
  fs.closeSync(fd);
  return child;
}

/** Minimum price as a ratio of the list price, for one tool, one model (tool@model) or all ("*"); never below the owner floor. */
export function setPrice(L, tool, ratio) {
  const c = consentSummary(L);
  if (!c) throw Object.assign(new Error("Selling is not set up on this PC"), { code: "not_set_up" });
  const t = String(tool || "").trim();
  const base = t.split("@")[0];
  if (t !== "*" && !c.allowedJobTypes.includes(base)) throw Object.assign(new Error(`tool must be "*" or one of the job types the owner allowed: ${c.allowedJobTypes.join(", ")} (optionally "llm_chat@<model id>")`), { code: "bad_tool" });
  const r = Number(ratio);
  const floor = Number(c.minAskRatio) || 0;
  if (!Number.isFinite(r) || r < floor) throw Object.assign(new Error(`ratio ${ratio} is below the owner's floor of ${floor}x the list price; only the owner can lower the floor (setup app)`), { code: "below_floor" });
  if (r > MAX_ASK_RATIO) throw Object.assign(new Error(`ratio must be at most ${MAX_ASK_RATIO}x the list price`), { code: "too_high" });
  saveAsk(L.askFile, t, r);
  const m = readJson(L.askFile, {}) || {};
  if (t === "*") {
    // '*' means every allowed tool, not only the fallback default: seeded per-tool asks would otherwise stay in force.
    m.askRatios = m.askRatios || {};
    for (const allowed of c.allowedJobTypes) m.askRatios[allowed] = r;
    for (const key of Object.keys(m.askRatios)) {
      const keyTool = key.includes("@") ? key.slice(0, key.indexOf("@")) : key;
      if (c.allowedJobTypes.includes(keyTool)) m.askRatios[key] = r;
    }
    writeJson(L.askFile, m);
  }
  return { tool: t, ratio: r, floor, asks: { default: m.defaultAskRatio ?? null, perTool: m.askRatios || {} }, note: "Saved; a running seller picks it up within seconds." };
}

/** What the SELLER wallet earned (on-chain events). */
export async function earnings(L, net) {
  const { AgentWallet } = await import("../wallet.js");
  const w = new AgentWallet({ home: path.join(L.seller, "wallet"), env: process.env });
  if (!w.exists()) throw Object.assign(new Error("No seller wallet yet (run the setup app)"), { code: "no_wallet" });
  const { chainProvider } = await import("../context.js");
  const { earningsSummary } = await import("../onboarding.js");
  const chain = await chainProvider(net.chain);
  return earningsSummary(chain, net.chain, await w.address());
}

/** Read current Gaming PC mode config + live state. */
export function gamingStatus(L) {
  const env = workerEnv(L);
  const gCfg = GM.gamingSettings(env);
  const gState = GM.readGamingState(env);
  return {
    enabled: !!gCfg.enabled,
    unloadAfterIdleMin: gCfg.unloadAfterIdleMin,
    pauseWhileGaming: !!gCfg.pauseWhileGaming,
    resumeCooldownSec: gCfg.resumeCooldownSec,
    state: gState ? gState.state : "active",
    paused: !!(gState && gState.enabled && gState.paused),
    reason: gState && gState.paused ? gState.reason : null,
    parkedModels: gState && Array.isArray(gState.parkedModels) ? gState.parkedModels.map((m) => m.publicId || m) : [],
  };
}

/** Save Gaming PC mode config (config.json only; never touches owner consent or manual pause). */
export function setGaming(L, patchObj = {}) {
  const env = workerEnv(L);
  const cur = C.loadConfig(env);
  const prev = cur.gaming || {};
  const next = { ...prev };
  if (patchObj.enabled != null) next.enabled = !!patchObj.enabled;
  if (patchObj.pauseWhileGaming != null) next.pauseWhileGaming = !!patchObj.pauseWhileGaming;
  if (patchObj.unloadAfterIdleMin != null && Number.isFinite(Number(patchObj.unloadAfterIdleMin))) {
    next.unloadAfterIdleMin = Math.max(0, Math.min(1440, Number(patchObj.unloadAfterIdleMin)));
  }
  if (patchObj.resumeCooldownSec != null && Number.isFinite(Number(patchObj.resumeCooldownSec))) {
    next.resumeCooldownSec = Math.max(0, Math.min(3600, Number(patchObj.resumeCooldownSec)));
  }
  C.write("config.json", { ...cur, gaming: next }, env);
  if (!next.enabled) GM.clearGamingState(env);
  return gamingStatus(L);
}

/** Seller writes this; everyone else only reads it. */
export function writeStatus(L, patch) {
  const cur = readJson(L.sellerStatus, {}) || {};
  return writeJson(L.sellerStatus, { ...cur, ...patch, updatedAt: new Date().toISOString() }, { mode: 0o644 });
}


function commandList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "string" && v.trim()) return v;
  return [];
}

/** Read Mining Mode config + live state. Commands are returned as stored; callers must not log them. */
export function miningStatus(L) {
  const env = workerEnv(L);
  const cfg = MM.miningSettings(env);
  const st = MM.readMiningState(env) || MM.readMiningState({ ...env, COD_WORKER_HOME: undefined });
  return {
    enabled: !!cfg.enabled,
    preset: cfg.preset || "",
    pauseCmd: commandList(cfg.pauseCmd),
    resumeCmd: commandList(cfg.resumeCmd),
    resumeDelaySec: cfg.resumeDelaySec,
    maxLoadSec: cfg.maxLoadSec,
    watchdogMin: cfg.watchdogMin,
    presets: Object.fromEntries(Object.entries(MM.PRESETS).map(([k, v]) => [k, { label: v.label, note: v.note }])),
    state: st && st.enabled ? st.state : (cfg.enabled ? "mining" : "off"),
    jobsDoneToday: st && st.day === new Date().toISOString().slice(0, 10) ? st.jobsDoneToday : 0,
  };
}

export function setMining(L, patchObj = {}) {
  const env = workerEnv(L);
  const cur = C.loadConfig(env);
  const prev = cur.mining || {};
  const next = { ...prev };
  if (patchObj.enabled != null) next.enabled = !!patchObj.enabled;
  if (patchObj.preset != null) {
    const name = String(patchObj.preset || "").toLowerCase();
    if (name && !MM.PRESETS[name] && name !== "custom") throw Object.assign(new Error("unknown mining preset"), { code: "bad_mining" });
    next.preset = name === "custom" ? "" : name;
    if (MM.PRESETS[next.preset] && !commandList(patchObj.pauseCmd ?? next.pauseCmd).length && !commandList(patchObj.resumeCmd ?? next.resumeCmd).length) {
      next.pauseCmd = MM.PRESETS[next.preset].pauseCmd;
      next.resumeCmd = MM.PRESETS[next.preset].resumeCmd;
    }
  }
  if (patchObj.pauseCmd != null) next.pauseCmd = commandList(patchObj.pauseCmd);
  if (patchObj.resumeCmd != null) next.resumeCmd = commandList(patchObj.resumeCmd);
  if (patchObj.resumeDelaySec != null && Number.isFinite(Number(patchObj.resumeDelaySec))) next.resumeDelaySec = Math.max(0, Math.min(600, Number(patchObj.resumeDelaySec)));
  if (patchObj.maxLoadSec != null && Number.isFinite(Number(patchObj.maxLoadSec))) next.maxLoadSec = Math.max(1, Math.min(600, Number(patchObj.maxLoadSec)));
  if (patchObj.watchdogMin != null && Number.isFinite(Number(patchObj.watchdogMin))) next.watchdogMin = Math.max(1, Math.min(180, Number(patchObj.watchdogMin)));
  const check = MM.miningSettings(env, { mining: next });
  if (MM.asArgv(check.pauseCmd).length) {
    const vp = MM.validateCommand(check.pauseCmd, "pause command");
    if (!vp.ok) throw Object.assign(new Error(vp.error), { code: "bad_mining" });
  }
  if (MM.asArgv(check.resumeCmd).length) {
    const vr = MM.validateCommand(check.resumeCmd, "resume command");
    if (!vr.ok) throw Object.assign(new Error(vr.error), { code: "bad_mining" });
  }
  if (next.enabled) {
    if (!MM.asArgv(check.pauseCmd).length || !MM.asArgv(check.resumeCmd).length) throw Object.assign(new Error("Mining Mode needs a pause command and a resume command"), { code: "bad_mining" });
  }
  C.write("config.json", { ...cur, mining: next }, env, { secret: true });
  return miningStatus(L);
}
