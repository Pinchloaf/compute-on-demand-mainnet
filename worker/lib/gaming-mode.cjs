"use strict";
// Gaming PC VRAM Unload & Pause Mode state machine.
// Keeps its live state in gaming-state.json (COD_WORKER_HOME), completely separate from the owner's
// manual pause in control.json so auto-resume after gaming can NEVER clear a manual owner pause.
const C = require("./config.cjs");
const ACT = require("./gpu-activity.cjs");
const VU = require("./vram-unload.cjs");

const STATE_FILE = "gaming-state.json";

function readGamingState(env = process.env) {
  const s = C.read(STATE_FILE, null, env);
  if (!s || typeof s !== "object") return null;
  return {
    enabled: !!s.enabled,
    state: s.state || "active",
    paused: !!s.paused,
    reason: s.reason || null,
    parkedModels: Array.isArray(s.parkedModels) ? s.parkedModels : [],
    parkedAt: s.parkedAt || null,
    lastJobAt: Number(s.lastJobAt) || 0,
    detectStreak: Number(s.detectStreak) || 0,
    clearSince: s.clearSince || null,
    updatedAt: s.updatedAt || null,
  };
}

function writeGamingState(env, state) {
  try {
    C.write(STATE_FILE, { ...state, updatedAt: new Date().toISOString() }, env);
  } catch {
    // read-only worker home: keep state in memory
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
    writeGamingState(this.env, this.state);
  }

  start() {
    if (this.timer) return;
    const { gaming } = this.settings();
    this.state.enabled = gaming.enabled;
    this.state.state = "active";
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
    if (this._reloading) return this._reloading;
    const t0 = this.now();
    const { config, gaming } = this.settings();
    this._reloading = (async () => {
      const res = await this.#reloadParked(config, gaming, modelId || null);
      if (!res.ok) {
        const msg = (res.failed || []).map((f) => `${f.publicId}: ${f.error}`).join("; ") || "reload failed";
        throw Object.assign(new Error(`could not reload parked model ${modelId || ""}: ${msg}`), { code: "reload_failed" });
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
  writeGamingState,
  clearGamingState,
  gamingSettings,
  GamingMonitor,
};
