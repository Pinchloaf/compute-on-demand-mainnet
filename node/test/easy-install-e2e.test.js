// Easy installer end to end on a local anvil chain: setup (same functions the wizard page calls) -> the background
// seller starts BEFORE LM Studio (waits, starts with CPU tasks, then picks the model up by re-probing) -> LM Studio's
// MCP entry (cli.js mcp, one server) buys an llm_chat job from that seller and controls it with seller_* tools.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { deployAll, contracts, units } from "../src/chain.js";
import { C, ROOT } from "../src/shared.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

process.env.COD_KEYSTORE_SCRYPT_N = "1024";
const require = createRequire(import.meta.url);
const { startMocks } = require(path.join(ROOT, "mock/backends.cjs"));
const here = path.dirname(fileURLToPath(import.meta.url));
const EASY_CLI = path.join(here, "..", "src", "easy", "cli.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAYOUT = ethers.getAddress("0x00000000000000000000000000000000da77e400");
async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

test("easy install e2e: seller starts before LM Studio, re-probes, sells; LM Studio's one MCP entry buys and controls it", { skip: NEEDS_CHAIN, timeout: 240000 }, async () => {
  const cleanup = [];
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-easy-e2e-"));
  const logs = [];
  try {
    const port = await freePort();
    const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
    cleanup.push(() => anvil.kill());
    const rpc = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { if (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break; await sleep(250); }
    const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 100 });
    const deployer = await chain.getSigner(0);
    const cfg = { ...(await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 })), rpcUrl: rpc, chainId: 31337 };
    const chainFile = path.join(STATE, "chain.json");
    fs.writeFileSync(chainFile, JSON.stringify(cfg));
    const sellerPort = await freePort();
    const netFile = path.join(STATE, "network.json");
    fs.writeFileSync(netFile, JSON.stringify({ chainFile, bootstrap: [], relays: [], lan: true, sellerPort }));
    const lmPort = await freePort();
    const env = { ...process.env, COD_EASY_HOME: path.join(STATE, "data"), COD_EASY_NETWORK: netFile, COD_EASY_ALLOW_LOCAL_CHAIN: "1", COD_KEYSTORE_SCRYPT_N: "1024", COD_EASY_LMS_WAIT_SEC: "2", COD_EASY_REPROBE_MS: "1000", COD_FAKE_IDLE_SECONDS: "3600", COD_AUTO_REFUND: "0" };
    for (const [k, v] of Object.entries(env)) if (k.startsWith("COD_EASY_")) process.env[k] = v;
    const P = await import("../src/easy/paths.js");
    const SU = await import("../src/easy/setup.js");
    const L = P.layout(env);
    // --- setup (what the wizard page does); LM Studio is NOT running yet
    const saved = await SU.saveLmStudio(L, { url: `http://127.0.0.1:${lmPort}` });
    assert.equal(saved.ok, false);
    const wcfg = C.read("config.json", null, { COD_WORKER_HOME: L.sellerWorker });
    C.write("config.json", { ...wcfg, nvidiaSmi: "/nonexistent" }, { COD_WORKER_HOME: L.sellerWorker });
    SU.saveMode(L, { buy: true, sell: true });
    SU.savePayout(L, { address: PAYOUT });
    const made = await SU.consentAndCreate(L, { agree: "I AGREE", ownerName: "Tester", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" });
    const fund = async (addr, usdc) => { await (await deployer.sendTransaction({ to: addr, value: ethers.parseEther("1") })).wait(); if (usdc) await (await contracts(cfg, deployer).usdc.mint(addr, units(usdc))).wait(); };
    await fund(made.seller, 1);
    await fund(made.buyer, 5);
    // --- background seller (what the login launcher runs)
    const seller = spawn(process.execPath, [EASY_CLI, "seller"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const sellerExit = new Promise((r) => seller.on("exit", r));
    seller.stdout.on("data", (d) => logs.push(String(d)));
    seller.stderr.on("data", (d) => logs.push(String(d)));
    cleanup.push(() => seller.kill());
    const status = () => P.readJson(L.sellerStatus, {}) || {};
    for (let t = Date.now(); Date.now() - t < 60000 && status().state !== "earning"; ) await sleep(300);
    assert.equal(status().state, "earning", "seller earns without LM Studio (CPU tasks)\n" + logs.join(""));
    assert.deepEqual(status().models || [], []);
    // --- LM Studio starts AFTER the seller: the re-probe picks the model up and re-announces
    const mocks = await startMocks({ comfyPort: await freePort(), lmPort, whisperPort: await freePort() });
    cleanup.push(() => mocks.close());
    for (let t = Date.now(); Date.now() - t < 20000 && !(status().models || []).includes("qwen2.5-7b-instruct"); ) await sleep(300);
    assert.ok((status().models || []).includes("qwen2.5-7b-instruct"), "late LM Studio model picked up\n" + logs.join(""));
    assert.ok(logs.join("").includes("re-announcing"), "re-announced at once");
    // --- LM Studio's MCP server (one entry: buyer + seller controls)
    const mcp = spawn(process.execPath, [EASY_CLI, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
    cleanup.push(() => mcp.kill());
    const mlog = [];
    mcp.stderr.on("data", (d) => mlog.push(String(d)));
    const rl = readline.createInterface({ input: mcp.stdout });
    const waiting = new Map();
    rl.on("line", (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch {} });
    let id = 0;
    const call = async (name, args = {}) => {
      const m = await new Promise((r) => { const i = ++id; waiting.set(i, r); mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name, arguments: args } }) + "\n"); });
      if (m.result.isError) throw new Error(`${name}: ${m.result.content[0].text}`);
      return m.result.structuredContent;
    };
    const st = await call("seller_status");
    assert.equal(st.state, "earning");
    assert.deepEqual(st.limits.allowedJobTypes, ["llm_chat", "run_cpu_task"]);
    let r;
    for (let k = 0; k < 6; k++) {
      r = await call("run_job", { tool: "llm_chat", model: "qwen2.5-7b-instruct", args: { messages: [{ role: "user", content: "Write a haiku about GPUs" }], max_tokens: 64 }, max_price_usd: 0.01, disputable: false, wait_sec: 60 }).catch((e) => ({ status: "error", error: e.message }));
      if (r.status === "running") for (let t = Date.now(); Date.now() - t < 60000 && r.status === "running"; ) { await sleep(1000); r = await call("job_result", { id: r.runId }); }
      if (process.env.COD_E2E_DEBUG) fs.appendFileSync(process.env.COD_E2E_DEBUG, `attempt ${k}: ${JSON.stringify(r).slice(0, 1500)}\n--- mcp log\n${mlog.join("")}\n--- seller log\n${logs.join("")}\n`);
      if (["Paid", "Released", "Committed"].includes(r.status)) break;
      await sleep(2000);
    }
    assert.ok(["Paid", "Released", "Committed"].includes(r.status), JSON.stringify(r).slice(0, 800) + "\n" + mlog.join("").slice(-2000));
    assert.ok(logs.join("").includes("on-chain capabilities updated"), "the llm capability was added on-chain after LM Studio came up (else escrow says 'provider lacks capability')");
    // seller controls from the same MCP server
    assert.equal((await call("seller_pause")).paused, true);
    assert.equal((await call("seller_status")).state, "paused");
    await call("seller_resume");
    const price = await call("seller_set_price", { tool: "llm_chat", ratio: 1.1 });
    assert.equal(price.asks.perTool.llm_chat, 1.1);
    const earned = await call("seller_earnings");
    assert.equal(earned.wallet, made.seller);
    await call("seller_stop");
    const code = await Promise.race([sellerExit, sleep(20000).then(() => "timeout")]);
    assert.equal(code, 0, "the seller exits cleanly on seller_stop\n" + logs.join("").slice(-1500));
    assert.equal((await call("seller_status")).state, "stopped");
  } finally {
    for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {});
  }
});
