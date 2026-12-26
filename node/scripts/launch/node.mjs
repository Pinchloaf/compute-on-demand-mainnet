#!/usr/bin/env node
// Launch-readiness harness (local anvil only, mock backends): one role per OS process so chaos tests can kill any of them.
//   node node.mjs chain    DIR [--block-time 2]           anvil + contracts -> DIR/chain.json
//   node node.mjs starter  DIR                            bootstrap + relay + starter dashboard -> DIR/starter.json
//   node node.mjs provider DIR NAME [--relay] [--llm-ms 300] [--max 8] [--port N]   provider (mock LLM + CPU tasks)
//        [--llm-url http://127.0.0.1:PORT] use a REAL llama-server / OpenAI-compatible backend instead of the mock (GPU tests);
//        [--real-gpu] keep real nvidia-smi detection (default: nvidiaSmi=/nonexistent); [--smi PATH] use another nvidia-smi (honesty tests)
// Every process appends a metrics row (rss, heap, fds, handles, streams, conns) to DIR/metrics.csv every METRICS_SEC s.
// TESTNET/LOCAL ONLY: refuses any chain but 31337.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { createCodNode } from "../../src/p2p.js";
import { deployAll, contracts, units, CONTRACTS_DIR, FailoverJsonRpcProvider } from "../../src/chain.js";
import { AgentWallet } from "../../src/wallet.js";
import { ProviderNode } from "../../src/provider.js";
import { StarterNode } from "../../src/starter.js";
import { C, OPS, ROOT } from "../../src/shared.js";

const require = createRequire(import.meta.url);
const { fakeLmStudio } = require(path.join(ROOT, "mock/backends.cjs"));
const [role, DIR, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : rest[i + 1] === undefined || rest[i + 1].startsWith("--") ? true : rest[i + 1]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FOUNDRY = process.env.FOUNDRY_BIN || path.join(os.homedir(), ".foundry", "bin");
const OWNER_PASS = "launch-owner-pass";
if (DIR) fs.mkdirSync(DIR, { recursive: true });
const log = (...a) => fs.appendFileSync(path.join(DIR, `${role}${rest[0] && !rest[0].startsWith("--") ? "-" + rest[0] : ""}.log`), `${new Date().toISOString()} ${a.join(" ")}\n`);
const cleanup = [];
const shutdown = async (code = 0) => { for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {}); process.exit(code); };
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
process.on("uncaughtException", (e) => log("uncaught", e.stack || e));
process.on("unhandledRejection", (e) => log("unhandled", e && (e.stack || e)));

export function metricsRow(name, p2p) {
  const m = process.memoryUsage();
  let fds = -1;
  try { fds = fs.readdirSync("/proc/self/fd").length; } catch {}
  const conns = p2p ? p2p.node.getConnections() : [];
  const streams = conns.reduce((n, c) => n + c.streams.length, 0);
  const handles = process.getActiveResourcesInfo ? process.getActiveResourcesInfo() : [];
  const timers = handles.filter((h) => h === "Timeout").length;
  const cpu = process.cpuUsage();
  return [new Date().toISOString(), name, process.pid, (m.rss / 1048576).toFixed(1), (m.heapUsed / 1048576).toFixed(1), fds, handles.length, timers, conns.length, streams, ((cpu.user + cpu.system) / 1e6).toFixed(1)].join(",");
}
function startMetrics(name, getP2p) {
  const f = path.join(DIR, "metrics.csv");
  if (!fs.existsSync(f)) fs.writeFileSync(f, "ts,name,pid,rss_mb,heap_mb,fds,handles,timers,conns,streams,cpu_s\n");
  const t = setInterval(() => fs.appendFileSync(f, metricsRow(name, getP2p()) + "\n"), Number(process.env.METRICS_SEC || 10) * 1000);
  t.unref();
}
const rpcReady = (rpc) => fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false);
export const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
export async function chainFrom(dir) {
  const c = readJson(path.join(dir, "chain.json"));
  // HARNESS_RPC: route this process through a fault-injecting proxy (chaos); same chain
  const chain = process.env.HARNESS_RPC ? new FailoverJsonRpcProvider([process.env.HARNESS_RPC], 31337, { staticNetwork: true, pollingInterval: 250 }) : new ethers.JsonRpcProvider(c.rpc, 31337, { staticNetwork: true, pollingInterval: 250 });
  return { chain, cfg: c.cfg, rpc: c.rpc };
}
/** fund an address with test ETH (anvil_setBalance, no nonce) and mock USDC (public mint on MockUSDC, local only) */
export async function fund(chain, cfg, signerWallet, usdAmt) {
  await chain.send("anvil_setBalance", [signerWallet.address, "0x" + ethers.parseEther("10").toString(16)]);
  if (usdAmt > 0) await (await contracts(cfg, signerWallet).usdc.mint(signerWallet.address, units(usdAmt))).wait();
}

async function main() {
  if (role === "chain") {
    if (!fs.existsSync(path.join(CONTRACTS_DIR, "artifacts", "JobEscrow.sol", "JobEscrow.json"))) execFileSync(path.join(FOUNDRY, "forge"), ["build"], { cwd: CONTRACTS_DIR, stdio: "ignore" });
    const port = Number(flag("--port", 0)) || 20000 + Math.floor(Math.random() * 5000);
    const bt = flag("--block-time", "2");
    // LAUNCH_HOST (phase 2 LAN test): bind anvil and every libp2p listener to that LAN address instead of loopback.
    const args = ["--port", String(port), "--host", process.env.LAUNCH_HOST || "127.0.0.1", "--silent", "--chain-id", "31337", "--accounts", "4", ...(bt && bt !== "0" ? ["--block-time", String(bt)] : [])];
    const anvil = spawn(path.join(FOUNDRY, "anvil"), args, { stdio: "ignore" });
    fs.writeFileSync(path.join(DIR, "anvil.pid"), String(anvil.pid));
    cleanup.push(() => anvil.kill());
    const rpc = `http://${process.env.LAUNCH_HOST || "127.0.0.1"}:${port}`;
    for (let i = 0; i < 100 && !(await rpcReady(rpc)); i++) await sleep(150);
    const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 250 });
    const deployer = await chain.getSigner(0);
    const cfg = await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 });
    fs.writeFileSync(path.join(DIR, "chain.json"), JSON.stringify({ rpc, cfg, anvilPid: anvil.pid, blockTime: bt }, null, 1));
    log("chain up", rpc);
    console.log(JSON.stringify({ rpc }));
    await new Promise(() => {});
  }
  const { chain, cfg } = await chainFrom(DIR);
  if (role === "starter") {
    const p2p = await createCodNode({ home: path.join(DIR, "starter"), listen: [`/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/${flag("--port", 0)}`], mdns: false, lan: true, relay: true, metrics: true });
    cleanup.push(() => p2p.stop());
    const st = await new StarterNode({ p2p, chain, cfg, log }).start();
    cleanup.push(() => st.stop());
    const dash = await st.listen({ port: 0 });
    fs.writeFileSync(path.join(DIR, "starter.json"), JSON.stringify({ boot: p2p.addrs(), dash, pid: process.pid }, null, 1));
    startMetrics("starter", () => p2p);
    log("starter up", p2p.addrs()[0], dash);
    await new Promise(() => {});
  }
  if (role === "provider") {
    const name = rest[0];
    const boot = readJson(path.join(DIR, "starter.json")).boot;
    const llmMs = Number(flag("--llm-ms", 300));
    const realUrl = flag("--llm-url", null);
    const lm = fakeLmStudio();
    const inner = lm.listeners("request")[0];
    lm.removeAllListeners("request");
    const mode = flag("--llm-mode", "ok"); // ok | fail (backend dies mid-response) | flaky (every other call dies)
    let nPost = 0;
    lm.on("request", (req, res) => {
      if (req.method !== "POST") return inner(req, res);
      nPost++;
      if (mode === "fail" || (mode === "flaky" && nPost % 2 === 0)) return setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.write('{"id":"chatcmpl-x","choices":[{"message":{"role":"assistant","content":"partial'); req.socket.destroy(); }, llmMs);
      setTimeout(() => inner(req, res), llmMs);
    });
    await new Promise((r) => lm.listen(0, "127.0.0.1", r));
    cleanup.push(() => lm.close());
    const home = path.join(DIR, name);
    const env = { ...process.env, COD_WORKER_HOME: path.join(home, "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
    const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    if (!fs.existsSync(path.join(home, "wallet", "wallet.json"))) {
      C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: flag("--smi", null) || (flag("--real-gpu", false) ? "nvidia-smi" : "/nonexistent"), backends: { comfyui: { enabled: false }, lmstudio: { url: realUrl || `http://127.0.0.1:${lm.address().port}` }, whisper: { enabled: false } } }, env);
      OPS.approve(env, { ownerName: "Launch", passphrase: OWNER_PASS, limits: { allowedJobTypes: ["llm_chat", "run_cpu_task"], maxConcurrentJobs: Number(flag("--max", 8)), maxJobsPerDay: 100000 } });
      const consent = C.read("consent.json", null, env);
      await wallet.create({ ownerSecretHash: consent.ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
    } else {
      const c = C.read("config.json", {}, env); // restart: same wallet / key, new mock port
      C.write("config.json", { ...c, backends: { ...c.backends, lmstudio: { ...(c.backends.lmstudio || {}), url: realUrl || `http://127.0.0.1:${lm.address().port}` } } }, env);
    }
    const signer = await wallet.signer(chain);
    await fund(chain, cfg, signer, 2);
    const relay = !!flag("--relay", false);
    const t0 = Date.now();
    const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: [relay ? `/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/0` : `/ip4/${process.env.LAUNCH_HOST || "127.0.0.1"}/tcp/${flag("--port", 0)}`], mdns: false, lan: true, bootstrap: boot, ...(relay ? { relayOnly: true, relays: boot } : {}) });
    cleanup.push(() => p2p.stop());
    const prov = new ProviderNode({ p2p, wallet, chain, cfg, workerEnv: env, name, log, offerEverySec: Number(flag("--offer-sec", 5)) });
    cleanup.push(() => prov.stop());
    const info = await prov.start({ stakeUsd: 1, ownerPassphrase: OWNER_PASS });
    const startMs = Date.now() - t0;
    fs.writeFileSync(path.join(DIR, `provider-${name}.json`), JSON.stringify({ name, peerId: info.peerId, wallet: info.wallet, relay, pid: process.pid, startMs, caps: info.capabilities.length }, null, 1));
    startMetrics(`provider-${name}`, () => p2p);
    log("provider up", name, info.peerId, `start ${startMs} ms`);
    await new Promise(() => {});
  }
  throw new Error("unknown role " + role);
}
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main().catch((e) => { log("fatal", e.stack || e); console.error(e); shutdown(1); });
