"use strict";
// Security / reliability regression tests for Gaming PC VRAM unload & pause mode (audit of gaming-mode-testnet).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const C = require("../worker/lib/config.cjs");
const OPS = require("../worker/lib/ops.cjs");
const VU = require("../worker/lib/vram-unload.cjs");
const GM = require("../worker/lib/gaming-mode.cjs");
const JOBS = require("../worker/lib/jobs.cjs");
const { AdmissionGate } = require("../worker/lib/admission.cjs");

function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-gaming-sec-"));
  return { dir, env: { ...process.env, COD_WORKER_HOME: dir } };
}
function approveOwner(env) {
  const limits = { ...C.defaultLimits(), idleOnly: false, maxConcurrentJobs: 2 };
  OPS.propose(env, { limits, proposedBy: "test" });
  OPS.approve(env, { ownerName: "tester", passphrase: "test-passphrase-123", limits });
}
function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) }));
  });
}
const lmsConfig = (url, gaming = {}) => {
  const d = C.defaultConfig();
  return { ...d, backends: { ...d.backends, lmstudio: { enabled: true, url, kind: "lmstudio" } }, gaming: { ...d.gaming, ...gaming } };
};

test("lms CLI never receives a flag-like or shell-metacharacter model id (--all, -flag, & ...)", async () => {
  const s = await listen((req, res) => { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); });
  try {
    for (const bad of ["--all", "-a", "m & calc.exe", "m|whoami", "m\"x", "../../etc/passwd", "a\nb"]) {
      const calls = [];
      const execFn = async (cmd, args) => { calls.push({ cmd, args }); return { ok: true, code: 0 }; };
      const config = lmsConfig(s.url);
      const u = await VU.unloadModels({ models: [{ publicId: bad, backendId: bad }], config, lmsProbe: { server: "LM Studio" }, execFn });
      const r = await VU.reloadModels({ models: [{ publicId: bad, backendId: bad }], config, lmsProbe: { server: "LM Studio" }, execFn });
      assert.equal(calls.length, 0, `lms CLI must not be invoked with ${JSON.stringify(bad)}`);
      assert.equal(u.ok, false);
      assert.equal(r.ok, false);
    }
    // ordinary ids (including HF-style paths and spaces) still reach the CLI unchanged
    for (const good of ["qwen3-4b", "lmstudio-community/Qwen2.5-7B-GGUF/qwen2.5-7b-q4_k_m.gguf", "my model"]) {
      const calls = [];
      await VU.unloadModels({ models: [{ publicId: good, backendId: good }], config: lmsConfig(s.url), lmsProbe: { server: "LM Studio" }, execFn: async (cmd, args) => { calls.push(args); return { ok: true }; } });
      assert.deepEqual(calls, [["unload", good]]);
    }
  } finally {
    await s.close();
  }
});

test("custom unload/reload commands: inline shell scripts and shell operators are refused, model id only via env", async () => {
  const s = await listen((req, res) => { res.writeHead(404); res.end("{}"); });
  try {
    for (const cmd of ["sh -c 'touch /tmp/pwned'", "bash -c id", "cmd.exe /c calc", "powershell -Command calc", "/bin/tool && rm -rf x", "/bin/tool; id", "/bin/tool `id`", "/bin/tool $(id)"]) {
      const calls = [];
      const config = lmsConfig(s.url, { unloadCommand: cmd });
      const u = await VU.unloadModels({ models: [{ publicId: "m", backendId: "m" }], config, lmsProbe: { server: "LM Studio" }, execFn: async (c, a) => { calls.push(c); return { ok: false, code: 1 }; } });
      assert.equal(u.ok, false, cmd);
      assert.ok(!calls.some((c) => c !== "lms"), `custom command ran: ${cmd}`);
    }
    const seen = [];
    const evil = "m; touch /tmp/pwned";
    const config = lmsConfig(s.url, { unloadCommand: "/opt/cod/unload.sh --quiet" });
    const u = await VU.unloadModels({ models: [{ publicId: evil, backendId: evil }], config, lmsProbe: { server: "LM Studio" }, execFn: async (c, a, o) => { seen.push({ c, a, id: o.env.COD_MODEL_ID }); return { ok: true }; } });
    assert.equal(u.ok, true);
    assert.deepEqual(seen, [{ c: "/opt/cod/unload.sh", a: ["--quiet"], id: evil }]);
  } finally {
    await s.close();
  }
});

test("backend unload calls do not follow redirects (API key stays on the configured backend) and bound the response body", async () => {
  let leaked = null;
  const other = await listen((req, res) => { leaked = req.headers.authorization || "none"; res.writeHead(200); res.end("{}"); });
  const redir = await listen((req, res) => { res.writeHead(307, { location: other.url + req.url }); res.end(); });
  try {
    const config = lmsConfig(redir.url);
    config.backends.lmstudio.apiKey = "secret-lms-key-123";
    const u = await VU.unloadModels({ models: [{ publicId: "m", backendId: "m" }], config, lmsProbe: { server: "Ollama" }, execFn: async () => ({ ok: false }) });
    assert.equal(u.ok, false);
    assert.equal(leaked, null, "redirect target must never be contacted");
  } finally {
    await redir.close();
    await other.close();
  }

  let sent = 0;
  const big = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const pump = () => { while (sent < 64 * 1024 * 1024) { sent += chunk.length; if (!res.write(chunk)) return res.once("drain", pump); } res.end(); };
    pump();
  });
  try {
    const before = process.memoryUsage().rss;
    const u = await VU.unloadModels({ models: [{ publicId: "m", backendId: "m" }], config: lmsConfig(big.url), lmsProbe: { server: "Ollama" } });
    assert.equal(u.ok, true);
    assert.ok(sent < 64 * 1024 * 1024, `body read was bounded (server sent ${sent} bytes)`);
    assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024);
  } finally {
    await big.close();
  }
});

test("gaming-state.json: owner-only mode, symlink refused, corrupt file does not break admission", () => {
  const { dir, env } = tmpHome();
  GM.writeGamingState(env, { enabled: true, state: "active", paused: false, parkedModels: [] });
  const f = path.join(dir, "gaming-state.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);

  // symlinked state file: not read, not written through
  const victim = path.join(dir, "victim.json");
  fs.writeFileSync(victim, JSON.stringify({ enabled: true, paused: true, pid: process.pid }));
  fs.unlinkSync(f);
  fs.symlinkSync(victim, f);
  assert.equal(GM.readGamingState(env), null);
  GM.writeGamingState(env, { enabled: true, paused: true });
  assert.equal(JSON.parse(fs.readFileSync(victim, "utf8")).paused, true);
  assert.ok(fs.lstatSync(f).isSymbolicLink());
  fs.unlinkSync(f);

  // planted temp-file symlink must not be followed either
  fs.writeFileSync(f + ".tmp", "x");
  GM.writeGamingState(env, { enabled: true, paused: false });
  assert.equal(fs.readFileSync(f + ".tmp", "utf8"), "x");

  fs.writeFileSync(f, "{not json");
  assert.equal(GM.readGamingState(env), null);
  approveOwner(env);
  const gate = new AdmissionGate({ env });
  assert.equal(gate.check("llm_chat"), null, "corrupt gaming-state.json must not refuse every job");
});

test("stale gaming pause from a crashed provider does not pause admission forever; live pause hides process names", async () => {
  const { dir, env } = tmpHome();
  approveOwner(env);
  const gate = new AdmissionGate({ env });
  const f = path.join(dir, "gaming-state.json");
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => dead.on("exit", r));

  fs.writeFileSync(f, JSON.stringify({ enabled: true, state: "gaming_paused", paused: true, reason: "GPU graphics app cs2.exe (2048 MB VRAM)", pid: dead.pid, updatedAt: new Date().toISOString() }));
  assert.equal(GM.gamingPauseActive(env), false);
  assert.equal(gate.check("llm_chat"), null, "dead writer: stale pause ignored");

  fs.writeFileSync(f, JSON.stringify({ enabled: true, paused: true, pid: process.pid, updatedAt: new Date(Date.now() - 3600e3).toISOString() }));
  assert.equal(gate.check("llm_chat"), null, "old heartbeat: stale pause ignored");

  fs.writeFileSync(f, JSON.stringify({ enabled: true, paused: true, reason: "fullscreen app cs2.exe", updatedAt: new Date().toISOString() }));
  assert.equal(gate.check("llm_chat"), null, "no writer pid: not trusted");

  GM.writeGamingState(env, { enabled: true, state: "gaming_paused", paused: true, reason: "GPU graphics app cs2.exe (2048 MB VRAM)" });
  const why = gate.check("llm_chat");
  assert.equal(why, "paused (gaming mode)");
  assert.ok(!/cs2/.test(why), "local process names are not exposed in refusal reasons");
});

test("restart after a crash while idle-unloaded keeps the parked models (advertised and reloadable)", () => {
  const { env } = tmpHome();
  const cfg = { ...C.defaultConfig(), gaming: { ...C.defaultConfig().gaming, enabled: true } };
  GM.writeGamingState(env, { enabled: true, state: "idle_unloaded", paused: false, parkedModels: [{ publicId: "qwen3-4b", backendId: "qwen3-4b", details: null }], parkedAt: Date.now() });
  const m = new GM.GamingMonitor({ env, configFn: () => cfg, detectFn: async () => ({ active: false, reasons: [] }) });
  m.start();
  try {
    assert.equal(m.isParked("qwen3-4b"), true);
    assert.equal(GM.readGamingState(env).paused, false);
  } finally {
    m.stop();
  }
});

test("concurrent reloads of two different parked models both reload their own model", async () => {
  const { env } = tmpHome();
  const cfg = { ...C.defaultConfig(), gaming: { ...C.defaultConfig().gaming, enabled: true } };
  const reloaded = [];
  const m = new GM.GamingMonitor({
    env,
    configFn: () => cfg,
    reloadFn: async ({ models }) => {
      await new Promise((r) => setTimeout(r, 30));
      reloaded.push(...models.map((x) => x.publicId));
      return { ok: true, reloaded: models, failed: [] };
    },
  });
  m.state.parkedModels = [{ publicId: "a", backendId: "a" }, { publicId: "b", backendId: "b" }];
  await Promise.all([m.ensureModelLoaded("a"), m.ensureModelLoaded("b")]);
  assert.deepEqual(reloaded.sort(), ["a", "b"]);
  assert.equal(m.getParkedModels().length, 0);
});

test("reload failure reported to the buyer does not include local command / backend details", async () => {
  const { env } = tmpHome();
  const cfg = { ...C.defaultConfig(), gaming: { ...C.defaultConfig().gaming, enabled: true } };
  const m = new GM.GamingMonitor({ env, configFn: () => cfg, reloadFn: async ({ models }) => ({ ok: false, reloaded: [], failed: models.map((x) => ({ ...x, error: "spawn /home/owner/secret/reload.sh ENOENT" })) }) });
  m.state.parkedModels = [{ publicId: "a", backendId: "a" }];
  await assert.rejects(m.ensureModelLoaded("a"), (e) => e.code === "reload_failed" && !/secret|reload\.sh/.test(e.message));
});

test("parked-model preflight (estimate only) still refuses an oversized prompt and never contacts the backend", async () => {
  let hits = 0;
  const s = await listen((req, res) => { hits++; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ tokens: [] })); });
  try {
    const config = lmsConfig(s.url);
    const caps = { backends: { lmstudio: { ok: true, server: "llama.cpp", models: ["qwen3-4b"], details: { "qwen3-4b": { loadedContext: 4096 } } } } };
    const big = { model: "qwen3-4b", messages: [{ role: "user", content: "word ".repeat(20000) }] };
    const small = { model: "qwen3-4b", messages: [{ role: "user", content: "hello" }] };
    const pf = await JOBS.preflightLlm(big, { config, caps, localOnly: true });
    assert.equal(pf.ok, false);
    assert.equal((await JOBS.preflightLlm(small, { config, caps, localOnly: true })).ok, true);
    assert.equal(hits, 0, "no backend request while parked");
  } finally {
    await s.close();
  }
  const src = fs.readFileSync(path.join(__dirname, "../node/src/provider.js"), "utf8");
  assert.match(src, /localOnly: parked/);
  assert.doesNotMatch(src, /typeof pfArgs === "object" && !\(this\.gaming && this\.gaming\.isParked/);
});
