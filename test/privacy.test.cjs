"use strict";
// Provider-side privacy helpers: minimal environment for launched processes, hardened llama-server flags, backend warnings.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawnSync, spawn } = require("node:child_process");
const PRIV = require("../worker/lib/privacy.cjs");

const SECRET_ENV = {
  COD_WALLET_PASSPHRASE: "CANARY-wallet-pass",
  COD_OWNER_PASSPHRASE: "CANARY-owner-pass",
  COD_LMSTUDIO_API_KEY: "CANARY-lms-key",
  COD_API_KEY: "cod_ak_CANARY",
  LLAMA_API_KEY: "CANARY-llama",
  PRIVATE_KEY: "0xCANARYprivate",
  MNEMONIC: "canary canary canary",
  ETH_RPC_URL: "https://user:CANARY-rpc@rpc.example",
  OPENAI_API_KEY: "sk-CANARY",
  AWS_SECRET_ACCESS_KEY: "CANARY-aws",
  SSH_AUTH_SOCK: "/tmp/CANARY-agent.sock",
  GITHUB_TOKEN: "ghp_CANARY",
  HTTPS_PROXY: "http://user:CANARY-proxy@proxy:3128",
  LLAMA_ARG_LOG_FILE: "/tmp/CANARY.log",
  LLAMA_ARG_SLOT_SAVE_PATH: "/tmp/CANARY-slots",
};

test("minimalEnv: allowlist only; no secret from the worker's environment reaches a launched child", () => {
  const src = { ...process.env, ...SECRET_ENV };
  const env = PRIV.minimalEnv(src);
  for (const k of Object.keys(SECRET_ENV)) assert.equal(env[k], undefined, `${k} leaked into the job environment`);
  assert.ok(!JSON.stringify(env).includes("CANARY"));
  assert.equal(env.PATH, process.env.PATH, "PATH is kept so the child can start");
  assert.ok(Object.keys(env).length < 20, `too many variables passed: ${Object.keys(env).join(",")}`);
  // explicit extras are the caller's choice (e.g. the one API key a model server must have)
  assert.equal(PRIV.minimalEnv(src, { LLAMA_API_KEY: "x" }).LLAMA_API_KEY, "x");
  // docker flavour keeps docker's own (non-secret) selection variables
  const d = PRIV.minimalEnv({ ...src, DOCKER_HOST: "unix:///var/run/docker.sock" }, {}, { docker: true });
  assert.equal(d.DOCKER_HOST, "unix:///var/run/docker.sock");
  assert.equal(d.PRIVATE_KEY, undefined);
});

test("minimalEnv: a REAL child process started through spawnMinimal sees none of the parent's secrets", () => {
  Object.assign(process.env, SECRET_ENV);
  try {
    const r = spawnSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: PRIV.minimalEnv(process.env), encoding: "utf8" });
    assert.equal(r.status, 0);
    assert.ok(!r.stdout.includes("CANARY"), "EXPOSED: child environment contains a canary secret: " + r.stdout.slice(0, 300));
    const seen = Object.keys(JSON.parse(r.stdout));
    for (const k of Object.keys(SECRET_ENV)) assert.ok(!seen.includes(k), k);
    // and the helper itself
    return new Promise((resolve, reject) => {
      const c = PRIV.spawnMinimal(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { stdio: ["ignore", "pipe", "ignore"], env: { ONLY_THIS: "1" } });
      let out = "";
      c.stdout.on("data", (b) => (out += b));
      c.on("close", () => {
        try {
          const e = JSON.parse(out);
          assert.equal(e.ONLY_THIS, "1");
          assert.ok(!out.includes("CANARY"));
          resolve();
        } catch (x) {
          reject(x);
        }
      });
    });
  } finally {
    for (const k of Object.keys(SECRET_ENV)) delete process.env[k];
  }
});

test("hosting: the docker CLI is launched with a minimal environment (no secrets), via the shared run()", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "worker/lib/hosting.cjs"), "utf8");
  assert.match(src, /env: PRIV\.minimalEnv\(process\.env, \{\}, \{ docker: true \}\)/);
});

test("llama-server launch args: logging, prompt cache, slots monitor and web UI off; nothing that persists prompts; API key not in argv", () => {
  const a = PRIV.llamaServerArgs({ model: "/m/x.gguf", port: 8081, ctx: 8192, parallel: 2, gpuLayers: 99 });
  for (const f of ["--log-disable", "--no-slots", "--no-cache-prompt", "--no-webui"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--cache-ram") + 1], "0");
  assert.equal(a[a.indexOf("--host") + 1], "127.0.0.1", "loopback by default");
  for (const bad of ["--log-file", "--slot-save-path", "--verbose", "--verbose-prompt", "-v", "--slots", "--props", "--cache-prompt", "--api-key", "--webui"]) assert.ok(!a.includes(bad), bad);
  // callers cannot put them back through `extra`
  for (const bad of ["--log-file", "--slot-save-path=/tmp/s", "--verbose-prompt", "-v", "--slots", "--cache-prompt", "--api-key", "--cache-ram"]) assert.throws(() => PRIV.llamaServerArgs({ model: "m", port: 1, extra: [bad] }), /refused/, bad);
  assert.doesNotThrow(() => PRIV.llamaServerArgs({ model: "m", port: 1, extra: ["--flash-attn", "on"] }));
});

test("launchLlamaServer: stdio discarded, key only in the child's environment, child env is minimal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-ll-"));
  const fake = path.join(dir, "llama-server");
  fs.writeFileSync(fake, `#!/bin/sh\nenv > "${dir}/env.txt"\necho "$@" > "${dir}/argv.txt"\necho CANARY-stdout\n`, { mode: 0o755 });
  Object.assign(process.env, SECRET_ENV);
  try {
    const { child } = PRIV.launchLlamaServer({ bin: fake, model: "/m.gguf", port: 9, apiKey: "KEY-FOR-CHILD", cwd: dir });
    assert.equal(child.stdout, null, "stdout is not piped anywhere");
    await new Promise((r) => child.on("close", r));
    const envTxt = fs.readFileSync(path.join(dir, "env.txt"), "utf8");
    const argv = fs.readFileSync(path.join(dir, "argv.txt"), "utf8");
    assert.match(envTxt, /LLAMA_API_KEY=KEY-FOR-CHILD/);
    assert.ok(!argv.includes("KEY-FOR-CHILD"), "the API key must not be on the command line (ps shows it)");
    for (const k of Object.keys(SECRET_ENV).filter((k) => k !== "LLAMA_API_KEY")) assert.ok(!new RegExp("^" + k + "=", "m").test(envTxt), k);
    assert.ok(!envTxt.includes("CANARY"), "child env must not carry the worker's secrets");
  } finally {
    for (const k of Object.keys(SECRET_ENV)) delete process.env[k];
  }
});

test("backendWarnings: LM Studio and ComfyUI keep their own history; llama.cpp is told its flags", () => {
  const cfg = { backends: { lmstudio: { url: "http://127.0.0.1:1235" }, comfyui: { url: "http://127.0.0.1:8188" } } };
  const w = PRIV.backendWarnings(cfg, { lmstudio: { ok: true, server: "LM Studio" }, comfyui: { ok: true } });
  assert.equal(w.length, 2);
  assert.match(w[0], /LM Studio.*history.*logs/i);
  assert.match(w[0], /never changes LM Studio's settings/);
  assert.match(w[1], /ComfyUI.*history/i);
  assert.deepEqual(PRIV.backendWarnings(cfg, { lmstudio: { ok: false }, comfyui: { ok: false } }), [], "nothing probed, nothing to warn about");
  const ll = PRIV.backendWarnings({ backends: { lmstudio: { url: "http://127.0.0.1:8080" } } }, { lmstudio: { ok: true, server: "llama.cpp", slots: 1 } });
  assert.match(ll[0], /--log-disable --no-slots --no-cache-prompt/);
  assert.deepEqual(PRIV.backendWarnings({ backends: { lmstudio: { url: "http://127.0.0.1:8080", enabled: false } } }, { lmstudio: { ok: true, server: "LM Studio" } }), []);
});

// Optional live check with a real llama-server + a small GGUF: COD_TEST_LLAMA_BIN=/path/llama-server COD_TEST_GGUF=/path/model.gguf
const LIVE = process.env.COD_TEST_LLAMA_BIN && process.env.COD_TEST_GGUF && fs.existsSync(process.env.COD_TEST_LLAMA_BIN) && fs.existsSync(process.env.COD_TEST_GGUF);
test("live llama-server (hardened): serves a prompt, logs nothing, /slots is off, no prompt is written to disk", { skip: LIVE ? false : "set COD_TEST_LLAMA_BIN and COD_TEST_GGUF to run", timeout: 120000 }, async () => {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-live-"));
  const bin = process.env.COD_TEST_LLAMA_BIN;
  process.env.LD_LIBRARY_PATH = [path.dirname(bin), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const { child } = PRIV.launchLlamaServer({ bin, model: process.env.COD_TEST_GGUF, port, ctx: 512, cwd: dir, env: process.env });
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
      if (!up) await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(up, "llama-server did not start");
    const CAN = "CANARY-live-" + Date.now();
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "Say ok. " + CAN }], max_tokens: 4 }) });
    assert.equal(r.status, 200);
    assert.notEqual((await fetch(`http://127.0.0.1:${port}/slots`)).status, 200, "the slots monitor must be off");
    const hits = [];
    const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); fs.statSync(f).isDirectory() ? walk(f) : fs.readFileSync(f).includes(CAN) && hits.push(f); } };
    walk(dir);
    assert.deepEqual(hits, [], "prompt found on disk");
  } finally {
    child.kill("SIGKILL");
  }
});
