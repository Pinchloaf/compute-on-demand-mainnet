"use strict";
// Gaming PC VRAM Unload & Pause Mode state machine.
// Keeps its live state in gaming-state.json (COD_WORKER_HOME), completely separate from the owner's
// manual pause in control.json so auto-resume after gaming can NEVER clear a manual owner pause.
const C = require("./config.cjs");
const ACT = require("./gpu-activity.cjs");
const VU = require("./vram-unload.cjs");

const STATE_FILE = "gaming-state.json";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// gaming-state.json is rewritten every poll. It is owner-only (0600), written atomically through a fresh random temp file
// opened with O_EXCL|O_NOFOLLOW (a planted symlink or leftover temp file is never followed or overwritten), and a symlinked
// state file is never read or replaced.
const STALE_MIN_MS = 60000;

function statePath(env) {
  return C.file(STATE_FILE, env);
}

function readGamingState(env = process.env) {
  const f = statePath(env);
  let st;
  try {
    st = fs.lstatSync(f);
  } catch {
    return null;
  }
  if (!st.isFile()) return null; // symlink, directory, fifo: ignore (fail safe: not paused)
  let s;
  try {
    s = C.read(STATE_FILE, null, env);
  } catch {
    return null; // damaged JSON must not break admission for every job (it used to throw bad_config)
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) return null;
  return {
    enabled: !!s.enabled,
    state: typeof s.state === "string" ? s.state : "active",
    paused: !!s.paused,
    reason: typeof s.reason === "string" ? s.reason.slice(0, 300) : null,
    parkedModels: Array.isArray(s.parkedModels) ? s.parkedModels.filter((m) => m && typeof m === "object" && typeof m.publicId === "string") : [],
    parkedAt: s.parkedAt || null,
    lastJobAt: Number(s.lastJobAt) || 0,
    detectStreak: Number(s.detectStreak) || 0,
    clearSince: s.clearSince || null,
    updatedAt: s.updatedAt || null,
    pid: Number(s.pid) || null,
    pollIntervalSec: Number(s.pollIntervalSec) || null,
  };
}

function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

/**
 * Live gaming pause as seen by admission (provider gate and hub daemon). A pause only counts while the provider process
 * that wrote it is still alive and still refreshing the file: if the provider crashed or was killed while paused, the
 * leftover file must not keep this PC paused forever.
 */
function gamingPauseActive(env = process.env, now = Date.now()) {
  const gs = readGamingState(env);
  if (!gs || !gs.enabled || !gs.paused) return false;
  if (!pidAlive(gs.pid)) return false;
  const t = Date.parse(gs.updatedAt || "");
  if (!Number.isFinite(t)) return false;
  const poll = gs.pollIntervalSec && gs.pollIntervalSec > 0 ? gs.pollIntervalSec : 5;
  // Generous: a tick can spend minutes unloading several models before it persists again. A dead writer pid is the main
  // crash signal; the heartbeat only bounds a pause whose pid was reused by an unrelated process.
  const staleMs = Math.max(10 * 60000, poll * 6 * 1000 + 30000);
  if (now - t > staleMs) return false;
  return true;
}

function writeGamingState(env, state) {
  let tmp = null;
  try {
    const dir = C.home(env);
    fs.mkdirSync(dir, { recursive: true });
    const p = statePath(env);
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return; // never replace through / onto a symlink
    } catch {}
    tmp = path.join(dir, STATE_FILE + "." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp");
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(tmp, flags, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...state, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2));
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, p);
    tmp = null;
    try {
      fs.chmodSync(p, 0o600);
    } catch {}
  } catch {
    // read-only worker home: keep state in memory
  } finally {
    if (tmp) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

function clearGamingState(env = process.env) {
  writeGamingState(env, {
    enabled: false,
    state: "active",
    paused: false,
    reason: null,
    parkedModels: [],
    parkedAt: null,
    lastJobAt: Date.now(),
    detectStreak: 0,
    clearSince: null,
  });
}

function gamingSettings(env = process.env, config = null) {
  const cfg = config || C.loadConfig(env);
  const g = (cfg && cfg.gaming) || {};
  const enabled = env.COD_GAMING_MODE === "1" ? true : env.COD_GAMING_MODE === "0" ? false : !!g.enabled;
  const num = (v, min, max, d) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : d);
  return {
    ...g,
    enabled,
    unloadAfterIdleMin: num(env.COD_GAMING_IDLE_MIN, 0, 1440, num(g.unloadAfterIdleMin, 0, 1440, 10)),
    pauseWhileGaming: env.COD_GAMING_PAUSE === "0" ? false : g.pauseWhileGaming !== false,
    pollIntervalSec: num(env.COD_GAMING_POLL_SEC, 1, 300, num(g.pollIntervalSec, 1, 300, 5)),
    detectHits: Math.round(num(g.detectHits, 1, 20, 2)),
    resumeCooldownSec: num(env.COD_GAMING_COOLDOWN_SEC, 0, 3600, num(g.resumeCooldownSec, 0, 3600, 120)),
    gpuUtilThresholdPct: num(g.gpuUtilThresholdPct, 5, 100, 35),
    vramOtherProcessMb: num(g.vramOtherProcessMb, 64, 65536, 512),
    reloadBudgetSec: num(g.reloadBudgetSec, 5, 600, 45),
    unloadComfyUi: !!g.unloadComfyUi,
    managedLlamaServer: !!g.managedLlamaServer,
  };
}

class GamingMonitor {
  constructor({
    env = process.env,
    configFn = null,
    getRunningCount = () => 0,
    getHeldCount = () => 0,
    getHostingCount = () => 0,
    getOfferedModels = () => [],
    getLmsProbe = () => null,
    onStateChange = () => {},
    onParkChange = () => {},
    detectFn = null,
    unloadFn = null,
    reloadFn = null,
    managedServer = null,
    now = () => Date.now(),
    log = () => {},
  } = {}) {
    this.env = env;
    this.configFn = configFn || (() => C.loadConfig(this.env));
    this.getRunningCount = getRunningCount;
    this.getHeldCount = getHeldCount;
    this.getHostingCount = getHostingCount;
    this.getOfferedModels = getOfferedModels;
    this.getLmsProbe = getLmsProbe;
    this.onStateChange = onStateChange;
    this.onParkChange = onParkChange;
    this.detectFn = detectFn || ((opts) => ACT.detectActivity(opts));
    this.unloadFn = unloadFn || ((opts) => VU.unloadModels(opts));
    this.reloadFn = reloadFn || ((opts) => VU.reloadModels(opts));
    this.managedServer = managedServer;
    this.now = now;
    this.log = log;

    this.timer = null;
    this._ticking = null;
    this._reloading = null;
    this.state = {
      enabled: false,
      state: "active", // "active" | "idle_unloaded" | "gaming_paused" | "cooldown"
      paused: false,
      reason: null,
      parkedModels: [],
      parkedAt: null,
      lastJobAt: this.now(),
      detectStreak: 0,
      clearSince: null,
    };
  }

  settings() {
    const cfg = this.configFn();
    return { config: cfg, gaming: gamingSettings(this.env, cfg) };
  }

  reloadBudgetSec() {
    return this.settings().gaming.reloadBudgetSec;
  }

  getParkedModels() {
    return [...this.state.parkedModels];
  }

  isParked(modelId) {
    if (!modelId) return this.state.parkedModels.length > 0;
    return this.state.parkedModels.some((m) => m.publicId === modelId || m.backendId === modelId);
  }

  noteJobActivity() {
    this.state.lastJobAt = this.now();
    this.#persist();
  }

  #persist() {
    let poll = 5;
    try {
      poll = this.settings().gaming.pollIntervalSec;
    } catch {}
    writeGamingState(this.env, { ...this.state, pollIntervalSec: poll });
  }

  start() {
    if (this.timer) return;
    const { gaming } = this.settings();
    // A previous run that crashed or was killed while idle-unloaded left its offered models unloaded on the backend.
    // Remember them as parked so they stay advertised and are reloaded before the next job (instead of vanishing
    // from offers and failing with "model not loaded").
    if (gaming.enabled && !this.state.parkedModels.length) {
      const prev = readGamingState(this.env);
      if (prev && prev.enabled && prev.parkedModels.length) {
        this.state.parkedModels = prev.parkedModels.map((m) => ({ publicId: m.publicId, backendId: typeof m.backendId === "string" ? m.backendId : m.publicId, details: m.details && typeof m.details === "object" ? m.details : null }));
        this.state.parkedAt = prev.parkedAt || this.now();
        this.state.state = "idle_unloaded";
      }
    }
    this.state.enabled = gaming.enabled;
    if (!this.state.parkedModels.length) this.state.state = "active";
    this.state.paused = false;
    this.state.reason = null;
    this.state.detectStreak = 0;
    this.state.clearSince = null;
    this.state.lastJobAt = this.now();
    this.#persist();
    const intervalMs = Math.max(1000, gaming.pollIntervalSec * 1000);
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log(`[gaming] tick error: ${e.message}`));
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.state.paused) {
      this.state.paused = false;
      this.state.state = "active";
      this.state.reason = null;
      this.#persist();
    }
  }

  async tick() {
    if (this._ticking) return this._ticking;
    this._ticking = this.#tickInner().finally(() => {
      this._ticking = null;
    });
    return this._ticking;
  }

  async #unloadOffered(config, gaming, triggerReason) {
    const offered = (await Promise.resolve(this.getOfferedModels())) || [];
    if (!offered.length) return [];
    const res = await this.unloadFn({
      models: offered,
      config,
      lmsProbe: this.getLmsProbe(),
      gamingCfg: gaming,
      env: this.env,
      managedServer: this.managedServer,
    });
    if (res && res.unloaded && res.unloaded.length) {
      const existing = new Map(this.state.parkedModels.map((m) => [m.publicId, m]));
      for (const u of res.unloaded) existing.set(u.publicId, { publicId: u.publicId, backendId: u.backendId, details: u.details || null });
      this.state.parkedModels = [...existing.values()];
      this.state.parkedAt = this.now();
      this.log(`[gaming] unloaded ${res.unloaded.length} offered model(s) (${triggerReason}): ${res.unloaded.map((m) => m.publicId).join(", ")}`);
      this.onParkChange(this.getParkedModels());
    } else if (res && res.failed && res.failed.length) {
      this.log(`[gaming] could not unload model(s): ${res.failed.map((f) => `${f.publicId}: ${f.error}`).join("; ")}`);
    }
    return (res && res.unloaded) || [];
  }

  async #reloadParked(config, gaming, onlyModelId = null) {
    const targets = onlyModelId
      ? this.state.parkedModels.filter((m) => m.publicId === onlyModelId || m.backendId === onlyModelId)
      : [...this.state.parkedModels];
    if (!targets.length) return { ok: true, reloaded: [], failed: [] };
    const res = await this.reloadFn({
      models: targets,
      config,
      lmsProbe: this.getLmsProbe(),
      gamingCfg: gaming,
      env: this.env,
      managedServer: this.managedServer,
    });
    const okIds = new Set(((res && res.reloaded) || []).map((m) => m.publicId));
    if (okIds.size) {
      this.state.parkedModels = this.state.parkedModels.filter((m) => !okIds.has(m.publicId));
      if (!this.state.parkedModels.length) this.state.parkedAt = null;
      this.log(`[gaming] reloaded ${okIds.size} parked model(s): ${[...okIds].join(", ")}`);
      this.onParkChange(this.getParkedModels());
    }
    return res || { ok: false, reloaded: [], failed: targets.map((m) => ({ ...m, error: "no reload response" })) };
  }

  async #tickInner() {
    const { config, gaming } = this.settings();
    if (!gaming.enabled) {
      if (this.state.enabled || this.state.paused) {
        this.state.enabled = false;
        this.state.state = "active";
        this.state.paused = false;
        this.state.reason = null;
        this.state.detectStreak = 0;
        this.state.clearSince = null;
        this.#persist();
        this.onStateChange({ ...this.state });
      }
      return this.state;
    }

    this.state.enabled = true;
    const running = Number(this.getRunningCount()) || 0;
    const hosting = Number(this.getHostingCount()) || 0;
    const held = Number(this.getHeldCount()) || 0;
    const inFlight = running + hosting;
    const busy = inFlight + held > 0;

    // 1. Gaming / active GPU-use detection with hysteresis & cooldown
    if (gaming.pauseWhileGaming) {
      const det = await this.detectFn({ config: { ...config, gaming }, env: this.env, runningCodJobs: inFlight });
      if (det && det.active) {
        this.state.detectStreak += 1;
        this.state.clearSince = null;
        const reason = (det.reasons || []).join("; ") || "active GPU use";
        if (this.state.detectStreak >= gaming.detectHits) {
          const wasPaused = this.state.paused;
          this.state.state = "gaming_paused";
          this.state.paused = true;
          this.state.reason = reason;
          this.#persist();
          if (!wasPaused) {
            this.log(`[gaming] pausing new jobs (${reason})`);
            this.onStateChange({ ...this.state });
          }
          // Unload offered models only once no COD job/hold/session is in flight.
          if (!busy && !this._reloading) {
            await this.#unloadOffered(config, gaming, "gaming detected");
            this.#persist();
          }
        } else {
          this.#persist();
        }
        return this.state;
      }

      // No gaming detected on this tick
      this.state.detectStreak = 0;
      if (this.state.state === "gaming_paused" || this.state.state === "cooldown") {
        if (!this.state.clearSince) {
          this.state.clearSince = this.now();
          this.state.state = "cooldown";
          this.state.paused = true;
          this.#persist();
          this.onStateChange({ ...this.state });
        }
        const elapsedSec = (this.now() - this.state.clearSince) / 1000;
        if (elapsedSec >= gaming.resumeCooldownSec) {
          // Reload parked models before resuming, if any are parked.
          if (this.state.parkedModels.length > 0 && !this._reloading) {
            const rr = await this.#reloadParked(config, gaming);
            if (!rr.ok && rr.failed && rr.failed.length) {
              this.log(`[gaming] resume reload incomplete: ${rr.failed.map((f) => `${f.publicId}: ${f.error}`).join("; ")}`);
            }
          }
          this.state.paused = false;
          this.state.reason = null;
          this.state.clearSince = null;
          this.state.lastJobAt = this.now();
          this.state.state = this.state.parkedModels.length > 0 ? "idle_unloaded" : "active";
          this.#persist();
          this.log("[gaming] cooldown complete; resuming offers");
          this.onStateChange({ ...this.state });
        }
        return this.state;
      }
    }

    // 2. Idle VRAM unload (never while a job, hold, or hosting session is active)
    if (gaming.unloadAfterIdleMin > 0 && !busy && !this._reloading && this.state.state === "active") {
      const idleMs = this.now() - (this.state.lastJobAt || 0);
      if (idleMs >= gaming.unloadAfterIdleMin * 60000) {
        const unloaded = await this.#unloadOffered(config, gaming, `idle ${gaming.unloadAfterIdleMin}m`);
        if (unloaded.length > 0) {
          this.state.state = "idle_unloaded";
          this.state.paused = false;
          this.#persist();
          this.onStateChange({ ...this.state });
        }
      }
    }

    return this.state;
  }

  /**
   * Ensure a parked model is reloaded before running a job. Serialized so concurrent calls wait on one reload.
   */
  async ensureModelLoaded(modelId) {
    if (!this.isParked(modelId)) return { reloaded: false, elapsedMs: 0 };
    if (this._reloading) {
      // Another reload is running. It may be for a different parked model, so wait for it and re-check this one.
      await this._reloading.catch(() => {});
      return this.ensureModelLoaded(modelId);
    }
    const t0 = this.now();
    const { config, gaming } = this.settings();
    this._reloading = (async () => {
      const res = await this.#reloadParked(config, gaming, modelId || null);
      if (!res.ok) {
        const msg = (res.failed || []).map((f) => `${f.publicId}: ${f.error}`).join("; ") || "reload failed";
        // The detail can name local commands, paths or backend URLs: keep it in the owner's log, not in the buyer's error.
        this.log(`[gaming] reload failed for parked model ${modelId || ""}: ${msg}`);
        throw Object.assign(new Error("could not reload the parked model"), { code: "reload_failed" });
      }
      this.state.lastJobAt = this.now();
      if (!this.state.parkedModels.length && !this.state.paused) this.state.state = "active";
      this.#persist();
      return { reloaded: true, elapsedMs: Math.max(0, this.now() - t0) };
    })().finally(() => {
      this._reloading = null;
    });
    return this._reloading;
  }
}

module.exports = {
  STATE_FILE,
  readGamingState,
  gamingPauseActive,
  writeGamingState,
  clearGamingState,
  gamingSettings,
  GamingMonitor,
};
