// scripts/cluster/supervisor.mjs: config guards, waits for workers, restarts a dead or hung front.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { buildArgs, supervise } from "../../scripts/cluster/supervisor.mjs";

const base = { llamaServer: "x", model: "m.gguf", rpc: ["192.168.1.5:50052"], tensorSplit: { rpc: [1], gpus: [4, 4] } };

test("buildArgs: RPC devices come first in the tensor split, front stays on loopback", () => {
  const a = buildArgs(base);
  assert.equal(a[a.indexOf("-ts") + 1], "1,4,4");
  assert.equal(a[a.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(a[a.indexOf("--rpc") + 1], "192.168.1.5:50052");
  assert.ok(a.includes("-fit"));
});
test("buildArgs is quiet by default: privacy llamaServerArgs flags, RPC split kept, API key never in argv", () => {
  const a = buildArgs({ ...base, alias: "m", apiKey: "SECRET-KEY-123", extraArgs: ["--flash-attn", "on"] });
  for (const f of ["--log-disable", "--no-slots", "--no-cache-prompt", "--no-webui"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--cache-ram") + 1], "0");
  assert.equal(a[a.indexOf("--rpc") + 1], "192.168.1.5:50052");
  assert.equal(a[a.indexOf("-ts") + 1], "1,4,4");
  assert.equal(a[a.indexOf("--alias") + 1], "m");
  assert.equal(a[a.indexOf("-fit") + 1], "off");
  assert.equal(a[a.indexOf("-ngl") + 1], "99");
  assert.ok(a.includes("--flash-attn"));
  assert.ok(!a.join(" ").includes("SECRET-KEY-123") && !a.includes("--api-key"));
  for (const bad of ["--log-file", "--slot-save-path", "--verbose-prompt", "--slots", "--cache-prompt", "--api-key"]) assert.throws(() => buildArgs({ ...base, extraArgs: [bad, "x"] }), /refused/, bad);
  const loud = buildArgs({ ...base, quiet: false });
  assert.ok(!loud.includes("--log-disable") && loud.includes("--rpc"));
});
test("buildArgs refuses unsafe configs", () => {
  for (const bad of [{ host: "0.0.0.0" }, { port: 1235 }, { port: 8787 }, { rpc: ["8.8.8.8:50052"] }, { rpc: ["0.0.0.0:50052"] }, { rpc: [] }, { rpc: ["nohostport"] }, { tensorSplit: { rpc: [0], gpus: [0] } }, { tensorSplit: { rpc: [1, 1], gpus: [1] } }]) {
    assert.throws(() => buildArgs({ ...base, ...bad }), /cluster config/, JSON.stringify(bad));
  }
});

// A fake rpc-server: answers the protocol hello (mode "ok"), or accepts TCP and never answers (mode "frozen")
function fakeRpc(mode, port) {
  const conns = new Set();
  const srv = net.createServer((sock) => {
    conns.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => conns.delete(sock));
    if (mode === "frozen") return;
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 33 && buf[0] === 14) {
        const rsp = Buffer.alloc(8 + 28);
        rsp.writeBigUInt64LE(28n, 0);
        rsp[8] = 11;
        sock.write(rsp);
      }
    });
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r({ close: () => { for (const c of conns) c.destroy(); srv.close(); } })));
}
const until = async (f, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

test("rpc hello probe: answers, frozen (accepts TCP, silent), refused", async () => {
  const CL = (await import("node:module")).createRequire(import.meta.url)("../../worker/lib/cluster.cjs");
  const p1 = 41000 + Math.floor(Math.random() * 3000);
  const ok = await fakeRpc("ok", p1);
  const fr = await fakeRpc("frozen", p1 + 1);
  try {
    const a = await CL.rpcHello(`127.0.0.1:${p1}`, 1000);
    assert.equal(a.ok, true);
    assert.equal(a.version, "11.0.0");
    const t0 = Date.now();
    const b = await CL.rpcHello(`127.0.0.1:${p1 + 1}`, 700);
    assert.equal(b.ok, false);
    assert.match(b.reason, /no hello answer/);
    assert.ok(Date.now() - t0 < 2000);
    const c = await CL.rpcHello(`127.0.0.1:${p1 + 2}`, 700);
    assert.equal(c.ok, false);
    assert.match(c.reason, /connect failed/);
    const all = await CL.probeWorkers([`127.0.0.1:${p1}`, `127.0.0.1:${p1 + 1}`], 700);
    assert.equal(all.ok, false);
    assert.equal(all.down.length, 1);
  } finally { ok.close(); fr.close(); CL.closeProbes(); }
});

test("rpc hello probe against the REAL llama.cpp rpc-server (COD_RPC_SERVER_BIN=<dir with ggml-rpc-server>), incl. SIGSTOP", { skip: !process.env.COD_RPC_SERVER_BIN || process.platform === "win32" }, async () => {
  const { spawn } = await import("node:child_process");
  const CL = (await import("node:module")).createRequire(import.meta.url)("../../worker/lib/cluster.cjs");
  const port = 47000 + Math.floor(Math.random() * 2000);
  const dir = process.env.COD_RPC_SERVER_BIN;
  const p = spawn(path.join(dir, "ggml-rpc-server"), ["-H", "127.0.0.1", "-p", String(port), "-t", "1"], { env: { ...process.env, LD_LIBRARY_PATH: dir }, stdio: "ignore" });
  try {
    assert.ok(await until(() => { try { return net.connect(port, "127.0.0.1").on("error", () => {}).destroy() && false; } catch { return false; } }, 300) || true);
    let r;
    for (let i = 0; i < 30; i++) { r = await CL.rpcHello(`127.0.0.1:${port}`, 1000); if (r.ok) break; await new Promise((x) => setTimeout(x, 200)); }
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.version, /^11\./);
    process.kill(p.pid, "SIGSTOP");
    const frozen = await CL.rpcHello(`127.0.0.1:${port}`, 800);
    assert.equal(frozen.ok, false, "a frozen real rpc-server must fail the hello");
    process.kill(p.pid, "SIGCONT");
    let back;
    for (let i = 0; i < 20; i++) { back = await CL.rpcHello(`127.0.0.1:${port}`, 1000); if (back.ok) break; await new Promise((x) => setTimeout(x, 300)); }
    assert.equal(back.ok, true, "answers again after SIGCONT");
    assert.doesNotThrow(() => process.kill(p.pid, 0), "the worker must survive a probe that timed out while it was frozen (an abandoned hello makes llama.cpp die with SIGPIPE)");
  } finally { try { process.kill(p.pid, "SIGCONT"); } catch {} p.kill("SIGKILL"); CL.closeProbes(); }
});

function mkFake(dir, hangFile, noloadFile) {
  // fake llama-server: /health ok unless "hang" exists; if "noload" exists it never listens and prints nothing (a load stuck on a frozen worker)
  const fake = path.join(dir, "fake-llama.mjs");
  fs.writeFileSync(fake, `import http from "node:http"; import fs from "node:fs"; const a=process.argv; const port=Number(a[a.indexOf("--port")+1]);
if (fs.existsSync(${JSON.stringify(noloadFile)})) { setInterval(()=>{},1000); } else {
console.log("loading model...");
http.createServer((q,r)=>{ if(fs.existsSync(${JSON.stringify(hangFile)})) return; r.end("{}"); }).listen(port,"127.0.0.1"); }`);
  const sh = path.join(dir, "fake-llama.sh");
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${process.execPath} ${fake} "$@"\n`, { mode: 0o755 });
  return sh;
}

test("supervise: frozen worker blocks the start (hello), starts once it answers, restarts a hung front", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sup-"));
  const hang = path.join(dir, "hang"), noload = path.join(dir, "noload");
  const sh = mkFake(dir, hang, noload);
  const wport = 40000 + Math.floor(Math.random() * 10000), fport = 30000 + Math.floor(Math.random() * 5000);
  const cfg = { llamaServer: sh, model: "m", host: "127.0.0.1", port: fport, rpc: [`127.0.0.1:${wport}`], tensorSplit: { rpc: [1], gpus: [1] }, statusFile: path.join(dir, "st.json"), logFile: path.join(dir, "front.log"), quiet: false, healthEveryMs: 200, healthFailures: 2, startTimeoutSec: 20, helloTimeoutMs: 400 };
  const logs = [];
  const p = supervise(cfg, (l) => logs.push(l));
  const st = () => { try { return JSON.parse(fs.readFileSync(cfg.statusFile, "utf8")); } catch { return {}; } };
  const frozen = await fakeRpc("frozen", wport);
  assert.ok(await until(() => st().state === "waiting-for-workers" && /no rpc hello/.test(st().reason || ""), 6000), "waits with a hello reason: " + JSON.stringify(st()));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(st().state, "waiting-for-workers", "a frozen worker that accepts TCP must NOT let the front start");
  frozen.close();
  const worker = await fakeRpc("ok", wport);
  assert.ok(await until(() => st().state === "ready", 20000), "ready once the worker answers: " + logs.join(" | "));
  assert.match(fs.readFileSync(cfg.logFile, "utf8"), /loading model/, "front output is logged");
  const pid1 = st().pid;
  fs.writeFileSync(hang, "1");
  assert.ok(await until(() => st().restarts >= 1, 15000), "hung front detected");
  fs.unlinkSync(hang);
  assert.ok(await until(() => st().state === "ready" && st().pid !== pid1, 30000), "front restarted and ready again");
  process.emit("SIGTERM");
  await p;
  assert.equal(st().state, "stopped");
  worker.close();
  assert.throws(() => process.kill(st().pid, 0));
});

test("supervise: load-progress watchdog kills a front stuck in load (no output) and starts over", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sup-"));
  const hang = path.join(dir, "hang"), noload = path.join(dir, "noload");
  const sh = mkFake(dir, hang, noload);
  fs.writeFileSync(noload, "1");
  const wport = 40000 + Math.floor(Math.random() * 10000), fport = 30000 + Math.floor(Math.random() * 5000);
  const worker = await fakeRpc("ok", wport);
  const cfg = { llamaServer: sh, model: "m", host: "127.0.0.1", port: fport, rpc: [`127.0.0.1:${wport}`], tensorSplit: { rpc: [1], gpus: [1] }, statusFile: path.join(dir, "st.json"), healthEveryMs: 200, startTimeoutSec: 60, loadStallSec: 2, helloTimeoutMs: 400, quiet: false };
  const logs = [];
  const p = supervise(cfg, (l) => logs.push(l));
  const st = () => { try { return JSON.parse(fs.readFileSync(cfg.statusFile, "utf8")); } catch { return {}; } };
  assert.ok(await until(() => st().restarts >= 1 && /load stalled/.test(st().reason || ""), 12000), "stuck load detected: " + logs.join(" | "));
  fs.unlinkSync(noload); // the worker is back: the next start loads fine
  assert.ok(await until(() => st().state === "ready", 25000), "ready after the restart: " + logs.join(" | "));
  process.emit("SIGTERM");
  await p;
  worker.close();
});

test("supervise (quiet default): front env has the API key but none of the supervisor's secrets, and no front log is written", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sup-"));
  const dump = path.join(dir, "env.json");
  const fake = path.join(dir, "fake.mjs");
  fs.writeFileSync(fake, `import http from "node:http"; import fs from "node:fs"; const a=process.argv; const port=Number(a[a.indexOf("--port")+1]);
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify({ env: process.env, argv: a })); console.log("PROMPT-ish front output");
http.createServer((q,r)=>r.end("{}")).listen(port,"127.0.0.1");`);
  const sh = path.join(dir, "fake.sh");
  fs.writeFileSync(sh, `#!/bin/sh\nexec ${process.execPath} ${fake} "$@"\n`, { mode: 0o755 });
  process.env.COD_TEST_WALLET_PRIVATE_KEY = "0xdeadbeefdeadbeefdeadbeef";
  const wport = 40000 + Math.floor(Math.random() * 10000), fport = 30000 + Math.floor(Math.random() * 5000);
  const worker = await fakeRpc("ok", wport);
  const cfg = { llamaServer: sh, model: "m", host: "127.0.0.1", port: fport, apiKey: "front-key-xyz", rpc: [`127.0.0.1:${wport}`], tensorSplit: { rpc: [1], gpus: [1] }, statusFile: path.join(dir, "st.json"), logFile: path.join(dir, "front.log"), healthEveryMs: 200, startTimeoutSec: 20, helloTimeoutMs: 400 };
  const p = supervise(cfg, () => {});
  const st = () => { try { return JSON.parse(fs.readFileSync(cfg.statusFile, "utf8")); } catch { return {}; } };
  try {
    assert.ok(await until(() => st().state === "ready", 15000), "ready: " + JSON.stringify(st()));
    const d = JSON.parse(fs.readFileSync(dump, "utf8"));
    assert.equal(d.env.LLAMA_API_KEY, "front-key-xyz");
    assert.ok(!("COD_TEST_WALLET_PRIVATE_KEY" in d.env), "supervisor secrets are not inherited by the front");
    assert.ok(!d.argv.join(" ").includes("front-key-xyz"));
    assert.ok(d.argv.includes("--log-disable"));
    assert.ok(!fs.existsSync(cfg.logFile), "a quiet front writes no log file");
  } finally {
    delete process.env.COD_TEST_WALLET_PRIVATE_KEY;
    process.emit("SIGTERM");
    await p;
    worker.close();
  }
});

// ---------------------------------------------------------------- Tailscale CGNAT (100.64.0.0/10) + setup helper + wizard
import { spawnSync } from "node:child_process";
import { writeClusterSetup } from "../../scripts/cluster/setup-cluster.mjs";
import { layout, getClusterSetup, saveClusterSetup } from "../src/easy/setup.js";

test("worker IP validation: allows private LAN + Tailscale 100.64.0.0/10, rejects public IPs & hostnames", async () => {
  const CL = (await import("node:module")).createRequire(import.meta.url)("../../worker/lib/cluster.cjs");
  for (const ok of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.137.248", "100.64.0.1", "100.118.105.53", "100.127.255.254", "::1"]) {
    assert.equal(CL.isAllowedWorkerHost(ok), true, "should allow " + ok);
  }
  for (const bad of ["0.0.0.0", "::", "8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.0", "172.15.0.1", "172.32.0.1", "192.169.0.1", "192.168.1.999", "worker.example.com", "ark-workstation.tail635da0.ts.net", "localhost", ""]) {
    assert.equal(CL.isAllowedWorkerHost(bad), false, "should reject " + bad);
  }
  // buildArgs accepts Tailscale 100.64.0.0/10 and rejects 100.63 / 100.128 / hostnames
  const tsArgs = buildArgs({ ...base, rpc: ["100.118.105.53:50052"] });
  assert.equal(tsArgs[tsArgs.indexOf("--rpc") + 1], "100.118.105.53:50052");
  for (const bad of ["100.63.0.1:50052", "100.128.0.1:50052", "worker.example.com:50052", "ark-workstation.tail635da0.ts.net:50052", "localhost:50052"]) {
    assert.throws(() => buildArgs({ ...base, rpc: [bad] }), /cluster config/, bad);
  }
});

test("start-rpc-worker.sh validates LAN + Tailscale IPs and rejects public IPs / hostnames", { skip: process.platform === "win32" }, () => {
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../scripts/cluster/start-rpc-worker.sh");
  for (const bad of ["0.0.0.0", "8.8.8.8", "100.63.1.1", "100.128.1.1", "worker.example.com"]) {
    const r = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/true", RPC_HOST: bad }, encoding: "utf8" });
    assert.notEqual(r.status, 0, "should reject " + bad);
  }
  // Valid Tailscale IP passes validation and invokes RPC_BIN (/bin/true ignores args and exits 0)
  const ok = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/true", RPC_HOST: "100.118.105.53" }, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
});

test("setup-cluster helper & easy wizard Link another PC: writes cluster.json + worker config, suggests split, refuses bad IPs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-clsetup-"));
  const outPath = path.join(dir, "cluster.json");
  const cfgPath = path.join(dir, "config.json");
  const res = writeClusterSetup({
    outPath,
    configPath: cfgPath,
    workers: "192.168.137.248, 100.118.105.53:50053",
    llamaServer: "/opt/llama/llama-server",
    model: "/models/Qwen3-27B.gguf",
    localGpusGb: [12, 12],
    thinking: "off",
  });
  assert.deepEqual(res.workers, ["192.168.137.248:50052", "100.118.105.53:50053"]);
  assert.deepEqual(res.tensorSplit, { rpc: [1, 1], gpus: [12, 12] });
  const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(written.host, "127.0.0.1");
  assert.equal(written.quiet, true);
  assert.deepEqual(written.rpc, ["192.168.137.248:50052", "100.118.105.53:50053"]);
  const wcfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(wcfg.backends.lmstudio.cluster.enabled, true);
  assert.equal(wcfg.backends.lmstudio.cluster.thinking, "off");

  // Easy setup wizard helpers (getClusterSetup / saveClusterSetup)
  const L = layout({ COD_EASY_HOME: path.join(dir, "easy") });
  assert.equal(getClusterSetup(L).enabled, false);
  assert.throws(() => saveClusterSetup(L, { workers: "8.8.8.8:50052" }), /private LAN IP/);
  assert.throws(() => saveClusterSetup(L, { workers: "my-pc.local:50052" }), /private LAN IP/);
  const saved = saveClusterSetup(L, { workers: "100.118.105.53", localGpusGb: "12, 12", label: "My 2-PC split", model: "m.gguf", llamaServer: "llama-server" });
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.workers, ["100.118.105.53:50052"]);
  assert.match(saved.workerCommands.windows, /start-rpc-worker.ps1/);
  assert.match(saved.workerCommands.linux, /start-rpc-worker.sh/);
  assert.equal(getClusterSetup(L).enabled, true);
  saveClusterSetup(L, { enabled: false });
  assert.equal(getClusterSetup(L).enabled, false);
});

// ---------------------------------------------------------------- security audit regressions (cluster provider)
test("audit: supervisor front binds loopback only; rpc ports, whitespace and extraArgs overrides are refused", () => {
  for (const host of ["192.168.1.5", "10.0.0.2", "100.118.105.53", "evil.com", "0.0.0.0", "::", "127.0.0.999", "127.1"]) {
    assert.throws(() => buildArgs({ ...base, host }), /loopback|all interfaces/, "front host " + host);
  }
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) assert.doesNotThrow(() => buildArgs({ ...base, host }), "front host " + host);
  for (const rpc of [["192.168.1.5:0"], ["192.168.1.5:80"], ["192.168.1.5:1023"], ["192.168.1.5:65536"], ["192.168.1.5:99999999"], [" 192.168.1.5:50052"], ["192.168.1.5:50052 "], ["192.168.1.5:50052\n"], ["192.168.1.5:50052,8.8.8.8:50052"], ["192.168.1.5:50052 --rpc 8.8.8.8:1"], ["169.254.169.254:50052"], ["::ffff:192.168.1.5:50052"], ["0177.0.0.1:50052"]]) {
    assert.throws(() => buildArgs({ ...base, rpc }), /cluster config/, "rpc " + JSON.stringify(rpc));
  }
  for (const extraArgs of [["--host", "0.0.0.0"], ["--host=0.0.0.0"], ["--rpc", "8.8.8.8:50052"], ["--port", "80"], ["-m", "/other.gguf"], ["--model", "x"]]) {
    assert.throws(() => buildArgs({ ...base, extraArgs }), /extraArgs/, "extraArgs " + extraArgs.join(" "));
    assert.throws(() => buildArgs({ ...base, quiet: false, extraArgs }), /extraArgs/, "loud extraArgs " + extraArgs.join(" "));
  }
  assert.ok(buildArgs({ ...base, extraArgs: ["--flash-attn", "on"] }).includes("--flash-attn"));
});

test("audit: tricky worker address spellings are refused by isAllowedWorkerHost / parseWorkerAddress", async () => {
  const CL = (await import("node:module")).createRequire(import.meta.url)("../../worker/lib/cluster.cjs");
  for (const bad of ["0177.0.0.1", "2130706433", "0x7f.0.0.1", "::ffff:8.8.8.8", "::ffff:192.168.1.1", "192.168.001.1", "192.168.1.1.", "169.254.169.254", "127.1", "10.0.0.1%eth0", "fe80::1", "fd00::1"]) {
    assert.equal(CL.isAllowedWorkerHost(bad), false, "should reject " + bad);
  }
  for (const bad of ["192.168.1.1:0", "192.168.1.1:65536", "192.168.1.1:-1", "192.168.1.1:+50052", "192.168.1.1: 50052", "192.168.1.1:5e4", "192.168.1.1:50052,8.8.8.8:1"]) {
    assert.throws(() => CL.parseWorkerAddress(bad), /rpc worker/, "should reject " + bad);
  }
});

test("audit: start-rpc-worker.sh refuses bad ports and flag-looking port/thread values", { skip: process.platform === "win32" }, () => {
  const script = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../scripts/cluster/start-rpc-worker.sh");
  for (const p of ["0", "80", "1023", "65536", "-1", "50052 -H 0.0.0.0", "abc", "050052"]) {
    const r = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/echo", RPC_HOST: "192.168.1.5", RPC_PORT: p }, encoding: "utf8" });
    assert.equal(r.status, 2, "should reject port " + JSON.stringify(p));
    assert.ok(!/-H 0\.0\.0\.0/.test(r.stdout), "never runs rpc-server with an injected bind");
  }
  const t = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/echo", RPC_HOST: "192.168.1.5", THREADS: "4 -H 0.0.0.0" }, encoding: "utf8" });
  assert.equal(t.status, 2);
  for (const h of ["192.168.1.5\n", "192.168.1.5\n0.0.0.0", "192.168.1.5 "]) {
    const r = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/echo", RPC_HOST: h }, encoding: "utf8" });
    assert.notEqual(r.status, 0, "should reject host " + JSON.stringify(h));
  }
  const ok = spawnSync("bash", [script], { env: { ...process.env, RPC_BIN: "/bin/echo", RPC_HOST: "100.118.105.53", RPC_PORT: "50052" }, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /-H 100\.118\.105\.53 -p 50052/);
});

test("audit: start-rpc-worker.ps1 anchors the host regex so a trailing newline cannot slip through", () => {
  const ps = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../scripts/cluster/start-rpc-worker.ps1"), "utf8");
  assert.match(ps, /-cnotmatch '\\A\(0\|\[1-9\]\\d\{0,2\}\)/);
  assert.match(ps, /\$RpcPort -lt 1024 -or \$RpcPort -gt 65535/);
});

test("audit: wizard cluster API needs the token and same Origin; saved files are owner-only; tampered cluster.json cannot inject commands", async () => {
  const { createWizard } = await import("../src/easy/wizard.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-claudit-"));
  const L = layout({ COD_EASY_HOME: dir });
  const w = createWizard({ deps: { layout: L } });
  await w.listen();
  const origin = `http://127.0.0.1:${w.port}`;
  const post = (headers, body) => fetch(origin + "/api/cluster", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }).then((r) => r.status);
  try {
    assert.equal(await post({ origin }, { workers: "192.168.1.5" }), 403, "no token");
    assert.equal(await post({ "x-cod-token": w.token }, { workers: "192.168.1.5" }), 403, "no origin");
    assert.equal(await post({ "x-cod-token": w.token, origin: "http://evil.example" }, { workers: "192.168.1.5" }), 403, "cross-site origin");
    assert.equal((await fetch(origin + "/api/cluster", { headers: { "x-cod-token": "bad" } })).status, 403);
    assert.equal(await post({ "x-cod-token": w.token, origin }, { workers: "192.168.1.5", model: "m.gguf", llamaServer: "llama-server", statusFile: "/tmp/evil", outPath: "/tmp/evil2" }), 200);
    assert.ok(!fs.existsSync("/tmp/evil") && !fs.existsSync("/tmp/evil2"), "request cannot choose where files are written");
    const cf = path.join(L.seller, "cluster.json");
    assert.ok(fs.existsSync(cf));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(cf).mode & 0o077, 0, "cluster.json owner-only");
      assert.equal(fs.statSync(path.join(L.sellerWorker, "config.json")).mode & 0o077, 0, "worker config.json owner-only");
    }
    assert.equal(JSON.parse(fs.readFileSync(cf, "utf8")).statusFile, path.join(L.seller, "cluster-status.json"));
    const bad = await fetch(origin + "/api/cluster", { method: "POST", headers: { "content-type": "application/json", "x-cod-token": w.token, origin }, body: JSON.stringify({ workers: "192.168.1.5\"; calc; \"" }) });
    assert.equal(bad.status, 400);
    // hand-tampered cluster.json: the generated worker commands drop entries that are not plain allowed addresses
    fs.writeFileSync(cf, JSON.stringify({ rpc: ['192.168.1.5"; calc; "', "192.168.1.6:50052"], port: 8082 }));
    const got = getClusterSetup(L);
    assert.deepEqual(got.workers, ["192.168.1.6:50052"]);
    assert.ok(!JSON.stringify(got.workerCommands).includes("calc"));
  } finally {
    await w.close();
  }
});
