// Launch L-6: when a job cannot run on the provider (LLM backend dies mid-response) nothing is committed and the buyer's USDC
// stayed locked until the deadline (10 min). The provider now refunds the escrow right away (best effort, self-paid gas only).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { createCodNode } from "../src/p2p.js";
import { deployAll, contracts, units, usd, JOB_STATUS } from "../src/chain.js";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { C, OPS, ROOT } from "../src/shared.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

const require = createRequire(import.meta.url);
const { startMocks } = require(path.join(ROOT, "mock/backends.cjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("provider refunds the escrow at once when its backend fails mid-job", { skip: NEEDS_CHAIN, timeout: 120000 }, async () => {
  const cleanup = [];
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-l6-"));
  try {
    const port = 21545 + Math.floor(Math.random() * 1000);
    const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
    cleanup.push(() => anvil.kill());
    const rpc = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { if (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break; await sleep(250); }
    const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 100 });
    const deployer = await chain.getSigner(0);
    const cfg = await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 });
    const mocks = await startMocks({ comfyPort: 22188 + (port % 300), lmPort: 22700 + (port % 300), whisperPort: 23300 + (port % 300) });
    cleanup.push(() => mocks.close && mocks.close());
    // LM Studio stand-in: model list etc. from the mock, but every chat completion dies half-way through the response
    const lm = http.createServer(async (req, res) => {
      const chunks = []; for await (const c of req) chunks.push(c);
      if (req.url === "/v1/chat/completions" && req.method === "POST") { res.writeHead(200, { "content-type": "application/json" }); res.write('{"id":"x","choices":[{"message":{"content":"half'); return req.socket.destroy(); }
      const r = await fetch(mocks.urls.lmstudio + req.url, { method: req.method, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
      res.writeHead(r.status, { "content-type": "application/json" }); res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise((r) => lm.listen(0, "127.0.0.1", r));
    cleanup.push(() => lm.close());
    const node = (name, o = {}) => createCodNode({ home: path.join(STATE, name), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
    const boot = await node("bootstrap", { relay: true });
    cleanup.push(() => boot.stop());
    const fund = async (addr, usdc) => { await (await deployer.sendTransaction({ to: addr, value: ethers.parseEther("1") })).wait(); if (usdc) await (await contracts(cfg, deployer).usdc.mint(addr, units(usdc))).wait(); };
    const env = { ...process.env, COD_WORKER_HOME: path.join(STATE, "p", "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
    C.write("config.json", { ...C.defaultConfig(), name: "p", nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: `http://127.0.0.1:${lm.address().port}` }, whisper: { enabled: false } } }, env);
    OPS.approve(env, { ownerName: "T", passphrase: "owner-pass", limits: { allowedJobTypes: ["llm_chat"] } });
    const pw = new AgentWallet({ home: path.join(STATE, "p", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const w = await pw.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
    await fund(w.address, 2);
    const pp2p = await node("p", { bootstrap: boot.addrs() });
    const logs = [];
    const prov = new ProviderNode({ p2p: pp2p, wallet: pw, chain, cfg, workerEnv: env, name: "p", log: (l) => logs.push(String(l)), offerEverySec: 2, askFile: path.join(STATE, "p", "market.json"), stateDir: path.join(STATE, "p", "jobs") });
    cleanup.push(() => prov.stop().then(() => pp2p.stop()));
    await prov.start({ stakeUsd: 1, ownerPassphrase: "owner-pass" });
    const bwallet = new AgentWallet({ home: path.join(STATE, "b", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const bw = await bwallet.create({ ownerPassphrase: "buyer-owner-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 3, maxJobUsd: 1, allowanceCapUsd: 5 } });
    await fund(bw.address, 20);
    const bp2p = await node("b", { bootstrap: boot.addrs() });
    cleanup.push(() => bp2p.stop());
    const buyer = new Buyer({ p2p: bp2p, wallet: bwallet, chain, cfg, log: () => {} });
    await buyer.start();
    for (let t = Date.now(); Date.now() - t < 25000 && !(buyer.offers.size && buyer.book.asks.size); ) await sleep(250);
    const usdc = contracts(cfg, chain).usdc;
    const before = usd(await usdc.balanceOf(bw.address));
    const r = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, { disputable: false, collectMs: 2500 });
    assert.ok(["Funded", "Refunded"].includes(r.status), `the provider could not deliver (${r.status}; L-20 reports Refunded once the provider has refunded)`);
    assert.ok(r.jobId, "an escrow was locked");
    let st;
    for (let t = Date.now(); Date.now() - t < 20000; await sleep(250)) { st = JOB_STATUS[Number((await contracts(cfg, chain).escrow.jobs(r.jobId)).status)]; if (st !== "Funded") break; }
    assert.equal(st, "Refunded", "refunded long before the deadline");
    assert.equal(usd(await usdc.balanceOf(bw.address)), before, "buyer has every cent back");
    assert.ok(logs.some((l) => /could not run .*refunded the buyer's escrow/.test(l)), logs.join("\n"));
  } finally {
    for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {});
    fs.rmSync(STATE, { recursive: true, force: true });
  }
});
