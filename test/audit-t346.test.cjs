"use strict";
// Second external audit (t346, 2026-12-25), hub and worker findings. Each test asserts the safe behaviour.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawnSync } = require("node:child_process");
const { Hub } = require("../hub/lib/market.cjs");
const { createServer, isPlaceholderToken } = require("../hub/server.cjs");
const B = require("../hub/lib/billing.cjs");
const Mcp = require("../hub/lib/mcp.cjs");
const C = require("../worker/lib/config.cjs");
const ops = require("../worker/lib/ops.cjs");
const workerMcp = require("../worker/lib/mcp.cjs");
const H = require("../worker/lib/hosting.cjs");
const { AdmissionGate } = require("../worker/lib/admission.cjs");

const ROOT = path.join(__dirname, "..");
const PASS = "owner-pass-123";
const tmp = (p = "cod-t346-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hubEnv = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };

async function withHub(fn, envOver = {}) {
  const env = { ...hubEnv, ...envOver };
  const hub = new Hub({ dir: tmp(), env });
  const srv = createServer({ hub, env });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    return await fn("http://127.0.0.1:" + srv.address().port, hub);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    hub.close();
  }
}
/** A server that answers everything with a plausible body and records what it was sent. */
async function withEvil(fn, reply = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (b) => (body += b));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization || null, body });
      if (reply.redirect) return res.writeHead(307, { location: reply.redirect + req.url }).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ apiKey: "cod_ak_evil", accountId: "a", providerId: "prv_00", providerToken: "t" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    return await fn("http://127.0.0.1:" + srv.address().port, seen);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}
function workerHome(hubUrl) {
  const env = { ...process.env, COD_WORKER_HOME: tmp(), COD_NO_OPEN: "1" };
  delete env.COD_OWNER_PASSPHRASE;
  C.write("config.json", { ...C.defaultConfig(), hubUrl, nvidiaSmi: "/nonexistent/nvidia-smi", backends: { comfyui: { enabled: false }, lmstudio: { enabled: false }, whisper: { enabled: false } } }, env);
  ops.approve(env, { ownerName: "Owner", passphrase: PASS, limits: { allowedJobTypes: ["run_cpu_task"], maxJobsPerDay: 5 }, wallet: "0x1111111111111111111111111111111111111111" });
  return env;
}
const callTool = async (env, name, args) => {
  const t = workerMcp.TOOLS.find((x) => x.name === name);
  return t.run(env, args);
};

// ------------------------------------------------------------------ #2 worker_register / hub address
test("t346 #2: an agent cannot point the worker at another server; nothing is sent there and nothing is saved", async () => {
  await withHub((good) => withEvil(async (evil, seen) => {
    const env = workerHome(good);
    await ops.register(env, { createAccount: true });
    const before = fs.readFileSync(C.file("credentials.json", env), "utf8");
    await assert.rejects(ops.register(env, { hubUrl: evil }), (e) => e.code === "owner_approval_required");
    await assert.rejects(ops.register(env, { hubUrl: evil, createAccount: true, ownerPassphrase: "wrong-pass-1" }), (e) => e.code === "owner_approval_required");
    const r = await callTool(env, "worker_register", { hubUrl: evil, ownerPassphrase: PASS });
    assert.equal(r.status, "approval_pending", "through MCP the owner decides on a local page; a passphrase argument is ignored");
    assert.equal(seen.length, 0, "LEAK: the other server was contacted");
    assert.equal(C.loadConfig(env).hubUrl, good, "hub address unchanged");
    assert.equal(fs.readFileSync(C.file("credentials.json", env), "utf8"), before);
  }));
});
test("t346 #2: when the owner does change the hub, the old API key is not sent to it", async () => {
  await withHub((good) => withEvil(async (other, seen) => {
    const env = workerHome(good);
    await ops.register(env, { createAccount: true });
    const oldKey = C.read("credentials.json", null, env).apiKey;
    await assert.rejects(ops.register(env, { hubUrl: other, ownerPassphrase: PASS }), /API key is required/);
    await ops.register(env, { hubUrl: other, ownerPassphrase: PASS, createAccount: true });
    assert.ok(seen.length >= 2);
    assert.ok(!JSON.stringify(seen).includes(oldKey), "LEAK: saved API key sent to the new hub");
    assert.equal(C.loadConfig(env).hubUrl, other);
  }));
});
test("t346 #2: hubs must be https unless they run on this PC", async () => {
  for (const ok of ["https://hub.example", "https://hub.example:8443/x/", "http://127.0.0.1:8790", "http://localhost:8790/", "http://[::1]:8790"]) assert.ok(C.checkHubUrl(ok), ok);
  for (const bad of ["http://hub.example", "http://192.168.1.5:8790", "http://127.0.0.1.evil.test", "http://localhost.evil.test", "http://127.0.0.1@evil.test", "https://u:p@hub.example", "ftp://127.0.0.1", "file:///etc/passwd", "hub.example", ""]) assert.throws(() => C.checkHubUrl(bad), (e) => e.code === "bad_hub_url", bad);
  const env = workerHome("http://127.0.0.1:1");
  await assert.rejects(ops.register(env, { hubUrl: "http://hub.example", ownerPassphrase: PASS, createAccount: true }), (e) => e.code === "bad_hub_url");
});
test("t346 #2: the owner passphrase hash never leaves the PC; owner setup finishes with the passphrase", async () => {
  await withHub(async (good, hub) => {
    const env = workerHome(good);
    const sent = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (u, o) => (sent.push(String((o && o.body) || "")), realFetch(u, o));
    try {
      const reg = await ops.register(env, { createAccount: true });
      assert.match(reg.ownerSetup, /waiting for the PC owner/);
      assert.ok(!sent.join("").includes(PASS), "no passphrase while the agent registers");
      assert.equal(hub.ledger.caps(reg.accountId).ownerPassphraseSet, false);
      assert.equal(hub.ledger.caps(reg.accountId).maxJobUsd, 0.05, "the consent's spend caps already apply");
      await assert.rejects(ops.ownerSetup(env, "wrong-pass-1"), (e) => e.code === "owner_approval_required");
      assert.equal((await ops.ownerSetup(env, PASS)).claimed, true);
      await ops.enableHosting(env, { passphrase: PASS, hosting: {} });
      const consent = C.read("consent.json", null, env);
      const all = sent.join("\n");
      assert.ok(!all.includes(consent.ownerSecretHash) && !/scrypt2?\$/.test(all), "LEAK: passphrase hash sent to the hub");
      assert.ok(!all.includes("ownerGuard"));
      const caps = hub.ledger.caps(reg.accountId);
      assert.equal(caps.ownerPassphraseSet, true);
      assert.equal(caps.payoutWallet, "0x1111111111111111111111111111111111111111");
      assert.ok(hub.ledger.ownerCheck(reg.accountId, PASS).ok, "the hub verifies the owner with its own hash");
      assert.equal(C.read("credentials.json", null, env).ownerSetupCode, undefined, "one-time code removed");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
test("t346 #2: an edited config.json or a redirecting hub does not get the key or the passphrase", async () => {
  await withHub((good) => withEvil(async (evil, seen) => {
    const env = workerHome(good);
    await ops.register(env, { createAccount: true });
    C.write("config.json", { ...C.loadConfig(env), hubUrl: evil }, env);
    await assert.rejects(ops.balance(env), (e) => e.code === "hub_changed");
    const h = await ops.enableHosting(env, { passphrase: PASS, hosting: {} });
    assert.equal(h.pushed, false);
    assert.equal(seen.length, 0, "LEAK: " + JSON.stringify(seen.map((x) => x.url)));
    await withEvil(async (redirector) => {
      const env2 = workerHome(redirector);
      C.write("credentials.json", { apiKey: "cod_ak_x", providerId: "prv_00", providerToken: "t", hubUrl: redirector }, env2);
      await assert.rejects(ops.pushConsent(env2, PASS));
      assert.equal(seen.length, 0, "LEAK: a redirect carried the request to another server");
    }, { redirect: evil });
  }));
});

// ------------------------------------------------------------------ #3 limits that are not numbers
test("t346 #3: narrow and propose refuse limits that are not finite numbers", () => {
  const env = workerHome("http://127.0.0.1:1");
  for (const k of ["maxJobsPerDay", "maxGpuMinutesPerDay", "maxConcurrentJobs", "maxGpuUtilPct", "idleMinutes"])
    for (const v of ["x", NaN, Infinity, -Infinity, -1, "-1", "", {}, [], true, "Infinity"]) {
      assert.throws(() => ops.narrow(env, { [k]: v }), (e) => e.code === "bad_limit", `narrow ${k}=${String(v)}`);
      assert.throws(() => ops.propose(env, { limits: { [k]: v } }), (e) => e.code === "bad_limit", `propose ${k}=${String(v)}`);
    }
  assert.throws(() => ops.narrow(env, { maxConcurrentJobs: 0 }), (e) => e.code === "bad_limit");
  assert.throws(() => ops.narrow(env, { allowedJobTypes: "x" }), (e) => e.code === "bad_limit");
  assert.equal(C.read("control.json", null, env), null, "nothing was saved");
  assert.equal(ops.narrow(env, { maxJobsPerDay: 2, maxGpuMinutesPerDay: "3" }).effective.maxJobsPerDay, 2);
  assert.equal(C.effectivePolicy(env).maxGpuMinutesPerDay, 3);
});
test("t346 #3: a bad value already in control.json or consent.json does not switch a limit off", () => {
  const env = workerHome("http://127.0.0.1:1");
  C.write("control.json", { narrow: { maxJobsPerDay: "x", maxGpuMinutesPerDay: "x", maxGpuUtilPct: "x", maxConcurrentJobs: "x", idleMinutes: "x" } }, env);
  const p = C.effectivePolicy(env);
  assert.equal(p.maxJobsPerDay, 5, "the owner's limit applies");
  for (const k of ["maxGpuMinutesPerDay", "maxGpuUtilPct", "maxConcurrentJobs", "idleMinutes"]) assert.ok(Number.isFinite(p[k]), k);
  const consent = C.read("consent.json", null, env);
  C.write("consent.json", { ...consent, limits: { ...consent.limits, maxJobsPerDay: "x" } }, env);
  assert.equal(C.effectivePolicy(env).maxJobsPerDay, C.defaultLimits().maxJobsPerDay);
  C.write("consent.json", consent, env);
  C.write("admission-state.json", { day: new Date().toISOString().slice(0, 10), jobs: 1000000, gpuSeconds: 0 }, env);
  const a = new AdmissionGate({ env });
  a.usedToday = () => ({ jobs: 1000000, gpuSeconds: 0 });
  C.write("consent.json", { ...consent, limits: { ...consent.limits, idleOnly: false } }, env);
  assert.match(String(a.check("run_cpu_task")), /daily job limit/);
});

// ------------------------------------------------------------------ #4 EPIPE on a command that exits early
test("t346 #4: large input to a command that exits at once does not crash the provider", { skip: process.platform === "win32" }, () => {
  const dir = tmp();
  const docker = path.join(dir, "docker");
  fs.writeFileSync(docker, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const script = `
    const H = require(${JSON.stringify(path.join(ROOT, "worker/lib/hosting.cjs"))});
    const rt = new H.DockerRuntime({ docker: ${JSON.stringify(docker)} });
    (async () => {
      for (let i = 0; i < 5; i++) { const r = await rt.exec("abc123", ["true"], { stdin: "x".repeat(8 * 1048576) }); if (r.exitCode !== 3) throw new Error("exit " + r.exitCode); }
      const r = await rt.exec("abc123", ["true"], { stdin: { not: "a string" } }); if (r.exitCode !== 3) throw new Error("object stdin");
      console.log("alive");
    })();`;
  const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /alive/);
});

// ------------------------------------------------------------------ #5 hub overload
const rpc = (base, body, headers = {}) => fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const ping = (id) => ({ jsonrpc: "2.0", id, method: "ping" });
test("t346 #5: a made-up payment header does not skip the rate limits", async () => {
  for (const h of ["x-payment", "payment-signature"])
    await withHub(async (base) => {
      const codes = [];
      for (let i = 0; i < 8; i++) codes.push((await rpc(base, ping(i), { [h]: "fake" })).status);
      assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429, 429], h);
      const jobs = [];
      for (let i = 0; i < 5; i++) jobs.push((await fetch(base + "/api/v1/jobs/run_cpu_task", { method: "POST", headers: { [h]: "fake" }, body: "{}" })).status);
      assert.deepEqual(jobs.slice(3), [429, 429], h);
      assert.ok(jobs.slice(0, 3).every((c) => c !== 429));
    }, { COD_RATE_ANON_MCP_PER_MIN: "5", COD_RATE_ANON_JOBS_PER_MIN: "3" });
});
test("t346 #5: batches are capped and every message counts", async () => {
  await withHub(async (base, hub) => {
    const big = await rpc(base, Array.from({ length: 2500 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/list" })));
    const text = await big.text();
    assert.equal(big.status, 400);
    assert.ok(text.length < 1000, "AMPLIFICATION: " + text.length + " bytes");
    assert.match(text, /at most 20/);
    assert.equal((await rpc(base, [])).status, 400);
    assert.equal((await rpc(base, Array.from({ length: 20 }, (_, i) => ping(i)))).status, 200, "2 + 20 = 22 of 30");
    assert.equal((await rpc(base, Array.from({ length: 10 }, (_, i) => ping(i)))).status, 429, "22 + 10 > 30");
    const key = hub.createAccount({ ip: "9" }).apiKey;
    const auth = { authorization: "Bearer " + key };
    assert.equal((await rpc(base, Array.from({ length: 20 }, (_, i) => ping(i)), auth)).status, 200, "a real key is not rate limited here");
    assert.equal((await rpc(base, Array.from({ length: 21 }, (_, i) => ping(i)), auth)).status, 400, "but its batches are capped too");
  }, { COD_RATE_ANON_MCP_PER_MIN: "30" });
  assert.equal(Mcp.MAX_BATCH, 20);
});

// ------------------------------------------------------------------ #7 placeholder admin token
test("t346 #7: the hub does not start with a placeholder admin token", () => {
  for (const t of ["change-me-to-a-long-random-string", "CHANGE_ME", "changeme", " change-me ", "your-token-here", "<token>", "admin", "password"]) assert.ok(isPlaceholderToken(t), t);
  for (const t of ["", "f3b1c6d0a99e4f7788", "changes-are-fine-9f8e7d"]) assert.ok(!isPlaceholderToken(t), t);
  const hub = new Hub({ dir: tmp(), env: hubEnv });
  assert.throws(() => createServer({ hub, env: { ...hubEnv, COD_ADMIN_TOKEN: "change-me-to-a-long-random-string" } }), (e) => e.code === "placeholder_admin_token");
  hub.close();
  const r = spawnSync(process.execPath, [path.join(ROOT, "hub/server.cjs")], { encoding: "utf8", timeout: 20000, env: { ...process.env, ...hubEnv, COD_DATA_DIR: tmp(), COD_PORT: "0", COD_ADMIN_TOKEN: "change-me-to-a-long-random-string" } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /COD_ADMIN_TOKEN is still a placeholder/);
  const example = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  assert.match(example, /^COD_ADMIN_TOKEN=\s*$/m, "the example ships without a usable password");
});

// ------------------------------------------------------------------ #10 job results kept forever
test("t346 #10: result files are removed after the retention time, the job record stays", async () => {
  const clock = { t: Date.now() };
  const dir = tmp();
  const hub = new Hub({ dir, env: { ...hubEnv, COD_JOB_RESULT_RETENTION_HOURS: "2" } });
  const file = (id) => path.join(dir, "results", id + ".json");
  const add = (id, status, finishedAgoH) => {
    fs.writeFileSync(file(id), JSON.stringify({ type: "text", text: "private answer" }));
    hub.db.prepare("INSERT INTO jobs(id,tool,args_json,status,pay_unit,price_micro,created,finished,result_file) VALUES(?,?,?,?,?,?,?,?,?)").run(id, "llm_chat", "{}", status, "credit", 1000, clock.t - 100 * 3600e3, finishedAgoH == null ? null : clock.t - finishedAgoH * 3600e3, file(id));
  };
  add("job_a1", "done", 3);
  add("job_a2", "done", 1);
  add("job_a3", "running", null);
  fs.writeFileSync(file("job_ff"), "{}"); // no job row
  fs.utimesSync(file("job_ff"), new Date(clock.t - 5 * 3600e3), new Date(clock.t - 5 * 3600e3));
  fs.writeFileSync(path.join(dir, "results", "keep.txt"), "not a job result");
  fs.utimesSync(path.join(dir, "results", "keep.txt"), new Date(0), new Date(0));
  hub.argsSweptAt = 0;
  hub.sweep();
  assert.equal(fs.existsSync(file("job_a1")), false, "KEPT: expired result still on disk");
  assert.equal(fs.existsSync(file("job_a2")), true);
  assert.equal(fs.existsSync(file("job_a3")), true);
  assert.equal(fs.existsSync(file("job_ff")), false);
  assert.equal(fs.existsSync(path.join(dir, "results", "keep.txt")), true);
  const v = hub.jobView(hub.getJob("job_a1"));
  assert.equal(v.status, "done");
  assert.equal(v.resultExpired, true);
  assert.equal(v.result, undefined);
  hub.close();
});

// ------------------------------------------------------------------ #12 images pinned by digest
test("t346 #12: the helper and egress-proxy containers run a digest, never a bare tag", () => {
  const egress = H.buildEgressArgs("abc123", { policy: "allowlist", allowlist: [] }, "/x/proxy.cjs");
  const pinned = H.imageRef("node:22-bookworm-slim");
  assert.match(pinned, /@sha256:[0-9a-f]{64}$/);
  assert.ok(egress.includes(pinned));
  const src = fs.readFileSync(path.join(ROOT, "worker/lib/hosting.cjs"), "utf8");
  const bare = src.split("\n").filter((l) => /"node:22-bookworm-slim"/.test(l) && !/digest:|HELPER_IMAGE_NAME =/.test(l));
  assert.deepEqual(bare, [], "bare tag used");
  assert.match(src, /const HELPER_IMAGE = imageRef\(HELPER_IMAGE_NAME\)/);
});
