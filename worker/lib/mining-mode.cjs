"use strict";
// Mining Mode: pause a GPU miner while this provider runs a Compute on Demand job, then resume it.
// Commands are argv arrays or a local HTTP request. They are never passed to a shell, and logs never include command text.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawnSync } = require("node:child_process");
const VU = require("./vram-unload.cjs");

const STATE_FILE = "mining-state.json";
const ESTIMATE_FILE = "mining-estimates.json";

const PRESETS = {
  trex: {
    label: "T-Rex",
    pauseCmd: ["GET", "http://127.0.0.1:4067/control?pause=true"],
    resumeCmd: ["GET", "http://127.0.0.1:4067/control?pause=false"],
    note: "T-Rex HTTP API on 127.0.0.1:4067. If the API uses a password, use custom commands that include the session id.",
  },
  bzminer: {
    label: "BzMiner",
    pauseCmd: ["POST", "http://127.0.0.1:4014/api/mining", "{\"action\":\"stop\"}"],
    resumeCmd: ["POST", "http://127.0.0.1:4014/api/mining", "{\"action\":\"start\"}"],
    note: "BzMiner dashboard API on port 4014. Uses stop/start because pause keeps GPU memory allocated.",
  },
};

const num = (v, min, max, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : d;
};

function homeDir(env = process.env) {
  return env.COD_WORKER_HOME || path.join(os.homedir(), ".cod-worker");
}
function statePath(env = process.env) { return path.join(homeDir(env), STATE_FILE); }
function estimatePath(env = process.env) { return path.join(homeDir(env), ESTIMATE_FILE); }
function sharedStatePath(env = process.env) {
  return path.join(env.COD_EASY_HOME || path.join(os.homedir(), ".compute-on-demand"), STATE_FILE);
}

function readJson(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { return null; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

function miningSettings(env = process.env, config = null) {
  let cfg = config;
  if (!cfg) {
    try { cfg = require("./config.cjs").loadConfig(env); } catch { cfg = {}; }
  }
  const m = (cfg && cfg.mining) || {};
  const presetName = String(m.preset || "").toLowerCase();
  const preset = PRESETS[presetName] || null;
  const pauseCmd = m.pauseCmd != null && !(Array.isArray(m.pauseCmd) && !m.pauseCmd.length) && m.pauseCmd !== "" ? m.pauseCmd : preset ? preset.pauseCmd : [];
  const resumeCmd = m.resumeCmd != null && !(Array.isArray(m.resumeCmd) && !m.resumeCmd.length) && m.resumeCmd !== "" ? m.resumeCmd : preset ? preset.resumeCmd : [];
  return {
    enabled: m.enabled === true,
    preset: preset ? presetName : "",
    pauseCmd,
    resumeCmd,
    resumeDelaySec: num(m.resumeDelaySec, 0, 600, 20),
    maxLoadSec: num(m.maxLoadSec, 1, 600, 60),
    watchdogMin: num(m.watchdogMin, 1, 180, 15),
    commandTimeoutSec: num(m.commandTimeoutSec, 1, 120, 20),
  };
}

function asArgv(cmd) {
  if (Array.isArray(cmd)) return cmd.map((x) => String(x));
  if (cmd && typeof cmd === "object" && cmd.url) {
    const method = String(cmd.method || "GET").toUpperCase();
    return cmd.body != null ? [method, String(cmd.url), typeof cmd.body === "string" ? cmd.body : JSON.stringify(cmd.body)] : [method, String(cmd.url)];
  }
  const parsed = VU.splitCommand(cmd);
  return parsed ? [parsed.bin, ...parsed.args] : [];
}

function httpRequest(argv) {
  if (!argv.length) return null;
  const head = argv[0].toUpperCase();
  if (/^https?:\/\//i.test(argv[0])) return { method: "GET", url: argv[0], body: null };
  if ((head === "GET" || head === "POST") && argv[1] && /^https?:\/\//i.test(argv[1])) {
    return { method: head, url: argv[1], body: argv.length > 2 ? argv.slice(2).join(" ") : null };
  }
  return null;
}

function localHttp(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function defaultExec(bin, args, opts) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: opts.timeout, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) => {
      resolve({ ok: !err, code: err ? err.code || 1 : 0, stdout: String(stdout || "") });
    });
  });
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe", "wscript", "cscript"]);

function validateCommand(cmd, label = "command") {
  const argv = asArgv(cmd);
  if (!argv.length) return { ok: false, error: label + " is empty" };
  const http = httpRequest(argv);
  if (http) {
    if (!localHttp(http.url)) return { ok: false, error: label + " must call a miner API on this computer (127.0.0.1, localhost or ::1)" };
    return { ok: true, argv, http };
  }
  const base = String(argv[0]).split(/[\\/]/).pop().toLowerCase();
  if (SHELLS.has(base)) return { ok: false, error: label + " must not be a shell" };
  if (argv.some((a) => /[&|<>^;$\r\n]/.test(a) || a.includes(String.fromCharCode(96)))) return { ok: false, error: label + " contains shell operators" };
  return { ok: true, argv, http: null };
}

async function runCommand(cmd, { timeoutMs = 20000, fetchFn = globalThis.fetch, execFn = null, label = "command" } = {}) {
  const v = validateCommand(cmd, label);
  if (!v.ok) return { ok: false, error: v.error };
  if (v.http) {
    const http = v.http;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchFn(http.url, {
        method: http.method,
        headers: http.body ? { "content-type": "application/json" } : undefined,
        body: http.method === "POST" ? http.body : undefined,
        signal: ac.signal,
      });
      if (!res.ok) return { ok: false, error: label + " failed: HTTP " + res.status };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: label + " failed: " + (e && e.name === "AbortError" ? "timed out" : "request failed") };
    } finally { clearTimeout(t); }
  }
  const r = await (execFn || defaultExec)(v.argv[0], v.argv.slice(1), { timeout: timeoutMs });
  if (!r || !r.ok) return { ok: false, error: label + " exited with an error" };
  return { ok: true };
}

function runCommandSync(cmd, timeoutMs = 15000) {
  const v = validateCommand(cmd, "command");
  if (!v.ok || v.http) return { ok: false, error: v.error };
  const r = spawnSync(v.argv[0], v.argv.slice(1), { timeout: timeoutMs, windowsHide: true, stdio: "ignore" });
  return { ok: !r.error && r.status === 0 };
}

async function freeVramMb(nvidiaSmi = "nvidia-smi", execFn = null) {
  const r = await (execFn || defaultExec)(nvidiaSmi, ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], { timeout: 8000 });
  if (!r || !r.ok) return null;
  const vals = String(r.stdout).split(/\r?\n/).map((s) => Number(String(s).trim())).filter((n) => Number.isFinite(n));
  if (!vals.length) return null;
  return Math.max(...vals);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function publicState(s) {
  if (!s || typeof s !== "object") return null;
  const states = new Set(["mining", "paused_for_job", "resuming", "off"]);
  return {
    enabled: s.enabled === true,
    state: states.has(s.state) ? s.state : "off",
    jobsDoneToday: Number.isFinite(Number(s.jobsDoneToday)) ? Math.max(0, Math.round(Number(s.jobsDoneToday))) : 0,
    day: typeof s.day === "string" ? s.day.slice(0, 10) : null,
    updatedAt: typeof s.updatedAt === "string" ? s.updatedAt : null,
    loadEstimateSec: Number.isFinite(Number(s.loadEstimateSec)) ? Number(s.loadEstimateSec) : null,
  };
}

function readMiningState(env = process.env) {
  const direct = publicState(readJson(statePath(env)));
  if (direct && direct.enabled) return direct;
  const shared = publicState(readJson(sharedStatePath(env)));
  return shared || direct;
}

class MiningMode {
  constructor({ env = process.env, log = () => {}, now = () => Date.now(), fetchFn = globalThis.fetch, execFn = null, vramFn = null, unloadFn = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.env = env;
    this.log = log;
    this.now = now;
    this.fetchFn = fetchFn;
    this.execFn = execFn;
    this.vramFn = vramFn;
    this.unloadFn = unloadFn;
    this.sleep = sleep;
    this.active = 0;
    this.paused = false;
    this.pausedAt = 0;
    this.state = "mining";
    this.graceTimer = null;
    this.watchTimer = null;
    this.chain = Promise.resolve();
    this.hooks = false;
    this.estimates = readJson(estimatePath(env)) || { loadSec: [], runSec: [] };
    this.jobsDay = new Date(this.now()).toISOString().slice(0, 10);
    this.jobsDoneToday = 0;
    const prev = readJson(statePath(env));
    if (prev && prev.day === this.jobsDay) this.jobsDoneToday = Number(prev.jobsDoneToday) || 0;
  }

  settings() { return miningSettings(this.env); }

  enqueue(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  rolling(list, fallback) {
    const xs = (list || []).filter((n) => Number.isFinite(n) && n >= 0).slice(-8);
    if (!xs.length) return fallback;
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  }

  loadEstimateSec() { return this.rolling(this.estimates.loadSec, Math.min(30, this.settings().maxLoadSec)); }
  runEstimateSec(hint) {
    if (Number.isFinite(hint) && hint > 0) return hint;
    return this.rolling(this.estimates.runSec, 60);
  }

  noteLoad(sec) {
    if (!Number.isFinite(sec) || sec < 0) return;
    this.estimates.loadSec = [...(this.estimates.loadSec || []), Math.round(sec * 10) / 10].slice(-8);
    this.saveEstimates();
  }
  noteRun(sec) {
    if (!Number.isFinite(sec) || sec < 0) return;
    this.estimates.runSec = [...(this.estimates.runSec || []), Math.round(sec * 10) / 10].slice(-8);
    this.saveEstimates();
  }
  saveEstimates() {
    try { writeJson(estimatePath(this.env), this.estimates); } catch {}
  }

  publish(state) {
    this.state = state;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.jobsDay) { this.jobsDay = day; this.jobsDoneToday = 0; }
    const doc = {
      enabled: this.settings().enabled,
      state: this.settings().enabled ? state : "off",
      paused: this.paused,
      pid: process.pid,
      pausedAt: this.paused ? this.pausedAt : null,
      jobsDoneToday: this.jobsDoneToday,
      day: this.jobsDay,
      loadEstimateSec: Math.round(this.loadEstimateSec() * 10) / 10,
      updatedAt: new Date(this.now()).toISOString(),
    };
    try { writeJson(statePath(this.env), doc); } catch {}
    try { writeJson(sharedStatePath(this.env), doc); } catch {}
  }

  fitsDeadline({ deadlineSec, deadlineAt, nowSec = Math.floor(this.now() / 1000), runSec } = {}) {
    if (!this.settings().enabled) return true;
    const need = this.loadEstimateSec() + this.runEstimateSec(runSec) + 15;
    if (Number.isFinite(Number(deadlineAt)) && Number(deadlineAt) > 1e9) return Number(deadlineAt) - nowSec >= need;
    const windowSec = Number(deadlineSec);
    const budget = Number.isFinite(windowSec) && windowSec > 0 ? windowSec : 600;
    return budget >= need;
  }

  async start() {
    const s = this.settings();
    if (!s.enabled) { this.publish("off"); return; }
    this.installHooks();
    await this.recover();
    this.publish(this.paused ? "paused_for_job" : "mining");
    this.watchTimer = setInterval(() => { this.watchdog().catch(() => {}); }, 5000);
    this.watchTimer.unref?.();
  }

  async recover() {
    const prev = readJson(statePath(this.env)) || readJson(sharedStatePath(this.env));
    if (!prev || !prev.paused) return;
    if (prev.pid && prev.pid !== process.pid && pidAlive(prev.pid)) return;
    this.paused = true;
    this.pausedAt = Number(prev.pausedAt) || this.now();
    this.log("[mining] previous run left the miner paused; resuming it");
    await this.resumeNow("startup recovery");
  }

  installHooks() {
    if (this.hooks) return;
    this.hooks = true;
    const onSignal = (signal) => {
      const others = process.listenerCount(signal) > 1;
      const done = () => { if (!others && signal !== "SIGINT") process.exit(0); };
      this.stop().then(done, done);
    };
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    process.on("exit", () => { this.resumeSync("exit"); });
  }

  resumeSync(reason) {
    if (!this.paused) return;
    const s = this.settings();
    if (httpRequest(asArgv(s.resumeCmd))) return;
    const r = runCommandSync(s.resumeCmd, s.commandTimeoutSec * 1000);
    if (r.ok) this.paused = false;
    this.log("[mining] resume on " + reason + (r.ok ? "" : " did not complete"));
  }

  async watchdog() {
    const s = this.settings();
    if (!this.paused) return;
    if (this.now() - this.pausedAt < s.watchdogMin * 60000) return;
    if (this.active > 0 && this.now() - this.pausedAt < s.watchdogMin * 2 * 60000) return;
    this.log("[mining] watchdog: miner paused longer than " + s.watchdogMin + " min; resuming");
    await this.resumeNow("watchdog");
  }

  beginJob() { return this.enqueue(() => this.#begin()); }
  endJob(result = {}) { return this.enqueue(() => this.#end(result)); }

  async #begin() {
    const s = this.settings();
    if (!s.enabled) return { ok: true, skipped: true };
    this.clearGrace();
    this.active += 1;
    if (this.paused) {
      this.publish("paused_for_job");
      return { ok: true, reused: true };
    }
    const t0 = this.now();
    const readVram = this.vramFn || (() => freeVramMb("nvidia-smi", this.execFn));
    const beforeVram = await readVram();
    const paused = await runCommand(s.pauseCmd, { timeoutMs: s.commandTimeoutSec * 1000, fetchFn: this.fetchFn, execFn: this.execFn, label: "pause command" });
    if (!paused.ok) {
      this.active = Math.max(0, this.active - 1);
      this.log("[mining] " + paused.error);
      return { ok: false, error: "could not pause the miner" };
    }
    this.paused = true;
    this.pausedAt = this.now();
    this.publish("paused_for_job");
    const freed = await this.waitForVram(s.maxLoadSec, beforeVram);
    if (!freed.ok) {
      this.active = Math.max(0, this.active - 1);
      await this.resumeNow("VRAM did not free");
      return { ok: false, error: freed.error };
    }
    this.noteLoad((this.now() - t0) / 1000);
    return { ok: true };
  }

  async waitForVram(maxLoadSec, beforeMb = undefined) {
    const read = this.vramFn || (() => freeVramMb("nvidia-smi", this.execFn));
    const before = beforeMb !== undefined ? beforeMb : await read();
    if (before == null) return { ok: true, skipped: true };
    const deadline = this.now() + maxLoadSec * 1000;
    let last = before;
    if (beforeMb !== undefined) {
      const first = await read();
      if (first == null) return { ok: true, skipped: true };
      last = first;
      if (first >= before + 256) return { ok: true, freeMb: first };
    }
    while (this.now() < deadline) {
      await this.sleep(Math.min(400, Math.max(20, deadline - this.now())));
      const cur = await read();
      if (cur == null) return { ok: true, skipped: true };
      last = cur;
      if (cur >= before + 256) return { ok: true, freeMb: cur };
    }
    if (last >= 1024) return { ok: true, freeMb: last, unchanged: true };
    return { ok: false, error: "GPU memory did not free up after pausing the miner" };
  }

  async #end({ ok = true, runSec = null } = {}) {
    const s = this.settings();
    if (!s.enabled && !this.paused && this.active <= 0) return;
    this.active = Math.max(0, this.active - 1);
    if (ok) {
      const day = new Date(this.now()).toISOString().slice(0, 10);
      if (day !== this.jobsDay) { this.jobsDay = day; this.jobsDoneToday = 0; }
      this.jobsDoneToday += 1;
    }
    if (Number.isFinite(runSec)) this.noteRun(runSec);
    if (this.active > 0) { this.publish("paused_for_job"); return; }
    if (!this.paused) { this.publish(s.enabled ? "mining" : "off"); return; }
    this.clearGrace();
    const delay = s.enabled ? Math.max(0, s.resumeDelaySec) * 1000 : 0;
    if (delay === 0) { await this.finishBatch(); return; }
    this.publish("paused_for_job");
    this.graceTimer = setTimeout(() => { this.enqueue(() => this.finishBatch()).catch(() => {}); }, delay);
    this.graceTimer.unref?.();
  }

  clearGrace() {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  async finishBatch() {
    if (this.active > 0 || !this.paused) return;
    this.publish("resuming");
    if (this.unloadFn) {
      try { await this.unloadFn(); } catch { this.log("[mining] unload before resume failed"); }
    }
    await this.resumeNow("batch complete");
  }

  async resumeNow(reason) {
    this.clearGrace();
    if (!this.paused) { this.publish(this.settings().enabled ? "mining" : "off"); return { ok: true }; }
    this.publish("resuming");
    const s = this.settings();
    const r = await runCommand(s.resumeCmd, { timeoutMs: s.commandTimeoutSec * 1000, fetchFn: this.fetchFn, execFn: this.execFn, label: "resume command" });
    if (r.ok) {
      this.paused = false;
      this.pausedAt = 0;
      this.publish(s.enabled ? "mining" : "off");
      this.log("[mining] miner resumed (" + reason + ")");
    } else {
      this.publish("paused_for_job");
      this.log("[mining] " + r.error);
    }
    return r;
  }

  async stop() {
    this.clearGrace();
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    if (this.paused) await this.resumeNow("shutdown");
    else this.publish(this.settings().enabled ? "mining" : "off");
  }
}

module.exports = {
  PRESETS,
  MiningMode,
  miningSettings,
  readMiningState,
  validateCommand,
  runCommand,
  runCommandSync,
  asArgv,
  freeVramMb,
};

