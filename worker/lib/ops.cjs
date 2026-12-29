"use strict";
// Operations shared by the CLI and the worker's MCP server (for agents).
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const C = require("./config.cjs");
const HW = require("./hardware.cjs");
const BK = require("./backends.cjs");

// `base`: only register() passes it (a hub the owner just approved). `key: null` = send no credentials at all.
async function hub(env, method, p, { body, key, token, base } = {}) {
  const auth = token || (key !== undefined ? key : (C.read("credentials.json", {}, env) || {}).apiKey);
  const r = await fetch((base || C.hubBase(env)) + p, {
    method,
    redirect: "error", // audit t346 #2: keys and the owner passphrase never follow a redirect to another server
    headers: { "content-type": "application/json", ...(auth ? { authorization: "Bearer " + auth } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(Error(j.error || `hub HTTP ${r.status}`), { status: r.status, body: j });
  return j;
}

async function detect(env) {
  const config = C.loadConfig(env);
  const [hardware, backends] = await Promise.all([HW.detect(config), BK.probeAll(config)]);
  return { hardware, backends, runnableJobTypes: BK.runnableTypes(backends), suggestedConcurrency: BK.suggestConcurrency(backends, env), configFile: C.file("config.json", env) };
}

// Step 1 (agent or owner): propose limits. Does not grant anything.
function propose(env, { limits, spendCaps, wallet, proposedBy = "agent", note } = {}) {
  C.requireLimits(limits || {});
  const req = { version: C.CONSENT_VERSION, proposedBy, proposedAt: new Date().toISOString(), limits: C.sanitizeLimits(limits), spendCaps: C.sanitizeSpend(spendCaps), wallet: wallet || null, note: note || null };
  const file = C.write("consent-request.json", req, env);
  return {
    file,
    request: req,
    ownerMustRun: `cod-worker consent   (on this PC, by the PC owner; review the limits, type I AGREE and choose an owner passphrase)`,
    note: "Nothing runs and nothing is registered until the PC owner approves. Agents must not approve on the owner's behalf.",
  };
}

// Step 2 (owner only): approve. Writes consent.json with a hash of the owner passphrase.
function approve(env, { ownerName, passphrase, limits, spendCaps, wallet } = {}) {
  if (!ownerName) throw Error("owner name is required");
  if (!passphrase || String(passphrase).length < 8) throw Error("owner passphrase of at least 8 characters is required");
  const req = C.read("consent-request.json", {}, env) || {};
  const prev = C.read("consent.json", null, env);
  if (prev && !C.checkOwnerSecret(env, passphrase, prev.ownerSecretHash)) throw Error("This PC already has an owner consent; the existing owner passphrase is required to change it");
  const consent = {
    version: C.CONSENT_VERSION,
    ownerConsent: true,
    consentedBy: String(ownerName).slice(0, 80),
    consentedAt: new Date().toISOString(),
    statement: "I own or control this PC and allow Compute on Demand to run the listed job types on it, within these limits. Job inputs come from third parties. I can pause or uninstall at any time.",
    ownerSecretHash: prev ? prev.ownerSecretHash : C.hashOwnerSecret(passphrase),
    // H4: the lockout record lives next to the hash (a new hash always gets a fresh one; an approval keeps the current one)
    ownerGuard: null,
    limits: C.sanitizeLimits(limits || req.limits),
    spendCaps: C.sanitizeSpend(spendCaps || req.spendCaps),
    wallet: wallet || req.wallet || null,
  };
  const cur = prev ? C.read("consent.json", null, env) : null; // checkOwnerSecret above may have just updated the record
  consent.ownerGuard = prev ? (cur && cur.ownerGuard) ?? C.OS.freshGuard(consent.ownerSecretHash) : C.OS.freshGuard(consent.ownerSecretHash);
  C.write("consent.json", consent, env, { secret: true });
  try {
    fs.unlinkSync(C.file("consent-request.json", env));
  } catch {}
  return consent;
}
async function pushConsent(env, passphrase) {
  const creds = C.read("credentials.json", null, env);
  const consent = C.read("consent.json", null, env);
  if (!creds || !consent) return null;
  await finishOwnerSetup(env, passphrase);
  return hub(env, "POST", `/api/provider/v1/${creds.providerId}/consent`, { body: { consent: publicConsent(consent), owner_passphrase: passphrase } });
}
/** Audit t346 #2: what the hub gets to see of the consent. The passphrase hash and its lockout record stay on this PC. */
function publicConsent(consent) {
  const { ownerSecretHash, ownerGuard, ...rest } = consent;
  return rest;
}
/**
 * Set the owner on the hub account (one-time setup code). Needs the owner passphrase, already checked against this PC's consent:
 * the hub salts and hashes it itself, as for every other owner action; this PC's hash is never sent. The code is kept in
 * credentials.json (0600) until then and removed once it is used.
 */
async function finishOwnerSetup(env, passphrase, { wallet } = {}) {
  const creds = C.read("credentials.json", null, env);
  const consent = C.read("consent.json", null, env);
  if (!creds || !creds.ownerSetupCode || !consent || !passphrase) return { claimed: false };
  try {
    const r = await hub(env, "POST", "/api/v1/account/owner", { body: { setup_code: creds.ownerSetupCode, new_owner_passphrase: String(passphrase), payout_wallet: wallet || consent.wallet || undefined, spend_caps: consent.spendCaps } });
    const { ownerSetupCode, ...kept } = creds;
    C.write("credentials.json", kept, env, { secret: true });
    return { claimed: true, payoutWallet: r.payoutWallet || null };
  } catch (e) {
    return { claimed: false, error: e.message };
  }
}

/** Owner step after an agent registered this PC: set the owner on the hub account with the saved setup code. */
async function ownerSetup(env, passphrase) {
  const consent = C.read("consent.json", null, env);
  const creds = C.read("credentials.json", null, env);
  if (!consent || !creds) throw Error("Register this PC first (cod-worker consent, then cod-worker register)");
  if (!C.checkOwnerSecret(env, passphrase, consent.ownerSecretHash)) throw Object.assign(Error("wrong or missing owner passphrase"), { code: "owner_approval_required" });
  if (!creds.ownerSetupCode) return { claimed: false, note: "nothing to do: no owner setup is waiting on this PC" };
  return finishOwnerSetup(env, passphrase);
}
/**
 * Register this PC with a hub. Audit t346 #2: pointing the worker at another hub is an owner action (ownerPassphrase), the
 * saved API key is never sent to a different hub, and nothing is saved unless the registration succeeds.
 */
async function register(env, { hubUrl, apiKey, createAccount, wallet, name, ownerSetupCode, ownerPassphrase } = {}) {
  const consent = C.read("consent.json", null, env);
  if (!consent) throw Error('No owner consent on this PC yet. Run "cod-worker propose" (agent) and then "cod-worker consent" (owner).');
  const config = C.loadConfig(env);
  const saved = C.read("credentials.json", null, env) || {};
  let current = null; // null: an old, no longer accepted address (e.g. plain http on the LAN); any hub is then a change
  try { current = C.checkHubUrl(saved.hubUrl || config.hubUrl); } catch {}
  const base = C.checkHubUrl(hubUrl || config.hubUrl);
  const passOk = ownerPassphrase ? C.checkOwnerSecret(env, ownerPassphrase, consent.ownerSecretHash) : false;
  if (ownerPassphrase && !passOk) throw Object.assign(Error("wrong owner passphrase"), { code: "owner_approval_required" });
  if (base !== current && !passOk) throw Object.assign(Error(`Changing the hub to ${base} needs the PC owner: the hub receives this PC's account key and jobs. The owner runs: cod-worker register --hub ${base} (owner passphrase)`), { code: "owner_approval_required" });
  config.hubUrl = base;
  if (name) config.name = name;
  let key = apiKey || (base === current ? saved.apiKey : null);
  let created = null;
  let localSetup = null;
  if (!key && createAccount) {
    // Setup-code fix: the hub no longer returns the owner setup code. This PC makes it, keeps it in credentials.json (0600)
    // and sends only its sha256, so the owner's later cod-worker owner-setup can still claim the account.
    localSetup = "cod_os_" + require("node:crypto").randomBytes(32).toString("hex");
    const owner_setup_hash = require("node:crypto").createHash("sha256").update(localSetup).digest("hex");
    created = await hub(env, "POST", "/api/v1/accounts", { base, key: null, body: { label: `worker ${config.name}`, owner_setup_hash } });
    key = created.apiKey;
    if (created.ownerSetupCode) localSetup = null; // an older hub ignores the hash and returns its own code
  }
  if (!key) throw Error("An account API key is required (--api-key cod_ak_..., or --create-account)");
  const d = await detect(env);
  const caps = { gpus: require("./hardware.cjs").advertisedGpus(d.hardware.gpus), // free VRAM (steering 2026-12-12)
    cpu: d.hardware.cpu, ramGb: d.hardware.ramGb, backends: d.backends, runnable: d.runnableJobTypes };
  const policy = { allowedJobTypes: consent.limits.allowedJobTypes.filter((t) => d.runnableJobTypes.includes(t)), maxConcurrentJobs: consent.limits.maxConcurrentJobs };
  const res = await hub(env, "POST", "/api/provider/v1/register", {
    key,
    base,
    body: { name: config.name, wallet: wallet || consent.wallet || undefined, consent: publicConsent(consent), capabilities: caps, policy },
  });
  C.write("config.json", config, env);
  const setup = (created && created.ownerSetupCode) || localSetup || ownerSetupCode || (key === saved.apiKey && base === current ? saved.ownerSetupCode : null) || null;
  C.write("credentials.json", { apiKey: key, accountId: res.accountId, providerId: res.providerId, providerToken: res.providerToken, hubUrl: base, registeredAt: new Date().toISOString(), ...(setup ? { ownerSetupCode: setup } : {}) }, env, { secret: true });
  // Sec-2 #2/#3 + audit t346 #2: the owner is set on the hub account with the one-time setup code and the owner passphrase. An
  // agent registering without the passphrase leaves the code saved; the owner's next passphrase action finishes the setup.
  const owner = await finishOwnerSetup(env, passOk ? ownerPassphrase : null, { wallet });
  return {
    providerId: res.providerId, accountId: res.accountId, apiKey: created ? key : "(existing key)", reputation: res.reputation, willAccept: policy.allowedJobTypes, hardware: d.hardware,
    ownerSetup: owner.claimed ? `owner passphrase set on the hub account${owner.payoutWallet ? `, payouts pinned to ${owner.payoutWallet}` : " (no payout wallet yet: pass --wallet, or set one later with the owner passphrase)"}` : owner.error ? `owner setup failed: ${owner.error}` : setup ? "waiting for the PC owner: raising caps, withdrawals and hosting stay blocked until the PC owner runs cod-worker owner-setup (owner passphrase)" : "this account has no owner on the hub yet: raising caps, withdrawals and hosting stay blocked until the PC owner runs cod-worker register --owner-setup-code cod_os_... with the owner passphrase (a code the hub operator issued to the PC owner)",
    note: created ? "New account created. Save the apiKey: it pays for jobs and holds your earnings." : undefined,
  };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function startDetached(env) {
  const pidFile = C.file("worker.pid", env);
  const old = Number((fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")) || 0);
  if (old && pidAlive(old)) return { started: false, pid: old, note: "already running" };
  C.read("credentials.json", null, env) || (() => { throw Error('Not registered. Run "cod-worker register" first.'); })();
  const c = C.read("control.json", {}, env) || {};
  if (c.stopped) C.write("control.json", { ...c, stopped: false }, env);
  fs.mkdirSync(C.home(env), { recursive: true });
  const log = fs.openSync(C.file("worker.log", env), "a");
  const child = spawn(process.execPath, [path.join(__dirname, "..", "cli.cjs"), "run"], { detached: true, stdio: ["ignore", log, log], env, windowsHide: true });
  child.unref();
  fs.writeFileSync(pidFile, String(child.pid));
  return { started: true, pid: child.pid, log: C.file("worker.log", env) };
}
function stop(env) {
  // Tell a tray/supervisor not to restart it.
  const c = C.read("control.json", {}, env) || {};
  C.write("control.json", { ...c, stopped: true }, env);
  const pidFile = C.file("worker.pid", env);
  const pid = Number((fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")) || 0);
  if (!pid || !pidAlive(pid)) return { stopped: false, note: "not running" };
  process.kill(pid, "SIGTERM");
  try {
    fs.unlinkSync(pidFile);
  } catch {}
  return { stopped: true, pid };
}
function setPaused(env, paused, reason) {
  const c = C.read("control.json", {}, env) || {};
  C.write("control.json", { ...c, paused: !!paused, reason: reason || null, changedAt: new Date().toISOString() }, env);
  return { paused: !!paused };
}
// Anyone (agent included) may narrow limits; widening needs owner re-consent.
function narrow(env, narrowBy = {}) {
  C.requireLimits(narrowBy); // audit t346 #3: refuse "x" / NaN / Infinity / -1 instead of saving them
  const c = C.read("control.json", {}, env) || {};
  const n = { ...(c.narrow || {}) };
  for (const k of ["allowedJobTypes", "idleOnly", "idleMinutes", "maxGpuUtilPct", "maxConcurrentJobs", "maxJobsPerDay", "maxGpuMinutesPerDay"]) if (narrowBy[k] != null) n[k] = narrowBy[k];
  if (narrowBy.reset) for (const k of Object.keys(n)) delete n[k];
  C.write("control.json", { ...c, narrow: n }, env);
  return { effective: C.effectivePolicy(env) };
}
async function status(env, { remote = true } = {}) {
  const pidFile = C.file("worker.pid", env);
  const pid = Number((fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8")) || 0);
  const creds = C.read("credentials.json", null, env);
  const out = {
    home: C.home(env),
    consent: (() => {
      const c = C.read("consent.json", null, env);
      return c ? { consentedBy: c.consentedBy, consentedAt: c.consentedAt, limits: c.limits, spendCaps: c.spendCaps } : null;
    })(),
    pendingProposal: !!C.read("consent-request.json", null, env),
    registered: !!creds,
    providerId: creds && creds.providerId,
    daemon: { running: !!pid && pidAlive(pid), pid: pid || null },
    control: C.read("control.json", {}, env),
    effectiveLimits: C.effectivePolicy(env),
    local: C.read("state.json", null, env),
  };
  if (remote && creds) {
    try {
      out.hub = await hub(env, "GET", "/api/worker/v1/me", { token: creds.providerToken });
      const bal = await hub(env, "GET", "/api/v1/account");
      out.account = { creditUsd: bal.creditUsd, earnedTotalUsd: bal.earnedTotalUsd, earnedTodayUsd: bal.earnedTodayUsd, spentTodayUsd: bal.spentTodayUsd, withdrawableUsd: bal.withdrawableUsd, caps: bal.caps };
    } catch (e) {
      out.hubError = e.message;
    }
  }
  return out;
}
async function setHubEarning(env, earning) {
  const creds = C.read("credentials.json", null, env);
  if (!creds) throw Error("Not registered");
  return hub(env, "POST", `/api/provider/v1/${creds.providerId}/${earning ? "resume" : "pause"}`, { body: {} });
}
// ---------------------------------------------------------------- agent hosting
const H = require("./hosting.cjs");
async function pushHub(env, sub, body) {
  const creds = C.read("credentials.json", null, env);
  if (!creds) return { pushed: false, note: "not registered yet; applied locally" };
  try {
    if (body.owner_passphrase && creds.ownerSetupCode && C.checkOwnerSecret(env, body.owner_passphrase, (C.read("consent.json", null, env) || {}).ownerSecretHash)) await finishOwnerSetup(env, body.owner_passphrase);
    return { pushed: true, hub: await hub(env, "POST", `/api/provider/v1/${creds.providerId}/${sub}`, { body }) };
  } catch (e) {
    return { pushed: false, hubError: e.message };
  }
}
// enable_hosting: owner passphrase OR owner-granted autonomy with "hosting" scope.
async function enableHosting(env, { passphrase, hosting = {} } = {}) {
  const local = H.enableLocal(env, { passphrase, hosting });
  const remote = await pushHub(env, "hosting", { owner_passphrase: passphrase, hosting: local.hosting });
  return { ...local, ...remote };
}
async function disableHosting(env) {
  const local = H.disableLocal(env);
  return { ...local, ...(await pushHub(env, "hosting", { hosting: { enabled: false } })) };
}
async function grantAutonomy(env, { passphrase, scopes, hostingCeiling, grantedBy } = {}) {
  const doc = H.grantAutonomy(env, { passphrase, scopes, hostingCeiling, grantedBy });
  return { autonomy: doc, ...(await pushHub(env, "autonomy", { owner_passphrase: passphrase, autonomy: doc })) };
}
async function revokeAutonomy(env) {
  const doc = H.revokeAutonomy(env);
  return { autonomy: doc, ...(await pushHub(env, "autonomy", { autonomy: { enabled: false } })) };
}
function hostingStatus(env) {
  return { hosting: C.read("hosting.json", { enabled: false }, env), autonomy: H.autonomy(env), approvedImages: H.APPROVED_IMAGES, runtime: env.COD_HOSTING_RUNTIME || "docker" };
}

const balance = (env) => hub(env, "GET", "/api/v1/account");
const withdraw = (env, body) => hub(env, "POST", "/api/v1/account/withdraw", { body });

module.exports = { hub, detect, propose, approve, pushConsent, register, ownerSetup, startDetached, stop, setPaused, narrow, status, setHubEarning, balance, withdraw, pidAlive, enableHosting, disableHosting, grantAutonomy, revokeAutonomy, hostingStatus };
