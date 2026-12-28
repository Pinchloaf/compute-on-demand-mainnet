// Contract batch 2026-12-12 (node side): E-1 relay fee (bounded by the buyer-signed max), gasless createJob with
// requireDisputable, gasless openSessionWithSig, and the 2-of-3 appeal path (provider auto-appeal, appeal verifier
// verdicts relayed with the signed stage). On anvil.
import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

test("relayFeeUnits: gas x ETH/USD x markup, rounded up, floor", async () => {
  const { relayFeeUnits } = await import("../src/gas.js");
  assert.equal(relayFeeUnits(10n ** 15n, { ethUsd: 3000, markup: 1.5, minFee: 0n }), 4_500_000n, "0.001 ETH x $3000 x 1.5 = 4.5 USDC");
  assert.equal(relayFeeUnits(1n, { ethUsd: 3000, markup: 1, minFee: 0n }), 1n, "rounds up to one unit");
  assert.equal(relayFeeUnits(0n, { ethUsd: 3000, markup: 1, minFee: 7n }), 7n, "floor");
});

test("contract batch on anvil: relay fee bounded by the signed max, gasless job + session, 2-of-3 appeal with auto-appeal", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const { deployAll, contracts } = await import("../src/chain.js");
  const { Relayer, GasRouter } = await import("../src/gas.js");
  const { ProviderNode } = await import("../src/provider.js");
  const port = 26545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = "http://127.0.0.1:" + port;
  let chain;
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    chain = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true, pollingInterval: 100, cacheTimeout: -1 });
    const dep = await chain.getSigner(0);
    const cfg = { chainId: 31337, ...(await deployAll(dep, { verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, ratings: null })) };
    const c0 = contracts(cfg, dep);
    assert.equal(await c0.escrow.minDisputeVerifiers(), 3n, "H1: 3 verifiers at hire time by default");
    const ks = Array.from({ length: 7 }, () => ethers.Wallet.createRandom().connect(chain));
    const [buyerW, P, V1, V2, V3, V4, relW] = ks;
    for (const k of ks) {
      await (await dep.sendTransaction({ to: k.address, value: ethers.parseEther(k === buyerW ? "0" : "1") })).wait();
      await (await c0.usdc.mint(k.address, 100_000_000n)).wait();
    }
    const register = async (w, pid, stake) => {
      const c = contracts(cfg, w);
      await (await c.usdc.approve(cfg.registry, stake)).wait();
      await (await c.registry.register(pid, "llm", stake, 2)).wait();
    };
    await register(P, "0x01", 2_000_000n);
    for (const [i, v] of [V1, V2, V3, V4].entries()) await register(v, "0x1" + (i + 1), 5_000_000n);
    // relayer in-process (the p2p hop is stubbed); fees on, priced tiny so anvil's gas price fits a small max
    const relayer = new Relayer({ p2p: { handle() {}, provide() {} }, signer: relW, cfg });
    relayer.chargeFees = true;
    relayer.feeOpts = { ethUsd: 0.01, markup: 1, minFee: 1n };
    const p2p = { request: (_peer, _proto, req) => relayer.onRelay(JSON.parse(JSON.stringify(req)), "peer-x"), findProviders: async () => [] };
    const router = (w, extra = {}) => new GasRouter({ chain, cfg, signer: w, p2p, relayer: { peerId: "r", addrs: [] }, ...extra });
    const gb = router(buyerW);
    assert.ok(await gb.gasless(), "buyer has no ETH");
    const now = async () => (await chain.getBlock("latest")).timestamp;
    const spec = ethers.id("spec");
    // 1) signed max below the relayer's fee -> refused before anything is sent
    await assert.rejects(gb.createJob({ provider: P.address, amount: 1_000_000n, deadline: (await now()) + 600, specHash: spec, capBit: 1, requireDisputable: true, maxRelayFee: 0n }), /above the buyer's signed max/);
    // 2) within the max -> job created, disputable, fee paid to the relayer from the buyer
    const r0 = await c0.usdc.balanceOf(relW.address);
    const rc = await gb.createJob({ provider: P.address, amount: 1_000_000n, deadline: (await now()) + 600, specHash: spec, capBit: 1, requireDisputable: true, maxRelayFee: 50_000n });
    const evs = rc.logs.map((l) => { try { return c0.escrow.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
    const id = evs.find((e) => e.name === "JobCreated").args.id;
    const fee = evs.find((e) => e.name === "RelayFeePaid").args;
    assert.ok(fee[2] > 0n && fee[2] <= 50_000n, "relay fee within the signed max");
    assert.equal((await c0.usdc.balanceOf(relW.address)) - r0, fee[2], "fee paid to the submitting relayer");
    assert.ok(await c0.escrow.disputable(id), "requireDisputable job is disputable");
    assert.equal(await c0.registry.locked(P.address), 0n, "SWEEP-C2: no deposit locked before the provider commits");
    // 3) gasless session open
    const so = await gb.openSession({ provider: P.address, hold: 200_000n, maxSeconds: 600, specHash: ethers.id("host"), maxRelayFee: 50_000n });
    assert.ok(so.logs.some((l) => { try { return c0.escrow.interface.parseLog(l).name === "SessionOpened"; } catch { return false; } }), "session opened through the relayer");
    // 4) dispute: provider commits junk; buyer (now with ETH) challenges; V1 rules provider WRONG; provider auto-appeals
    await (await contracts(cfg, P).escrow.commitResult(id, ethers.id("junk"))).wait();
    // the provider persisted what it committed (encrypted at rest), then RESTARTS: a fresh node object with empty memory
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-pj-"));
    const mkNode = () => { const o = Object.create(ProviderNode.prototype); Object.assign(o, { name: "p", log: () => {}, signer: P, stateDir, persistResults: true, resultTtlMs: 3600e3, results: new Map(), jobs: new Map() }); return o; };
    const p0 = mkNode();
    await p0.initStateKey();
    p0.results.set(String(id), { tool: "run_cpu_task", args: { task: "sha256", input: "CANARY-evidence-7f3a" }, result: { type: "json", value: { sha256: "ab" } }, sealed: null, private: false });
    p0.persistResult(String(id));
    const onDisk = fs.readFileSync(path.join(stateDir, id + ".json"), "utf8");
    assert.ok(!onDisk.includes("CANARY-evidence-7f3a") && !onDisk.includes("sha256"), "tool/args/result are encrypted at rest");
    assert.ok(JSON.parse(onDisk).enc, "encrypted plaintext state present");
    assert.ok((await c0.registry.locked(P.address)) > 0n, "deposit locked at commit");
    await (await dep.sendTransaction({ to: buyerW.address, value: ethers.parseEther("1") })).wait();
    const cb = contracts(cfg, buyerW);
    await (await cb.usdc.approve(cfg.escrow, 10_000_000n)).wait();
    await (await cb.escrow.challenge(id)).wait();
    await (await dep.sendTransaction({ to: dep.address, value: 0 })).wait(); // next block
    await (await c0.escrow.assignVerifier(id)).wait();
    const v1 = (await c0.escrow.challenges(id)).verifier;
    const W = Object.fromEntries([V1, V2, V3, V4].map((w) => [w.address.toLowerCase(), w]));
    await (await contracts(cfg, W[v1.toLowerCase()]).escrow.submitVerdict(id, false, ethers.ZeroHash)).wait();
    const prov = mkNode(); // restarted provider: nothing in memory, state only on disk
    await prov.initStateKey();
    Object.assign(prov, { name: "p", log: () => {}, cfg, chain, c: contracts(cfg, P), address: P.address, gas: router(P), autoAppeal: true, autoAppealMax: 5_000_000n, appealing: new Map(), coverHeld: new Map() });
    const atx = await prov.maybeAppeal(String(id));
    assert.ok(atx, "provider node appealed the verdict against its job after a restart");
    assert.equal(prov.appealing.get(String(id)).args.input, "CANARY-evidence-7f3a", "evidence for the appeal verifiers came back from the encrypted state file");
    const other = mkNode(); // wrong key (another wallet) cannot read it
    other.signer = V4; await other.initStateKey();
    assert.ok(!(other.keptResult(String(id)) || {}).args, "a different wallet cannot decrypt the state");
    const provBal0 = await c0.usdc.balanceOf(P.address);
    assert.equal(Number((await c0.appeals.rounds(id)).state), 1, "appeal open");
    await (await dep.sendTransaction({ to: dep.address, value: 0 })).wait();
    // appeal verifiers vote through the relayer (gasless), the stage is signed
    const voteAs = async (pc) => {
      const r = await c0.appeals.rounds(id);
      if (r.verifier === ethers.ZeroAddress) { await (await c0.appeals.assignVerifier(id)).wait(); return voteAs(pc); }
      const w = W[r.verifier.toLowerCase()];
      await router(w, { minEth: "1000" }).appealVerdict(id, Number(r.stage), pc, ethers.ZeroHash);
      return r.verifier;
    };
    const v2 = await voteAs(true); // V2 disagrees with V1 -> tiebreak
    assert.equal(Number((await c0.appeals.rounds(id)).stage), 3, "tiebreak stage");
    await (await dep.sendTransaction({ to: dep.address, value: 0 })).wait();
    const tip0 = await c0.usdc.balanceOf(cfg.tipRecipient);
    const v3 = await voteAs(true); // V3 sides with V2 -> the false verdict is OVERTURNED: the provider wins, V1 is slashed
    assert.ok(v3 !== v1 && v3 !== v2, "three different verifiers");
    assert.equal(Number((await c0.appeals.rounds(id)).state), 2, "appeal closed");
    assert.ok((await c0.registry.stakeOf(v1)) < 5_000_000n, "the wrong first verifier was slashed");
    assert.equal(await c0.registry.stakeOf(v2), 5_000_000n, "the agreeing V2 keeps its stake");
    assert.ok((await c0.usdc.balanceOf(P.address)) > provBal0, "the provider got its appeal bond back plus compensation");
    assert.ok((await c0.usdc.balanceOf(cfg.tipRecipient)) > tip0, "the rest of V1's slashed cover went to the tip recipient");
    assert.ok(relayer.stats.byOp["appeals.submitVerdictWithSig"] === 2 && relayer.stats.byOp.openSessionWithSig === 1, "appeal verdicts + session relayed");
  } finally {
    try { chain && chain.destroy(); } catch {}
    anvil.kill();
  }
});
