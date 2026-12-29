"use strict";
// Worker files live in one folder (COD_WORKER_HOME):
//   config.json       hub URL, backend URLs, display name (editable)
//   consent.json      the PC owner's consent + limits (written only by "cod-worker consent --approve")
//   consent-request.json  limits an agent proposed, waiting for the owner
//   credentials.json  account key + provider token (chmod 600)
//   control.json      pause/resume and narrowing overrides (anyone may narrow, never widen)
//   state.json        live daemon status;  worker.pid / worker.log
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const CONSENT_VERSION = "cod-owner-consent-v1";
const JOB_TYPES = ["generate_image", "upscale_image", "remove_background", "llm_chat", "transcribe_audio", "run_cpu_task"];
const DEFAULT_GAME_PROCESSES = [
  "cs2.exe", "valorant.exe", "eldenring.exe", "cyberpunk2077.exe", "gta5.exe",
  "fortniteclient-win64-shipping.exe", "r5apex.exe", "dota2.exe", "overwatch.exe",
  "bg3.exe", "bg3_dx11.exe", "starfield.exe", "helldivers2.exe", "league of legends.exe",
  "obs64.exe", "obs32.exe", "gamescope", "wine64-preloader",
];

function home(env = process.env) {
  if (env.COD_WORKER_HOME) return env.COD_WORKER_HOME;
  if (process.platform === "win32" && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "ComputeOnDemand");
  return path.join(os.homedir(), ".cod-worker");
}
const file = (name, env) => path.join(home(env), name);
// Files the worker writes itself and rewrites constantly (atomic tmp + rename); a damaged one is only a lost counter.
const LENIENT = new Set(["state.json", "admission-state.json", "hosting-leases.json"]);
/**
 * Read a JSON file from the worker home. A missing file gives `dflt`. A leading UTF-8 BOM is ignored (Windows PowerShell 5's
 * Set-Content -Encoding utf8 and Notepad write one; JSON.parse rejects it). Any other parse failure is an error that names the
 * file: the old behaviour (fall back to the defaults without a word) turned a damaged config.json into "nothing this PC can
 * run", a damaged control.json into "not paused" and a damaged consent.json into "no consent", all silently.
 */
function read(name, dflt = null, env) {
  const f = file(name, env);
  let text;
  try {
    text = fs.readFileSync(f, "utf8");
  } catch {
    return dflt; // missing / unreadable: not a parse problem
  }
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    const msg = `cod-worker: cannot parse ${f}: ${String(e.message).replace(/,? ?".*" is not valid JSON/s, " (file content not shown)").slice(0, 120)}. Fix the file (it must be plain JSON) or delete it to start from the defaults; not starting with defaults silently.`;
    if (LENIENT.has(name)) return dflt;
    throw Object.assign(new Error(msg), { code: "bad_config", file: f });
  }
}
// Sec-2 #7: on Windows file modes are ignored, so the worker folder (consent.json with the owner passphrase hash and its
// lockout record, credentials.json, autonomy.json, hosting.json) gets the same owner-only ACL as the node and wallet folders:
// current user + SYSTEM, inherited (icacls /inheritance:r on the folder, then /inheritance:e on its children; never /T with
// /inheritance:r). If that fails for a folder set with COD_WORKER_HOME (e.g. a data drive like G:, which usually inherits
// "Authenticated Users: Modify"), the owner files are NOT written there (code insecure_home); in the default folder under the
// user profile (already private) it only warns. COD_ALLOW_UNLOCKED_HOME=1 turns the refusal into a warning; COD_SKIP_ACL=1
// skips the ACL step (as for the node folder).
const aclHooks = { platform: process.platform, exec: null };
const aclDone = new Map();
const PROTECTED = new Set(["consent.json", "consent-request.json", "credentials.json", "autonomy.json", "hosting.json", "owner-guard.json"]);
function lockHome(env = process.env) {
  const dir = home(env);
  if (aclHooks.platform !== "win32" || env.COD_SKIP_ACL === "1") return true;
  if (aclDone.has(dir)) return aclDone.get(dir);
  const exec = aclHooks.exec || require("node:child_process").execFileSync;
  const user = env.USERNAME || os.userInfo().username;
  let ok = false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const opts = { stdio: "ignore", windowsHide: true, timeout: 30000 };
    exec("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`, "/grant:r", "*S-1-5-18:(OI)(CI)F", "/C", "/Q"], opts);
    try {
      exec("icacls", [path.join(dir, "*"), "/inheritance:e", "/T", "/C", "/Q"], opts);
    } catch {
      /* empty folder */
    }
    ok = true;
  } catch (e) {
    process.stderr.write(`[cod-worker] WARNING: could not make ${dir} owner-only (icacls: ${String(e && e.message).slice(0, 120)}); other accounts on this PC may be able to read it\n`);
  }
  aclDone.set(dir, ok);
  return ok;
}
function write(name, obj, env, { secret = false } = {}) {
  fs.mkdirSync(home(env), { recursive: true });
  if (!lockHome(env) && PROTECTED.has(name) && (env || process.env).COD_WORKER_HOME && (env || process.env).COD_ALLOW_UNLOCKED_HOME !== "1")
    throw Object.assign(new Error(`cod-worker: ${home(env)} (COD_WORKER_HOME) could not be made owner-only, so ${name} is not written there: other accounts on this PC could read the owner passphrase hash or change hosting / autonomy. Use a folder under your user profile, fix the folder's permissions, or set COD_ALLOW_UNLOCKED_HOME=1 to accept the risk.`), { code: "insecure_home" });
  const p = file(name, env);
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: secret ? 0o600 : 0o644 });
  fs.renameSync(tmp, p);
  return p;
}

function defaultConfig() {
  return {
    hubUrl: "http://127.0.0.1:8790",
    name: os.hostname(),
    nvidiaSmi: "nvidia-smi",
    allowRemoteBackends: false,
    backends: {
      comfyui: {
        enabled: true,
        url: "http://127.0.0.1:8188",
        defaultCheckpoint: "",
        upscaleModel: "RealESRGAN_x4plus.pth",
        upscaleModelScale: 4,
        rembgNode: "",
      },
      lmstudio: { enabled: true, url: "http://127.0.0.1:1234", defaultModel: "", defaultMaxTokens: 2048 },
      whisper: { enabled: false, url: "http://127.0.0.1:8000", model: "whisper-1" },
    },
    gaming: {
      enabled: false,
      unloadAfterIdleMin: 10,
      pauseWhileGaming: true,
      pollIntervalSec: 5,
      detectHits: 2,
      resumeCooldownSec: 120,
      gpuUtilThresholdPct: 35,
      vramOtherProcessMb: 512,
      reloadBudgetSec: 45,
      gameProcesses: DEFAULT_GAME_PROCESSES,
      unloadComfyUi: false,
      managedLlamaServer: false,
      unloadCommand: "",
      reloadCommand: "",
    },
    mining: {
      enabled: false,
      preset: "",
      pauseCmd: [],
      resumeCmd: [],
      resumeDelaySec: 20,
      maxLoadSec: 60,
      watchdogMin: 15,
    },
  };
}
// Audit t346 #2: the hub gets the account key, the provider token and (for owner actions) the owner passphrase. It must be
// HTTPS unless it runs on this PC, and credentials only ever go to the hub they were issued for.
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
function checkHubUrl(url) {
  const bad = (m) => Object.assign(new Error(m), { code: "bad_hub_url" });
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw bad("The hub address is not a valid URL");
  }
  if (u.username || u.password || u.search || u.hash) throw bad("The hub address must be a plain URL (no user name, query or fragment)");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname))) throw bad("The hub address must use https:// (http:// is only accepted for a hub on this PC: 127.0.0.1, localhost or [::1])");
  return (u.origin + u.pathname).replace(/\/+$/, "");
}
/** The hub this worker may talk to. Throws when config.json no longer points at the hub the saved credentials belong to. */
function hubBase(env) {
  const base = checkHubUrl(loadConfig(env).hubUrl);
  const creds = read("credentials.json", null, env);
  let issuedBy = base;
  if (creds && creds.hubUrl) try { issuedBy = checkHubUrl(creds.hubUrl); } catch { issuedBy = null; }
  if (issuedBy !== base)
    throw Object.assign(new Error("The hub address in config.json is not the hub this PC is registered with, so no credentials were sent. The PC owner changes hubs with: cod-worker register --hub URL (owner passphrase)"), { code: "hub_changed" });
  return base;
}
function loadConfig(env) {
  const c = read("config.json", null, env);
  if (!c) return defaultConfig();
  const d = defaultConfig();
  return { ...d, ...c, backends: { comfyui: { ...d.backends.comfyui, ...(c.backends || {}).comfyui }, lmstudio: { ...d.backends.lmstudio, ...(c.backends || {}).lmstudio }, whisper: { ...d.backends.whisper, ...(c.backends || {}).whisper } }, gaming: { ...d.gaming, ...(c.gaming || {}) }, mining: { ...d.mining, ...(c.mining || {}) } };
}

function defaultLimits() {
  return {
    allowedJobTypes: ["generate_image", "upscale_image", "remove_background", "llm_chat", "run_cpu_task"],
    idleOnly: true,
    idleMinutes: 5,
    maxGpuUtilPct: 15,
    maxConcurrentJobs: 1,
    activeHours: "00:00-24:00",
    maxJobsPerDay: 500,
    maxGpuMinutesPerDay: 240,
  };
}
function defaultSpendCaps() {
  return { allowAgentSpend: true, dailySpendCapUsd: 2, maxJobUsd: 0.05 };
}

// H4 (t245u): hashing, comparison and the lockout live in owner-secret.cjs, the one verifier for every owner check.
const OS = require("./owner-secret.cjs");
const hashOwnerSecret = (secret) => OS.hash(secret);
/** Bare hash comparison (format checks only). Owner actions use checkOwnerSecret / requireOwnerSecret (lockout). */
const verifyOwnerSecret = (secret, stored) => OS.verify(secret, stored);
const fp = (stored) => crypto.createHash("sha256").update(String(stored)).digest("hex").slice(0, 16);
// The PC owner's lockout record is stored in consent.json next to the hash (ownerGuard). A check against some other hash
// (rare) keeps its record in owner-guard.json under the hash's fingerprint.
function guardFor(env, stored) {
  const consent = read("consent.json", null, env);
  if (consent && consent.ownerSecretHash && (!stored || consent.ownerSecretHash === stored)) return { hash: consent.ownerSecretHash, guard: consent.ownerGuard ?? null, inConsent: true };
  const all = read("owner-guard.json", null, env);
  const g = all && typeof all === "object" && !Array.isArray(all.fails) ? all[fp(stored)] : null;
  return { hash: stored, guard: g ?? null, inConsent: false };
}
// Sweep H4 note: a failed write of the lockout record used to be swallowed (try { write } catch {}), so wherever the write
// failed (a read-only or locked consent.json, an antivirus lock, a full disk) the counter never grew and guesses were
// unlimited. Now the record is written and read back; if that fails the check fails CLOSED (owner_guard_unwritable).
function saveGuard(env, where, guard) {
  const same = (g) => JSON.stringify(g ?? null) === JSON.stringify(guard);
  try {
    if (where.inConsent) {
      const consent = read("consent.json", null, env);
      if (!consent || consent.ownerSecretHash !== where.hash) return false;
      write("consent.json", { ...consent, ownerGuard: guard }, env, { secret: true });
      const back = read("consent.json", null, env);
      return !!back && same(back.ownerGuard);
    }
    const all = read("owner-guard.json", null, env);
    const next = all && typeof all === "object" && !Array.isArray(all.fails) ? all : {};
    write("owner-guard.json", { ...next, [fp(where.hash)]: guard }, env, { secret: true });
    const back = read("owner-guard.json", null, env);
    return !!back && same(back[fp(where.hash)]);
  } catch {
    return false;
  }
}
/** Minutes the PC owner's actions stay locked (0 = not locked). */
function ownerGuardLocked(env, now = Date.now()) {
  const w = guardFor(env, null);
  return w.hash ? OS.lockedMinutes(w.hash, w.guard, now) : 0;
}
/** The passphrase behind the shared lockout. Throws code owner_locked while locked (even for the right passphrase); a supplied wrong secret counts as a guess. */
// The record must be writable BEFORE the passphrase is checked: otherwise a wrong guess is refused but a right one still
// succeeds, which is an unlimited guessing oracle. Rewrites the file unchanged and reads it back.
function guardWritable(env, where) {
  try {
    const name = where.inConsent ? "consent.json" : "owner-guard.json";
    const cur = read(name, null, env);
    const doc = cur && typeof cur === "object" ? cur : {};
    write(name, doc, env, { secret: true });
    return JSON.stringify(read(name, null, env)) === JSON.stringify(doc);
  } catch {
    return false;
  }
}
const UNWRITABLE = "Owner actions are refused: the passphrase lockout record could not be saved (is consent.json read-only, locked by another program, or the disk full?). Fix that, then try again.";
function checkOwnerSecret(env, secret, stored) {
  const w = guardFor(env, stored);
  if (!guardWritable(env, w)) throw Object.assign(new Error(UNWRITABLE), { code: "owner_guard_unwritable" });
  const r = OS.check(secret, w.hash, w.guard);
  if (r.guard && !saveGuard(env, w, r.guard)) throw Object.assign(new Error(UNWRITABLE), { code: "owner_guard_unwritable" });
  if (r.locked) throw Object.assign(new Error(`Owner actions are locked for ${r.locked} min after 5 wrong passphrases${r.tampered ? " (the lockout record was missing or edited)" : ""}`), { code: "owner_locked" });
  return r.ok;
}

function sanitizeLimits(l = {}) {
  const d = defaultLimits();
  const types = Array.isArray(l.allowedJobTypes) ? l.allowedJobTypes.filter((t) => JOB_TYPES.includes(t)) : d.allowedJobTypes;
  const hours = require("./daemon-hours.cjs").validHours(l.activeHours) ? l.activeHours : d.activeHours;
  const num = (v, min, max, dv) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : dv);
  return {
    allowedJobTypes: types,
    idleOnly: l.idleOnly == null ? d.idleOnly : !!l.idleOnly,
    idleMinutes: num(l.idleMinutes, 0, 240, d.idleMinutes),
    maxGpuUtilPct: num(l.maxGpuUtilPct, 0, 100, d.maxGpuUtilPct),
    maxConcurrentJobs: Math.round(num(l.maxConcurrentJobs, 1, 8, d.maxConcurrentJobs)),
    activeHours: hours,
    maxJobsPerDay: Math.round(num(l.maxJobsPerDay, 0, 100000, d.maxJobsPerDay)),
    maxGpuMinutesPerDay: num(l.maxGpuMinutesPerDay, 0, 1440, d.maxGpuMinutesPerDay),
    // P2P market: the agent never asks less than this ratio of the list price (owner floor).
    minAskRatio: num(l.minAskRatio, 0.1, 10, 0.5),
  };
}
function sanitizeSpend(s = {}) {
  const d = defaultSpendCaps();
  const num = (v, dv) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : dv);
  return { allowAgentSpend: s.allowAgentSpend == null ? d.allowAgentSpend : !!s.allowAgentSpend, dailySpendCapUsd: num(s.dailySpendCapUsd, d.dailySpendCapUsd), maxJobUsd: num(s.maxJobUsd, d.maxJobUsd) };
}

// Audit t346 #3: limits must be real numbers. "x" became NaN, every comparison with NaN is false, and the limit was off.
const NARROW_NUMBERS = { idleMinutes: 0, maxGpuUtilPct: 0, maxConcurrentJobs: 1, maxJobsPerDay: 0, maxGpuMinutesPerDay: 0 }; // key -> minimum
/** A finite number >= min from a number or a numeric string, else null. */
function limitNumber(v, min = 0) {
  if (typeof v !== "number" && !(typeof v === "string" && v.trim() !== "")) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : null;
}
/** Throws (code bad_limit) if any limit given in `l` is not usable; absent (null / undefined) limits are fine. */
function requireLimits(l = {}) {
  for (const [k, min] of Object.entries(NARROW_NUMBERS))
    if (l[k] != null && limitNumber(l[k], min) == null) throw Object.assign(new Error(`${k} must be a finite number of at least ${min}; nothing was changed`), { code: "bad_limit" });
  if (l.allowedJobTypes != null && !Array.isArray(l.allowedJobTypes)) throw Object.assign(new Error("allowedJobTypes must be a list; nothing was changed"), { code: "bad_limit" });
}
// Effective local policy = owner consent narrowed by control.json overrides. An unusable override (a hand-edited or old
// control.json) is ignored, so the owner's own limit still applies; an unusable consent value falls back to the default limit.
function effectivePolicy(env) {
  const consent = read("consent.json", null, env);
  if (!consent) return null;
  const c = { ...consent.limits };
  const d = defaultLimits();
  for (const [k, min] of Object.entries(NARROW_NUMBERS)) c[k] = limitNumber(c[k], min) ?? d[k];
  const cap = (k) => Math.min(c[k], limitNumber(o[k], NARROW_NUMBERS[k]) ?? Infinity);
  const o = (read("control.json", {}, env) || {}).narrow || {};
  return {
    allowedJobTypes: Array.isArray(o.allowedJobTypes) ? c.allowedJobTypes.filter((t) => o.allowedJobTypes.includes(t)) : c.allowedJobTypes,
    idleOnly: c.idleOnly || !!o.idleOnly,
    idleMinutes: Math.max(c.idleMinutes, limitNumber(o.idleMinutes) ?? 0),
    maxGpuUtilPct: cap("maxGpuUtilPct"),
    maxConcurrentJobs: cap("maxConcurrentJobs"),
    activeHours: c.activeHours, // narrowing hours is done with pause/resume
    maxJobsPerDay: cap("maxJobsPerDay"),
    maxGpuMinutesPerDay: cap("maxGpuMinutesPerDay"),
    minAskRatio: c.minAskRatio ?? 0.5,
  };
}

module.exports = {
  CONSENT_VERSION, JOB_TYPES, DEFAULT_GAME_PROCESSES, home, file, read, write, defaultConfig, loadConfig, defaultLimits, defaultSpendCaps,
  hashOwnerSecret, verifyOwnerSecret, checkOwnerSecret, ownerGuardLocked, OS, lockHome, aclHooks, sanitizeLimits, sanitizeSpend, effectivePolicy, requireLimits, checkHubUrl, hubBase,
};
