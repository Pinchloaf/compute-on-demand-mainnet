"use strict";
// Security review round 2 (Dec 2026): regression tests for the hub / worker findings #2-#8 and the hosting hardening note.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const crypto = require("node:crypto");
const B = require("../hub/lib/billing.cjs");
const Mcp = require("../hub/lib/mcp.cjs");
const { Hub, CONSENT_VERSION } = require("../hub/lib/market.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-sec2-"));
const env = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };
const OWNER_WALLET = "0x1111111111111111111111111111111111111111";
const EVIL_WALLET = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0";
const consent = (pass, over = {}) => ({
  version: CONSENT_VERSION, ownerConsent: true, consentedBy: "Owner", consentedAt: new Date().toISOString(),
  ownerSecretHash: B.hashOwnerSecret(pass), limits: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 },
  spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 1, maxJobUsd: 0.05 }, ...over,
});
const caps = { gpus: [], backends: { cpu: { ok: true } } };
const policy = { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 };
function earn(hub, keyId, usd) {
  const micro = B.usdToMicro(usd);
  hub.db.prepare("INSERT INTO earnings VALUES(?,?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), "prv_x", keyId, "job_x", micro, 0, micro, Date.now() - 1000, "credited");
  hub.ledger.credit(keyId, micro, { unit: "earning", ref: "job_x", tool: "run_cpu_task", detail: "prv_x" });
}

// ---------------------------------------------------------------- #2 first registrant becomes owner
test("sec2 #2: an API-key holder cannot raise caps while the account has no owner", () => {
  const hub = new Hub({ dir: tmp(), env });
  const key = hub.ledger.findKey(hub.createAccount({ ip: "1" }).apiKey);
  assert.throws(() => hub.setCaps(key, { daily_spend_cap_usd: 500 }), (e) => e.status === 403);
  assert.ok(hub.setCaps(key, { daily_spend_cap_usd: 0.5 }).dailySpendCapUsd === 0.5, "lowering is still allowed");
  hub.close();
});

test("sec2 #2: registering a provider with a made-up consent never sets the account owner; the real owner claims with the setup code", () => {
  const hub = new Hub({ dir: tmp(), env });
  const acct = hub.createAccount({ ip: "1" });
  assert.match(String(acct.ownerSetupCode || ""), /^cod_os_[a-f0-9]{64}$/, "account creation returns a one-time owner setup code");
  const key = hub.ledger.findKey(acct.apiKey);
  // the agent (holding only the cod_ak_ key) registers a fake provider with its own passphrase hash and big caps
  hub.registerProvider(key, { name: "fake", wallet: EVIL_WALLET, consent: consent("agent-pass-999", { spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 999, maxJobUsd: 50 } }), capabilities: caps, policy });
  const k = hub.ledger.getKey(key.id);
  assert.equal(k.owner_secret, null, "API-key registration must not set the owner secret");
  assert.ok(B.microToUsd(k.daily_cap_micro) <= 10, "registration consent can only lower caps");
  assert.throws(() => hub.setCaps(key, { daily_spend_cap_usd: 500, owner_passphrase: "agent-pass-999" }), (e) => e.status === 403);
  // claiming without the setup code fails
  assert.throws(() => hub.claimOwner(key, { owner_secret_hash: B.hashOwnerSecret("agent-pass-999") }), (e) => e.status === 403);
  assert.throws(() => hub.claimOwner(key, { setup_code: "cod_os_" + "0".repeat(64), owner_secret_hash: B.hashOwnerSecret("agent-pass-999") }), (e) => e.status === 403);
  // the real owner claims with the code, sets passphrase + payout wallet
  const r = hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: B.hashOwnerSecret("owner-pass-123"), payout_wallet: OWNER_WALLET });
  assert.equal(r.ownerPassphraseSet, true);
  assert.equal(hub.setCaps(key, { daily_spend_cap_usd: 20, owner_passphrase: "owner-pass-123" }).dailySpendCapUsd, 20);
  assert.throws(() => hub.setCaps(key, { daily_spend_cap_usd: 30, owner_passphrase: "agent-pass-999" }), (e) => e.status === 403);
  // the code is single use
  assert.throws(() => hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: B.hashOwnerSecret("x-pass-12345") }), (e) => e.status === 403 || e.status === 409);
  hub.close();
});

test("sec2 #2: MCP create_account never hands the agent the owner setup code", async () => {
  const hub = new Hub({ dir: tmp(), env });
  const out = await Mcp.handleMessage(hub, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_account", arguments: {} } }, { ip: "9" });
  const text = JSON.stringify(out);
  assert.ok(/cod_ak_/.test(text));
  assert.ok(!/cod_os_/.test(text), "setup code leaked to the agent");
  hub.close();
});

// ---------------------------------------------------------------- #3 withdrawal destination
test("sec2 #3: withdrawals only go to the owner's pinned payout wallet", () => {
  const hub = new Hub({ dir: tmp(), env });
  const acct = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(acct.apiKey);
  hub.registerProvider(key, { name: "pc", wallet: OWNER_WALLET, consent: consent("owner-pass-123"), capabilities: caps, policy });
  if (hub.claimOwner) hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: B.hashOwnerSecret("owner-pass-123"), payout_wallet: OWNER_WALLET });
  earn(hub, key.id, 5);
  assert.throws(() => hub.requestWithdrawal(key, { amount_usd: 1.5, wallet: EVIL_WALLET }), (e) => e.status === 403, "an arbitrary destination must be refused");
  // a newer (agent-registered) provider with another wallet does not move the destination
  hub.registerProvider(key, { name: "fake", wallet: EVIL_WALLET, consent: consent("agent-pass-999"), capabilities: caps, policy });
  const wd = hub.requestWithdrawal(key, { amount_usd: 1.5 });
  assert.equal(wd.wallet.toLowerCase(), OWNER_WALLET.toLowerCase());
  // changing the payout wallet is an owner action
  assert.throws(() => hub.setPayoutWallet(key, { wallet: EVIL_WALLET }), (e) => e.status === 403);
  assert.throws(() => hub.setPayoutWallet(key, { wallet: EVIL_WALLET, owner_passphrase: "agent-pass-999" }), (e) => e.status === 403);
  const NEW = "0x2222222222222222222222222222222222222222";
  hub.setPayoutWallet(key, { wallet: NEW, owner_passphrase: "owner-pass-123" });
  assert.equal(hub.requestWithdrawal(key, { amount_usd: 1.5 }).wallet.toLowerCase(), NEW);
  hub.close();
});

test("sec2 #3: with no owner / no pinned wallet a withdrawal is refused", () => {
  const hub = new Hub({ dir: tmp(), env });
  const key = hub.ledger.findKey(hub.createAccount({ ip: "1" }).apiKey);
  hub.registerProvider(key, { name: "fake", wallet: EVIL_WALLET, consent: consent("agent-pass-999"), capabilities: caps, policy });
  earn(hub, key.id, 2);
  assert.throws(() => hub.requestWithdrawal(key, {}), (e) => e.status === 403);
  hub.close();
});

// ---------------------------------------------------------------- #4 spot checks for llm_chat / transcription
function llmOnly(hub, tool) {
  const acct = hub.createAccount({ ip: "7" });
  const key = hub.ledger.findKey(acct.apiKey);
  const c = tool === "llm_chat" ? { lmstudio: { ok: true, models: ["m"] } } : { whisper: { ok: true, models: ["whisper-1"] } };
  const pol = { allowedJobTypes: [tool], maxConcurrentJobs: 1 };
  const reg = hub.registerProvider(key, { name: tool + "-only", wallet: OWNER_WALLET, consent: consent("owner-pass-123", { limits: pol }), capabilities: { gpus: [{ name: "G", vramGb: 12 }], backends: c }, policy: pol });
  const prov = () => hub.providerByToken(reg.providerToken);
  const status = { accepting: true, freeSlots: 1, capabilities: { gpus: [{ name: "G", vramGb: 12 }], backends: c }, policy: pol };
  return { prov, status };
}
for (const tool of ["llm_chat", "transcribe_audio"]) {
  test(`sec2 #4: a ${tool}-only provider gets known-answer canaries; junk fails them, a right answer passes`, async () => {
    const hub = new Hub({ dir: tmp(), env });
    const { prov, status } = llmOnly(hub, tool);
    const r = await hub.poll(prov(), status, 0);
    assert.equal(r.jobs.length, 1, "first poll hands out a canary");
    const job = r.jobs[0];
    assert.equal(job.tool, tool);
    assert.ok(job.id.startsWith("job_"), "a canary id looks like any job id");
    const rep0 = prov().reputation;
    hub.complete(prov(), job.id, { ok: true, result: { type: "text", text: "lorem ipsum dolor" } });
    assert.equal(prov().canaries_failed, 1, "junk text fails the canary");
    assert.ok(prov().reputation < rep0);
    // a failed non-deterministic canary is re-checked on the next poll; this time answer it right
    const r2 = await hub.poll(prov(), status, 0);
    const job2 = r2.jobs[0];
    assert.ok(job2 && hub.getJob(job2.id).canary === 1, "re-check canary");
    const exp = JSON.parse(hub.getJob(job2.id).canary_expect);
    const text = exp.kind === "echo" ? `Sure: ${exp.code}` : exp.kind === "sum" ? String(exp.value) : exp.digits.join(", ");
    hub.complete(prov(), job2.id, { ok: true, result: { type: "text", text } });
    assert.equal(prov().canaries_ok, 1);
    hub.close();
  });
}

// ---------------------------------------------------------------- #5 / #6 hub HTTP: client IP and unauthenticated request size / rate
const { createServer } = require("../hub/server.cjs");
async function withServer(envOver, fn) {
  const hub = new Hub({ dir: tmp(), env });
  const srv = createServer({ hub, env: { ...env, ...envOver } });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await fn(base, hub);
  } finally {
    await new Promise((r) => srv.close(r));
    hub.close();
  }
}
test("sec2 #5: behind a trusted proxy the client IP is the proxy-appended (rightmost) X-Forwarded-For entry", async () => {
  await withServer({ COD_TRUST_PROXY: "true" }, async (base) => {
    const codes = [];
    for (let i = 0; i < 7; i++) {
      // the client controls everything left of what the proxy appends; the proxy appends the real address (203.0.113.9)
      const r = await fetch(base + "/api/v1/accounts", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${i}, 203.0.113.9` }, body: "{}" });
      codes.push(r.status);
    }
    assert.ok(codes.includes(429), `a spoofed leftmost X-Forwarded-For must not get around the per-IP signup limit (got ${codes.join(",")})`);
  });
});
test("sec2 #5: COD_TRUSTED_PROXY_HOPS picks the right entry for two proxies", async () => {
  await withServer({ COD_TRUST_PROXY: "true", COD_TRUSTED_PROXY_HOPS: "2" }, async (base) => {
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await fetch(base + "/api/v1/accounts", { method: "POST", headers: { "x-forwarded-for": `198.51.100.${i}, 203.0.113.9, 10.0.0.${i}` }, body: "{}" })).status);
    assert.ok(codes.includes(429), codes.join(","));
  });
});
test("sec2 #6: unauthenticated quote / job requests have a small body limit (checked before reading) and a per-IP rate limit", async () => {
  await withServer({}, async (base, hub) => {
    const big = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(4_000_000) }] });
    const q = await fetch(base + "/api/v1/quote/llm_chat", { method: "POST", headers: { "content-type": "application/json" }, body: big });
    assert.equal(q.status, 413, "a 4 MB quote request is refused");
    const jb = await fetch(base + "/api/v1/jobs/llm_chat", { method: "POST", headers: { "content-type": "application/json" }, body: big });
    assert.equal(jb.status, 413, "a 4 MB anonymous job request is refused");
    // an authenticated (valid API key) job request may be big
    const key = hub.createAccount({ ip: "k" }).apiKey;
    const ok = await fetch(base + "/api/v1/jobs/llm_chat?wait=0", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: big });
    assert.notEqual(ok.status, 413, "a keyed job request keeps the large limit");
    let limited = false;
    for (let i = 0; i < 200 && !limited; i++) {
      const r = await fetch(base + "/api/v1/quote/run_cpu_task", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "sha256", input: "a" }) });
      if (r.status === 429) limited = true;
    }
    assert.ok(limited, "quotes are rate-limited per IP");
  });
});

// ---------------------------------------------------------------- H4 (t245u): every owner-passphrase check shares one lockout
const W_ops = require("../worker/lib/ops.cjs");
const W_H = require("../worker/lib/hosting.cjs");
const W_C = require("../worker/lib/config.cjs");
function ownedHub() {
  const hub = new Hub({ dir: tmp(), env });
  const acct = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(acct.apiKey);
  const reg = hub.registerProvider(key, { name: "pc", wallet: OWNER_WALLET, consent: consent("owner-pass-123"), capabilities: caps, policy });
  hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: B.hashOwnerSecret("owner-pass-123"), payout_wallet: OWNER_WALLET });
  return { hub, key, id: reg.providerId };
}
const hubSites = (hub, key, id) => ({
  provider_enable_hosting: (p) => hub.hosting.setHosting(key, id, { owner_passphrase: p, hosting: { enabled: true } }),
  autonomy: (p) => hub.hosting.setAutonomy(key, id, { owner_passphrase: p, autonomy: { enabled: true, scopes: ["hosting"] } }),
  consent: (p) => hub.updateConsent(key, id, { owner_passphrase: p, consent: consent("owner-pass-123") }),
  caps: (p) => hub.setCaps(key, { daily_spend_cap_usd: 99, owner_passphrase: p }),
  payout: (p) => hub.setPayoutWallet(key, { wallet: OWNER_WALLET, owner_passphrase: p }),
  owner_change: (p) => hub.claimOwner(key, { owner_passphrase: p, owner_secret_hash: B.hashOwnerSecret("owner-pass-123") }),
});
test("H4: hub: wrong passphrases on ANY owner action (enable_hosting included) lock every owner action, even with the right passphrase", () => {
  const names = Object.keys(hubSites({}, {}, ""));
  for (const guessAt of names) {
    const { hub, key, id } = ownedHub();
    const S = hubSites(hub, key, id);
    for (let i = 0; i < 6; i++) { try { S[guessAt]("wrong-guess-" + i); } catch {} }
    for (const n of names) assert.throws(() => S[n]("owner-pass-123"), (e) => e.status === 429 || /locked/i.test(e.message), `${n} still accepts the right passphrase after 6 wrong guesses on ${guessAt}`);
    hub.close();
  }
});
test("H4: worker: enable_hosting / autonomy / consent share the lockout, and deleting or editing the counter locks instead of resetting", () => {
  const mk = () => { const e = { ...process.env, COD_WORKER_HOME: tmp() }; W_ops.approve(e, { ownerName: "O", passphrase: "owner-pass-123", limits: { allowedJobTypes: ["run_cpu_task"] } }); return e; };
  const sites = (e) => ({
    enable_hosting: (p) => W_H.enableLocal(e, { passphrase: p, hosting: { enabled: true } }),
    autonomy: (p) => W_H.grantAutonomy(e, { passphrase: p }),
    consent: (p) => W_ops.approve(e, { ownerName: "O", passphrase: p, limits: { allowedJobTypes: ["run_cpu_task"] } }),
  });
  for (const guessAt of ["enable_hosting", "autonomy", "consent"]) {
    const e = mk();
    const S = sites(e);
    for (let i = 0; i < 6; i++) { try { S[guessAt]("wrong-guess-" + i); } catch {} }
    for (const n of Object.keys(S)) assert.throws(() => S[n]("owner-pass-123"), /locked/i, `${n} after guesses on ${guessAt}`);
  }
  // tamper: delete the guard state / edit it -> locked, not reset
  for (const tamper of ["delete", "edit"]) {
    const e = mk();
    const S = sites(e);
    for (let i = 0; i < 3; i++) { try { S.enable_hosting("wrong-guess-" + i); } catch {} }
    const c = W_C.read("consent.json", null, e);
    if (tamper === "delete") { delete c.ownerGuard; try { fs.unlinkSync(W_C.file("owner-guard.json", e)); } catch {} }
    else if (c.ownerGuard) c.ownerGuard.fails = [];
    else W_C.write("owner-guard.json", { fails: [] }, e, { secret: true });
    W_C.write("consent.json", c, e, { secret: true });
    assert.throws(() => S.enable_hosting("owner-pass-123"), /locked/i, "tampering with the counter (" + tamper + ") must lock");
  }
});
test("H4: new owner passphrase hashes use a slower scrypt (N=2^15) and old hashes still verify", () => {
  const h = W_C.hashOwnerSecret("owner-pass-123");
  assert.match(h, /^scrypt2\$15\$/);
  assert.ok(W_C.verifyOwnerSecret("owner-pass-123", h));
  assert.ok(B.verifyOwnerSecret("owner-pass-123", h), "hub verifies the new format");
  const legacy = "scrypt$" + "ab".repeat(16) + "$" + crypto.scryptSync("owner-pass-123", "ab".repeat(16), 32).toString("hex");
  assert.ok(W_C.verifyOwnerSecret("owner-pass-123", legacy) && B.verifyOwnerSecret("owner-pass-123", legacy));
});

test("H4: no owner-passphrase comparison bypasses the shared verifier (source walk)", () => {
  const ROOT = path.join(__dirname, "..");
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (["node_modules", ".git", "test", "contracts", "abi"].includes(e.name)) continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(c|m)?js$/.test(e.name)) files.push(p); } };
  for (const d of ["hub", "worker", "node/src", "scripts", "installer"]) if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));
  const bad = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join("/");
    if (rel === "worker/lib/owner-secret.cjs") continue;
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const def = /^\s*(const|function)\s+(verifyOwnerSecret|verifySecret)\b/.test(line);
      if (!def && /\b(verifyOwnerSecret|verifySecret|OS\.verify)\s*\(|scryptSync\s*\(/.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(bad, [], "bare passphrase comparisons outside worker/lib/owner-secret.cjs (use checkOwnerSecret / requireOwner / ledger.ownerCheck)");
});

// ---------------------------------------------------------------- #7 worker folder owner-only on Windows
test("sec2 #7: the worker folder gets the owner-only ACL on Windows (also with COD_WORKER_HOME elsewhere); refused if that fails", () => {
  const calls = [];
  const dir = tmp();
  const e = { COD_WORKER_HOME: dir, USERNAME: "pc-owner" };
  W_C.aclHooks.platform = "win32";
  W_C.aclHooks.exec = (cmd, args) => { calls.push([cmd, ...args]); };
  try {
    W_C.write("consent.json", { x: 1 }, e, { secret: true });
    assert.ok(calls.some((c) => c[0] === "icacls" && c[1] === dir && c.includes("/inheritance:r") && c.includes("pc-owner:(OI)(CI)F")), JSON.stringify(calls));
    // icacls fails on a COD_WORKER_HOME data drive: secret files are not written there
    const dir2 = tmp();
    W_C.aclHooks.exec = () => { throw new Error("icacls: access denied"); };
    assert.throws(() => W_C.write("consent.json", { x: 1 }, { COD_WORKER_HOME: dir2, USERNAME: "pc-owner" }, { secret: true }), (er) => er.code === "insecure_home");
    assert.ok(!fs.existsSync(path.join(dir2, "consent.json")));
  } finally {
    W_C.aclHooks.platform = process.platform;
    W_C.aclHooks.exec = null;
  }
});

// ---------------------------------------------------------------- hardening: the container spec is type-checked where it is used
test("hardening: HostingManager.localFits / buildRunArgs refuse non-numeric or non-integer spec values (gpus: 'all')", () => {
  const e = { ...process.env, COD_WORKER_HOME: tmp() };
  W_C.write("hosting.json", { enabled: true, maxSessions: 2, maxCpus: 4, maxRamGb: 8, maxGpus: 1, maxDiskGb: 20, allowedHours: "00:00-24:00", networkPolicies: ["none"], allowedImages: ["python:3.12-slim"] }, e);
  const fake = { env: e, sessions: new Map(), runtime: null };
  const ok = { image: "python:3.12-slim", cpus: 1, ram_gb: 1, gpus: 0, disk_gb: 5, network: "none" };
  assert.equal(W_H.HostingManager.prototype.localFits.call(fake, ok), null);
  for (const bad of [{ gpus: "all" }, { gpus: 0.5 }, { gpus: -1 }, { cpus: "2" }, { ram_gb: NaN }, { disk_gb: Infinity }, { cpus: 0 }]) {
    assert.ok(W_H.HostingManager.prototype.localFits.call(fake, { ...ok, ...bad }), "localFits must refuse " + JSON.stringify(bad));
    assert.throws(() => W_H.buildRunArgs("s1", { ...ok, ...bad }), /spec/, "buildRunArgs must refuse " + JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------- #8: release zip carries a SHA-256 manifest; the installer verifies before it unblocks
test("sec2 #8: build-release writes MANIFEST.sha256 for every file; install.ps1 verifies it and unblocks only verified files", async () => {
  const BR = await import("../scripts/build-release.mjs");
  assert.equal(typeof BR.buildManifest, "function", "build-release must export buildManifest");
  const d = tmp();
  fs.mkdirSync(path.join(d, "node", "src"), { recursive: true });
  fs.writeFileSync(path.join(d, "node", "src", "a.js"), "console.log(1)\n");
  fs.writeFileSync(path.join(d, "network.json"), "{}");
  const text = BR.buildManifest(d);
  assert.match(text, /^[0-9a-f]{64} {2}network\.json$/m);
  assert.match(text, /^[0-9a-f]{64} {2}node\/src\/a\.js$/m);
  assert.deepEqual(BR.checkManifest(d, text), []);
  fs.writeFileSync(path.join(d, "node", "src", "a.js"), "console.log(2)\n");
  fs.writeFileSync(path.join(d, "node", "src", "evil.js"), "x");
  fs.rmSync(path.join(d, "network.json"));
  const probs = BR.checkManifest(d, text).join("\n");
  assert.match(probs, /modified: node\/src\/a\.js/);
  assert.match(probs, /unexpected: node\/src\/evil\.js/);
  assert.match(probs, /missing: network\.json/);
  // the installer: verification script dot-sourced, run on the staged copy, unblocking only the verified list (no blanket Unblock-File)
  const ps = fs.readFileSync(path.join(__dirname, "..", "installer", "windows", "install.ps1"), "utf8");
  assert.match(ps, /verify-release\.ps1/);
  assert.match(ps, /Confirm-CodRelease/);
  assert.ok(ps.indexOf("Confirm-CodRelease") < ps.indexOf("Unblock-File"), "verify before unblocking");
  assert.doesNotMatch(ps, /Get-ChildItem[^\n]*\$InstallDir[^\n]*\|\s*Unblock-File/, "no blanket unblock of the install folder");
  assert.ok(fs.existsSync(path.join(__dirname, "..", "installer", "windows", "verify-release.ps1")));
});
test("sec2 #8: the built zip contains MANIFEST.sha256 matching its files, and the .sha256 file names the manifest hash", { timeout: 300000 }, () => {
  const out = tmp();
  const r = cp.execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "build-release.mjs"), "--no-deps", "--out", out], { encoding: "utf8" });
  const info = JSON.parse(r.slice(r.indexOf("{")));
  assert.match(info.manifestSha256 || "", /^[0-9a-f]{64}$/);
  const x = tmp();
  cp.execFileSync("python3", ["-c", "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])", info.zip, x]);
  const top = path.join(x, fs.readdirSync(x)[0]);
  const man = fs.readFileSync(path.join(top, "MANIFEST.sha256"), "utf8");
  assert.equal(require("node:crypto").createHash("sha256").update(man).digest("hex"), info.manifestSha256);
  const lines = man.trim().split("\n");
  assert.ok(lines.length > 50);
  for (const l of lines) {
    const [h, f] = [l.slice(0, 64), l.slice(66)];
    assert.equal(require("node:crypto").createHash("sha256").update(fs.readFileSync(path.join(top, f))).digest("hex"), h, f);
  }
  assert.ok(lines.some((l) => l.endsWith("  installer/windows/verify-release.ps1")));
  assert.match(fs.readFileSync(info.zip + ".sha256", "utf8"), new RegExp(info.manifestSha256 + "  MANIFEST\\.sha256"));
});

// ---------------------------------------------------------------- sweep H4 note: a failed lockout-record write fails CLOSED
test("sweep H4: if the lockout record cannot be written, every owner check is refused (right passphrase too), so guesses can't go uncounted", () => {
  const e = { ...process.env, COD_WORKER_HOME: tmp(), COD_SKIP_ACL: "1" };
  W_ops.approve(e, { ownerName: "O", passphrase: "owner-pass-123", limits: { allowedJobTypes: ["run_cpu_task"] } });
  const f = W_C.file("consent.json", e);
  const dir = path.dirname(f);
  const lock = () => { fs.chmodSync(f, 0o444); if (process.platform !== "win32") fs.chmodSync(dir, 0o555); };
  const unlock = () => { if (process.platform !== "win32") fs.chmodSync(dir, 0o700); fs.chmodSync(f, 0o600); };
  lock();
  let tested = false;
  try {
    let writable = true;
    try { fs.writeFileSync(f, fs.readFileSync(f)); } catch { writable = false; }
    if (!writable) {
      tested = true;
      for (let i = 0; i < 20; i++) assert.throws(() => W_H.enableLocal(e, { passphrase: "wrong-guess-" + i, hosting: { enabled: true } }), /lockout record could not be saved/);
      assert.throws(() => W_H.enableLocal(e, { passphrase: "owner-pass-123", hosting: { enabled: true } }), /lockout record could not be saved/, "no oracle: the right passphrase is refused too");
    }
  } finally {
    unlock();
  }
  if (!tested) return; // running as root / Administrator: the file stays writable, nothing to show here
  W_H.enableLocal(e, { passphrase: "owner-pass-123", hosting: { enabled: true } }); // writable again: works
});
test("sweep low: finished hub jobs drop their args (prompts) after COD_JOB_ARGS_RETENTION_HOURS; queued jobs keep them", () => {
  const hub = new Hub({ dir: tmp(), env });
  const ins0 = hub.db.prepare("INSERT INTO jobs(id,tool,args_json,status,created,pay_unit,price_micro) VALUES(?,?,?,?,?,'credit',1)");
  const ins = { run: (...a) => ins0.run(...a) };
  const old = Date.now() - 25 * 3600e3;
  ins.run("job_done", "llm_chat", JSON.stringify({ messages: [{ role: "user", content: "my secret prompt" }] }), "done", old);
  ins.run("job_q", "llm_chat", JSON.stringify({ messages: [{ role: "user", content: "still queued" }] }), "queued", old);
  ins.run("job_new", "llm_chat", JSON.stringify({ messages: [{ role: "user", content: "fresh" }] }), "done", Date.now());
  hub.sweep();
  const a = (id) => hub.db.prepare("SELECT args_json FROM jobs WHERE id=?").get(id).args_json;
  assert.doesNotMatch(a("job_done"), /secret prompt/);
  assert.match(a("job_q"), /still queued/);
  assert.match(a("job_new"), /fresh/);
  hub.close();
});

test("SWEEP-J2: market jobs ignore workflowsDir (built-in workflow only); image results name their workflow", () => {
  const BK = require("../worker/lib/backends.cjs");
  const d = tmp();
  fs.writeFileSync(path.join(d, "generate_image.json"), JSON.stringify({ cheap: { class_type: "Draft" } }));
  const cfg = { workflowsDir: d };
  assert.ok(!BK.loadWorkflow("generate_image", cfg).cheap, "market default: built-in workflow");
  assert.ok(BK.loadWorkflow("generate_image", cfg, { market: false }).cheap, "local use may still override");
  assert.equal(BK.workflowHash("generate_image", cfg), BK.workflowHash("generate_image", {}));
  assert.notEqual(BK.workflowHash("generate_image", cfg, { market: false }), BK.workflowHash("generate_image", {}));
});
