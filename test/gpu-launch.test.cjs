"use strict";
// GPU tests (Z640 GTX 1070 run, docs/gpu-provider.md): launcher lifetime, GPU detection / CUDA-fallback honesty.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ROOT = path.join(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function fakeServer(dir) {
  // stands in for llama-server: records its pid and its argv/env, then idles (like a loaded model server)
  const f = path.join(dir, "fake-llama-server");
  fs.writeFileSync(f, `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(path.join(dir, "pid"))}, String(process.pid));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  return f;
}
async function waitPid(dir) { for (let i = 0; i < 100; i++) { try { return Number(fs.readFileSync(path.join(dir, "pid"), "utf8")); } catch {} await sleep(50); } throw Error("fake server never started"); }

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  test(`GPU-1: ${sig} to cod-worker launch-llama also stops the model server (no orphan holding VRAM)`, { skip: process.platform === "win32" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-gpu1-"));
    const bin = fakeServer(dir);
    const cli = spawn(process.execPath, [path.join(ROOT, "worker/cli.cjs"), "launch-llama", "--model", "/x/m.gguf", "--port", "18999", "--bin", bin], { stdio: "ignore", env: { ...process.env, COD_WORKER_HOME: dir } });
    const pid = await waitPid(dir);
    assert.ok(alive(pid));
    const exited = new Promise((r) => cli.on("exit", r));
    cli.kill(sig);
    await exited;
    for (let i = 0; i < 60 && alive(pid); i++) await sleep(50);
    const still = alive(pid);
    if (still) process.kill(pid, "SIGKILL");
    assert.equal(still, false, "llama-server outlived its launcher");
  });
}

test("GPU-1: bindChildLifetime kills the child when the parent exits normally", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-gpu1b-"));
  const bin = fakeServer(dir);
  const code = `const P=require(${JSON.stringify(path.join(ROOT, "worker/lib/privacy.cjs"))});const c=require("child_process").spawn(${JSON.stringify(bin)},[],{stdio:"ignore"});P.bindChildLifetime(c);setTimeout(()=>process.exit(0),700);`;
  const p = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  const pid = await waitPid(dir);
  await new Promise((r) => p.on("exit", r));
  for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
  const still = alive(pid);
  if (still) process.kill(pid, "SIGKILL");
  assert.equal(still, false);
});
