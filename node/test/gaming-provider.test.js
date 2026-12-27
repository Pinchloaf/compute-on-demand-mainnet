// Gaming PC VRAM Unload & Pause Mode: provider, seller, and local anvil integration tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { createCodNode } from "../src/p2p.js";
import { deployAll, contracts, units, JOB_STATUS } from "../src/chain.js";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { C, OPS, GM } from "../src/shared.js";
import { Reprober, modelSet } from "../src/easy/seller.js";
import * as SC from "../src/easy/seller-control.js";
import { layout } from "../src/easy/paths.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("seller Reprober keeps parked models advertised without spurious re-announce", async () => {
  let loaded = ["qwen3-4b"];
  let parked = [];
  let announces = 0;
  const rp = new Reprober({
    probe: async () => ({ ok: loaded.length > 0, models: loaded }),
    announce: async () => { announces += 1; },
    getParked: () => parked,
  });
  const first = await rp.tick();
  assert.deepEqual(first.models, ["qwen3-4b"]);
  assert.equal(announces, 0);

  // Gaming mode unloads qwen3-4b and marks it parked -> modelSet stays identical, no re-announce!
  loaded = [];
  parked = [{ publicId: "qwen3-4b", backendId: "qwen3-4b" }];
  const second = await rp.tick();
  assert.equal(second.changed, false);
  assert.deepEqual(second.models, ["qwen3-4b"]);
  assert.equal(announces, 0);
  assert.deepEqual(modelSet({ ok: false, models: [] }, parked), ["qwen3-4b"]);
});

test("seller-control: setGaming updates config.json, status reports paused_gaming, manual pause untouched", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-sc-gaming-"));
  const env = { ...process.env, COD_EASY_HOME: dir };
  const L = layout(env);
  const wenv = { ...process.env, COD_WORKER_HOME: L.sellerWorker };
  OPS.propose(wenv, { limits: { ...C.defaultLimits(), idleOnly: false }, proposedBy: "test" });
  OPS.approve(wenv, { ownerName: "owner", passphrase: "owner-pass-123", limits: { ...C.defaultLimits(), idleOnly: false } });
  fs.mkdirSync(L.seller, { recursive: true });
  fs.writeFileSync(L.sellerPid, JSON.stringify({ pid: process.pid }));
  SC.writeStatus(L, { state: "earning", models: ["qwen3-4b"] });

  const g1 = SC.setGaming(L, { enabled: true, unloadAfterIdleMin: 7, pauseWhileGaming: true });
  assert.equal(g1.enabled, true);
  assert.equal(g1.unloadAfterIdleMin, 7);

  GM.writeGamingState(wenv, {
    enabled: true,
    state: "gaming_paused",
    paused: true,
    reason: "GPU graphics app cs2.exe (2048 MB VRAM)",
    parkedModels: [{ publicId: "qwen3-4b", backendId: "qwen3-4b" }],
    parkedAt: Date.now(),
    lastJobAt: Date.now(),
    detectStreak: 2,
    clearSince: null,
  });

  const st = SC.status(L);
  assert.equal(st.state, "paused_gaming");
  assert.equal(st.paused, false); // manual owner pause is still false!
  assert.equal(st.gaming.paused, true);
  assert.deepEqual(st.gaming.parkedModels, ["qwen3-4b"]);

  // Disabling gaming mode clears gaming-state.json without touching manual pause
  SC.pause(L, "manual");
  SC.setGaming(L, { enabled: false });
  const st2 = SC.status(L);
  assert.equal(st2.state, "paused");
  assert.equal(st2.paused, true);
  assert.equal(st2.gaming.enabled, false);
});

test("provider + local anvil: idle VRAM unload keeps offers alive & reloads on job; gaming pause stops bids and resumes after cooldown", { skip: NEEDS_CHAIN, timeout: 120000 }, async () => {
  const cleanup = [];
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-gaming-e2e-"));
  try {
    const port = 22545 + Math.floor(Math.random() * 1000);
    const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
    cleanup.push(() => anvil.kill());
    const rpc = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) {
      if (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await sleep(250);
    }
    const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 100 });
    const deployer = await chain.getSigner(0);
    const cfg = await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 });

    // Fake LM Studio server tracking loaded/unloaded models
    const loadedModels = new Set(["qwen3-4b"]);
    const unloadCalls = [];
    const loadCalls = [];
    const lm = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/v1/models") {
        return json(200, { data: [{ id: "qwen3-4b", owned_by: "lmstudio" }] });
      }
      if (req.url === "/api/v0/models") {
        return json(200, {
          data: [
            { id: "qwen3-4b", state: loadedModels.has("qwen3-4b") ? "loaded" : "not-loaded", quantization: "Q4_K_M", max_context_length: 8192, loaded_context_length: 4096 },
          ],
        });
      }
      if (req.url === "/api/v1/models/unload" && req.method === "POST") {
        unloadCalls.push(body.model);
        loadedModels.delete(body.model);
        return json(200, { ok: true });
      }
      if (req.url === "/api/v1/models/load" && req.method === "POST") {
        loadCalls.push(body.model);
        loadedModels.add(body.model);
        return json(200, { ok: true });
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        if (!loadedModels.has(body.model)) return json(503, { error: "model not loaded" });
        return json(200, {
          id: "cmpl-1",
          model: body.model,
          choices: [{ message: { role: "assistant", content: "hello from reloaded gpu model" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        });
      }
      return json(404, { error: "not found" });
    });
    await new Promise((r) => lm.listen(0, "127.0.0.1", r));
    cleanup.push(() => lm.close());

    const node = (name, o = {}) => createCodNode({ home: path.join(STATE, name), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
    const boot = await node("bootstrap", { relay: true });
    cleanup.push(() => boot.stop());

    const fund = async (addr, usdc) => {
      await (await deployer.sendTransaction({ to: addr, value: ethers.parseEther("1") })).wait();
      if (usdc) await (await contracts(cfg, deployer).usdc.mint(addr, units(usdc))).wait();
    };

    const env = { ...process.env, COD_WORKER_HOME: path.join(STATE, "p", "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
    const baseCfg = C.defaultConfig();
    C.write("config.json", {
      ...baseCfg,
      name: "gamer-pc",
      nvidiaSmi: "/nonexistent",
      backends: { comfyui: { enabled: false }, lmstudio: { enabled: true, url: `http://127.0.0.1:${lm.address().port}`, kind: "lmstudio" }, whisper: { enabled: false } },
      gaming: { ...baseCfg.gaming, enabled: true, unloadAfterIdleMin: 1, pauseWhileGaming: true, detectHits: 2, resumeCooldownSec: 5, pollIntervalSec: 60 },
    }, env);
    OPS.approve(env, { ownerName: "Gamer", passphrase: "owner-pass", limits: { allowedJobTypes: ["llm_chat"], idleOnly: false, maxConcurrentJobs: 1 } });

    const pw = new AgentWallet({ home: path.join(STATE, "p", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const w = await pw.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
    await fund(w.address, 2);

    let simClock = Date.now();
    let simGaming = false;
    let prov;
    const gamingMonitor = new GM.GamingMonitor({
      env,
      now: () => simClock,
      getRunningCount: () => (prov ? Math.max((prov.inflight && prov.inflight.size) || 0, (prov.gate && prov.gate.running && prov.gate.running.size) || 0) : 0),
      getHeldCount: () => (prov ? prov.heldCount() : 0),
      getHostingCount: () => (prov && prov.sessions ? prov.sessions.size : 0),
      getOfferedModels: () => {
        const lms = prov && prov.capsNow && prov.capsNow.backends && prov.capsNow.backends.lmstudio;
        if (!lms || !Array.isArray(lms.models)) return [];
        const parkedIds = new Set(lms.parked || []);
        return lms.models.filter((id) => !parkedIds.has(id)).map((id) => ({ publicId: id, backendId: id, details: (lms.details && lms.details[id]) || null }));
      },
      getLmsProbe: () => (prov && prov.capsNow && prov.capsNow.backends && prov.capsNow.backends.lmstudio) || null,
      detectFn: async () => (simGaming ? { active: true, reasons: ["GPU graphics app eldenring.exe (5120 MB VRAM)"] } : { active: false, reasons: [] }),
    });

    const pp2p = await node("p", { bootstrap: boot.addrs() });
    prov = new ProviderNode({
      p2p: pp2p, wallet: pw, chain, cfg, workerEnv: env, name: "gamer-pc",
      log: () => {}, offerEverySec: 2, askFile: path.join(STATE, "p", "market.json"),
      stateDir: path.join(STATE, "p", "jobs"), gamingMonitor,
    });
    cleanup.push(() => prov.stop().then(() => pp2p.stop()));
    await prov.start({ stakeUsd: 0, ownerPassphrase: "owner-pass" });

    const bwallet = new AgentWallet({ home: path.join(STATE, "b", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const bw = await bwallet.create({ ownerPassphrase: "buyer-owner-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 5, maxJobUsd: 1, allowanceCapUsd: 5 } });
    await fund(bw.address, 20);
    const bp2p = await node("b", { bootstrap: boot.addrs() });
    cleanup.push(() => bp2p.stop());
    const buyer = new Buyer({ p2p: bp2p, wallet: bwallet, chain, cfg, log: () => {} });
    await buyer.start();

    for (let t = Date.now(); Date.now() - t < 25000 && !(buyer.offers.size && buyer.book.asks.size); ) await sleep(250);
    assert.ok(buyer.offers.size >= 1, "buyer should see provider offer");

    // 1. Trigger idle VRAM unload -> model unloaded from LM Studio, yet caps() still advertises it
    simClock += 2 * 60_000;
    await gamingMonitor.tick();
    assert.equal(loadedModels.has("qwen3-4b"), false, "model should be unloaded from fake LM Studio");
    assert.equal(gamingMonitor.isParked("qwen3-4b"), true, "model should be parked");
    assert.deepEqual(unloadCalls, ["qwen3-4b"]);
    const capsWhileParked = await prov.caps();
    assert.ok(capsWhileParked.runnable.includes("llm_chat"), "llm_chat remains runnable while parked");
    assert.ok(capsWhileParked.models.llm.some((m) => m.id === "qwen3-4b"), "parked model stays advertised");

    // 2. Buyer runs a job while model is parked -> provider auto-reloads and completes!
    const job1 = await buyer.runJob(
      "llm_chat",
      { model: "qwen3-4b", messages: [{ role: "user", content: "hi" }], max_tokens: 32 },
      { disputable: false, collectMs: 2500 }
    );
    assert.equal(job1.result.text, "hello from reloaded gpu model");
    assert.deepEqual(loadCalls, ["qwen3-4b"]);
    assert.equal(loadedModels.has("qwen3-4b"), true);
    assert.equal(gamingMonitor.isParked("qwen3-4b"), false);

    // 3. Simulated game starts -> 2 consecutive ticks pause provider & unload offered model
    simGaming = true;
    await gamingMonitor.tick();
    assert.equal(gamingMonitor.state.paused, false); // hysteresis
    await gamingMonitor.tick();
    assert.equal(gamingMonitor.state.paused, true);
    assert.equal(loadedModels.has("qwen3-4b"), false);

    // Buyer bid while gaming-paused gets NO acceptance (status: "unfilled", nothing locked)
    const duringGame = await buyer.runJob(
      "llm_chat",
      { model: "qwen3-4b", messages: [{ role: "user", content: "during game" }], max_tokens: 16 },
      { disputable: false, collectMs: 1200 }
    );
    assert.equal(duringGame.status, "unfilled");
    assert.equal(duringGame.lockedUsd, 0);

    // 4. Game ends + cooldown elapses -> provider resumes, reloads model, and completes next job!
    simGaming = false;
    await gamingMonitor.tick(); // enters cooldown
    assert.equal(gamingMonitor.state.state, "cooldown");
    assert.equal(gamingMonitor.state.paused, true);
    simClock += 10_000; // past 5s cooldown
    await gamingMonitor.tick();
    assert.equal(gamingMonitor.state.paused, false);
    assert.equal(loadedModels.has("qwen3-4b"), true);

    const job2 = await buyer.runJob(
      "llm_chat",
      { model: "qwen3-4b", messages: [{ role: "user", content: "after game" }], max_tokens: 32 },
      { disputable: false, collectMs: 2500 }
    );
    assert.equal(job2.result.text, "hello from reloaded gpu model");
    const esc = contracts(cfg, chain).escrow;
    const j2 = await esc.jobs(job2.jobId);
    assert.ok(["Committed", "Paid"].includes(JOB_STATUS[Number(j2.status)]));

    // 5. Funded-run-after-hold race: pause gaming mode right after reserve() grants a hold ->
    //    provider refuses on admission AND triggers refundUnrun so buyer gets USDC back immediately.
    const origReserve = prov.reserve.bind(prov);
    prov.reserve = async (req, from) => {
      const res = await origReserve(req, from);
      simGaming = true;
      await gamingMonitor.tick();
      await gamingMonitor.tick();
      assert.equal(gamingMonitor.state.paused, true);
      prov.reserve = origReserve;
      return res;
    };
    const race = await buyer.runJob(
      "llm_chat",
      { model: "qwen3-4b", messages: [{ role: "user", content: "race test" }], max_tokens: 16 },
      { disputable: false, collectMs: 2500 }
    );
    assert.ok(["Funded", "Refunded"].includes(race.status), `expected Funded/Refunded, got ${race.status}`);
    let raceSt;
    for (let t = Date.now(); Date.now() - t < 15000; await sleep(200)) {
      raceSt = JOB_STATUS[Number((await esc.jobs(race.jobId)).status)];
      if (raceSt !== "Funded") break;
    }
    assert.equal(raceSt, "Refunded", "funded-run-after-hold gaming pause should refund immediately");
  } finally {
    for (const fn of cleanup.reverse()) await Promise.resolve().then(fn).catch(() => {});
    fs.rmSync(STATE, { recursive: true, force: true });
  }
});
