"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const C = require("../worker/lib/config.cjs");
const OPS = require("../worker/lib/ops.cjs");
const ACT = require("../worker/lib/gpu-activity.cjs");
const VU = require("../worker/lib/vram-unload.cjs");
const GM = require("../worker/lib/gaming-mode.cjs");
const { AdmissionGate } = require("../worker/lib/admission.cjs");

function tmpHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-gaming-"));
  return { dir, env: { ...process.env, COD_WORKER_HOME: dir } };
}

function approveOwner(env) {
  OPS.propose(env, { limits: { ...C.defaultLimits(), idleOnly: false, maxConcurrentJobs: 2 }, proposedBy: "test" });
  OPS.approve(env, { ownerName: "tester", passphrase: "test-passphrase-123", limits: { ...C.defaultLimits(), idleOnly: false, maxConcurrentJobs: 2 } });
}

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      const out = await handler({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(out.status || 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body ?? { ok: true }));
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => srv.close(r)) });
    });
  });
}

test("gpu-activity: detects graphics app, watchlist, fullscreen, and non-COD util; ignores COD/backend procs", async () => {
  const mockSmi = path.resolve(__dirname, "..", "mock", "nvidia-smi");
  const baseCfg = C.defaultConfig();

  // 1. Clean idle system -> not active
  const idle = await ACT.detectActivity({
    config: baseCfg,
    env: { ...process.env, COD_NVIDIA_SMI_BIN: mockSmi, MOCK_GPU_UTIL: "5", COD_FAKE_PROCESSES: "node,llama-server,dwm.exe", COD_FAKE_FOREGROUND: JSON.stringify({ processName: "explorer.exe", fullscreen: true }) },
    runningCodJobs: 0,
  });
  assert.equal(idle.active, false);

  // 2. Heavy graphics process via mocked nvidia-smi pmon -> active
  const pmonGame = "# gpu pid type fb ccpm command\n0 4242 G 4096 0 Cyberpunk2077.exe\n0 9999 C 6000 0 llama-server\n";
  const gameDet = await ACT.detectActivity({
    config: baseCfg,
    env: { ...process.env, COD_NVIDIA_SMI_BIN: mockSmi, MOCK_GPU_UTIL: "10", MOCK_GPU_PMON: pmonGame, COD_FAKE_PROCESSES: "" },
    runningCodJobs: 0,
  });
  assert.equal(gameDet.active, true);
  assert.ok(gameDet.reasons.some((r) => /cyberpunk2077/i.test(r)));

  // 3. Only llama-server on GPU -> ignored (not a game)
  const onlyBackend = await ACT.detectActivity({
    config: baseCfg,
    env: { ...process.env, COD_NVIDIA_SMI_BIN: mockSmi, MOCK_GPU_UTIL: "80", MOCK_GPU_PMON: "# gpu pid type fb ccpm command\n0 9999 C 6000 0 llama-server\n", COD_FAKE_PROCESSES: "" },
    runningCodJobs: 1, // COD job is running so high util is expected
  });
  assert.equal(onlyBackend.active, false);

  // 4. High GPU util when runningCodJobs === 0 -> active
  const highUtil = await ACT.detectActivity({
    config: baseCfg,
    env: { ...process.env, COD_NVIDIA_SMI_BIN: mockSmi, MOCK_GPU_UTIL: "72", COD_FAKE_PROCESSES: "" },
    runningCodJobs: 0,
  });
  assert.equal(highUtil.active, true);
  assert.ok(highUtil.reasons.some((r) => /GPU busy/i.test(r)));

  // 5. Windows fullscreen non-system foreground app -> active
  const fsApp = await ACT.detectActivity({
    config: baseCfg,
    env: { ...process.env, COD_NVIDIA_SMI_BIN: mockSmi, MOCK_GPU_UTIL: "5", COD_FAKE_PROCESSES: "", COD_FAKE_FOREGROUND: JSON.stringify({ processName: "MyGame.exe", fullscreen: true }) },
    runningCodJobs: 0,
  });
  assert.equal(fsApp.active, true);
  assert.ok(fsApp.reasons.some((r) => /fullscreen app mygame.exe/i.test(r)));
});

test("vram-unload: Ollama unloads and reloads ONLY offered models", async () => {
  const seen = [];
  const srv = await startJsonServer(({ method, url, body }) => {
    seen.push({ method, url, body });
    return { status: 200, body: { done: true } };
  });
  try {
    const config = { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url: srv.url, kind: "ollama" } } };
    const u = await VU.unloadModels({
      models: [{ publicId: "qwen3:4b", backendId: "qwen3:4b" }],
      config,
      lmsProbe: { server: "Ollama" },
    });
    assert.equal(u.ok, true);
    assert.equal(u.unloaded.length, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/api/generate");
    assert.deepEqual(seen[0].body, { model: "qwen3:4b", prompt: "", keep_alive: 0 });

    const r = await VU.reloadModels({
      models: [{ publicId: "qwen3:4b", backendId: "qwen3:4b" }],
      config,
      lmsProbe: { server: "Ollama" },
    });
    assert.equal(r.ok, true);
    assert.equal(seen.length, 2);
    assert.equal(seen[1].body.keep_alive, "5m");
  } finally {
    await srv.close();
  }
});

test("vram-unload: LM Studio REST, CLI per-model fallback (never --all), and custom command fallback", async () => {
  const seen = [];
  const srv = await startJsonServer(({ url, body }) => {
    seen.push({ url, body });
    if (url === "/api/v1/models/unload" || url === "/api/v1/models/load") return { status: 200, body: { ok: true } };
    return { status: 404, body: { error: "not found" } };
  });
  try {
    const config = { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url: srv.url, kind: "lmstudio" } } };
    const u = await VU.unloadModels({ models: [{ publicId: "m-offered", backendId: "m-offered" }], config, lmsProbe: { server: "LM Studio" } });
    assert.equal(u.ok, true);
    assert.equal(seen[0].url, "/api/v1/models/unload");
    assert.equal(seen[0].body.model, "m-offered");
  } finally {
    await srv.close();
  }

  // Fallback to lms CLI when REST returns 404: must pass specific model ID, never --all
  const srv404 = await startJsonServer(() => ({ status: 404, body: {} }));
  try {
    const config = { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url: srv404.url, kind: "lmstudio" } } };
    const cliCalls = [];
    const u = await VU.unloadModels({
      models: [{ publicId: "m-offered", backendId: "m-offered" }],
      config,
      lmsProbe: { server: "LM Studio" },
      execFn: async (cmd, args) => { cliCalls.push({ cmd, args }); return { ok: true, code: 0, stdout: "", stderr: "" }; },
    });
    assert.equal(u.ok, true);
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0].args, ["unload", "m-offered"]);
    assert.ok(!cliCalls[0].args.includes("--all"));

    // Custom unloadCommand fallback when both REST and lms CLI fail
    const customCalls = [];
    const u2 = await VU.unloadModels({
      models: [{ publicId: "m-offered", backendId: "m-offered" }],
      config: { ...config, gaming: { ...config.gaming, unloadCommand: "/bin/my-unload --fast" } },
      lmsProbe: { server: "LM Studio" },
      execFn: async (cmd, args, opts) => {
        if (cmd === "lms") return { ok: false, code: 127, error: "not found" };
        customCalls.push({ cmd, args, modelEnv: opts.env.COD_MODEL_ID });
        return { ok: true, code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(u2.ok, true);
    assert.equal(customCalls.length, 1);
    assert.equal(customCalls[0].cmd, "/bin/my-unload");
    assert.deepEqual(customCalls[0].args, ["--fast"]);
    assert.equal(customCalls[0].modelEnv, "m-offered");
  } finally {
    await srv404.close();
  }
});

test("vram-unload: managed llama-server opt-in only + optional ComfyUI /free", async () => {
  let comfyCalls = 0;
  const comfySrv = await startJsonServer(({ url, body }) => {
    if (url === "/free" && body.unload_models) comfyCalls++;
    return { status: 200, body: {} };
  });
  try {
    const baseCfg = C.defaultConfig();
    const config = {
      ...baseCfg,
      backends: {
        ...baseCfg.backends,
        lmstudio: { enabled: true, url: "http://127.0.0.1:1234", kind: "llama-server" },
        comfyui: { ...baseCfg.backends.comfyui, enabled: true, url: comfySrv.url },
      },
      gaming: { ...baseCfg.gaming, managedLlamaServer: false, unloadComfyUi: true },
    };

    // Unmanaged llama-server is NOT killed; ComfyUI still freed
    let stopped = 0, started = 0;
    const handle = { stop: async () => { stopped++; }, start: async () => { started++; } };
    const r1 = await VU.unloadModels({ models: [{ publicId: "q.gguf", backendId: "q.gguf" }], config, lmsProbe: { server: "llama.cpp" }, managedServer: handle });
    assert.equal(stopped, 0);
    assert.equal(r1.failed.length, 1);
    assert.equal(r1.comfyFreed, true);
    assert.equal(comfyCalls, 1);

    // Managed llama-server stops & starts cleanly
    const mCfg = { ...config, gaming: { ...config.gaming, managedLlamaServer: true } };
    const r2 = await VU.unloadModels({ models: [{ publicId: "q.gguf", backendId: "q.gguf" }], config: mCfg, lmsProbe: { server: "llama.cpp" }, managedServer: handle });
    assert.equal(r2.ok, true);
    assert.equal(stopped, 1);
    const r3 = await VU.reloadModels({ models: [{ publicId: "q.gguf", backendId: "q.gguf" }], config: mCfg, lmsProbe: { server: "llama.cpp" }, managedServer: handle });
    assert.equal(r3.ok, true);
    assert.equal(started, 1);
  } finally {
    await comfySrv.close();
  }
});

test("GamingMonitor: hysteresis, cooldown, in-flight job deferral, idle unload, and manual pause isolation", async () => {
  const { env } = tmpHome();
  approveOwner(env);
  const base = C.defaultConfig();
  C.write("config.json", {
    ...base,
    gaming: { ...base.gaming, enabled: true, unloadAfterIdleMin: 5, pauseWhileGaming: true, detectHits: 2, resumeCooldownSec: 60 },
  }, env);

  let clock = 1_000_000;
  let running = 1; // 1 in-flight job
  let held = 0;
  let gameActive = true;
  const unloadedLog = [];
  const reloadedLog = [];
  const offered = [{ publicId: "offered-4b", backendId: "offered-4b" }];

  const mon = new GM.GamingMonitor({
    env,
    now: () => clock,
    getRunningCount: () => running,
    getHeldCount: () => held,
    getOfferedModels: () => offered.filter((m) => !mon.isParked(m.publicId)),
    detectFn: async () => (gameActive ? { active: true, reasons: ["GPU graphics app cs2.exe (2048 MB VRAM)"] } : { active: false, reasons: [] }),
    unloadFn: async ({ models }) => { unloadedLog.push(models.map((m) => m.publicId)); return { ok: true, unloaded: models, failed: [] }; },
    reloadFn: async ({ models }) => { reloadedLog.push(models.map((m) => m.publicId)); return { ok: true, reloaded: models, failed: [] }; },
  });

  const gate = new AdmissionGate({ env });
  mon.state.lastJobAt = clock;

  // Tick 1: single spike -> hysteresis holds, NOT paused yet
  await mon.tick();
  assert.equal(mon.state.paused, false);
  assert.equal(gate.check("llm_chat"), null);

  // Tick 2: 2nd consecutive hit -> paused immediately, but in-flight job is running so NO unload yet
  await mon.tick();
  assert.equal(mon.state.paused, true);
  assert.equal(mon.state.state, "gaming_paused");
  assert.match(gate.check("llm_chat") || "", /gaming mode/i);
  assert.equal(unloadedLog.length, 0);

  // In-flight job finishes -> next tick unloads ONLY the offered model
  running = 0;
  await mon.tick();
  assert.deepEqual(unloadedLog, [["offered-4b"]]);
  assert.equal(mon.isParked("offered-4b"), true);

  // Game closes -> enters cooldown, stays paused
  gameActive = false;
  await mon.tick();
  assert.equal(mon.state.state, "cooldown");
  assert.equal(mon.state.paused, true);
  assert.match(gate.check("llm_chat") || "", /gaming mode/i);

  // Owner ALSO manually pauses during cooldown -> auto-resume must NOT clear owner pause
  OPS.setPaused(env, true, "owner manual pause");

  // Advance past cooldown -> gaming monitor reloads parked model and clears gaming pause,
  // while owner manual pause in control.json stays intact!
  clock += 61_000;
  await mon.tick();
  assert.equal(mon.state.paused, false);
  assert.equal(mon.state.state, "active");
  assert.deepEqual(reloadedLog, [["offered-4b"]]);
  assert.equal(mon.isParked("offered-4b"), false);
  assert.equal(gate.check("llm_chat"), "paused by the owner");

  // Clear owner manual pause -> gate is open again
  OPS.setPaused(env, false);
  assert.equal(gate.check("llm_chat"), null);

  // Idle timer with a held slot -> must NOT unload
  held = 1;
  clock += 6 * 60_000;
  await mon.tick();
  assert.equal(mon.state.state, "active");
  assert.equal(unloadedLog.length, 1);

  // Hold released -> idle unload triggers cleanly
  held = 0;
  await mon.tick();
  assert.equal(mon.state.state, "idle_unloaded");
  assert.equal(mon.state.paused, false);
  assert.equal(mon.isParked("offered-4b"), true);
  assert.equal(unloadedLog.length, 2);

  // ensureModelLoaded reloads on demand before next job
  const rr = await mon.ensureModelLoaded("offered-4b");
  assert.equal(rr.reloaded, true);
  assert.equal(mon.isParked("offered-4b"), false);
  assert.equal(mon.state.state, "active");
});
