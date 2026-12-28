// Lane N1 wave 1 (FIX-PLAN C-05, V-05, C-17, W-03, V-02) on anvil. Each test FAILS on main 5399349:
//  C-05: a challenged job whose buyer went away after challenging is never drawn by third parties (and a stale draw
//        later withdraws the challenge, paying the provider);
//  V-05: a verdict "provider correct" on an objectively bad result is never appealed by the buyer;
//  C-17/W-03: a result is released against a commitment only one (lying) RPC shows / that is not yet final;
//  V-02: a non-disputable job's junk result is never audited.
import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

async function env() {
  const { deployAll, contracts } = await import("../src/chain.js");
  const { GasRouter } = await import("../src/gas.js");
  const port = 27545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = "http://127.0.0.1:" + port;
  for (let i = 0; i < 50; i++) {
    if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const chain = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true, pollingInterval: 100, cacheTimeout: -1 });
  const dep = await chain.getSigner(0);
  const cfg = { chainId: 31337, rpcUrl: url, ...(await deployAll(dep, { verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, ratings: null })) };
  const c0 = contracts(cfg, dep);
  const ks = Array.from({ length: 8 }, () => ethers.Wallet.createRandom().connect(chain));
  const [B, P, V1, V2, V3, V4, K, P2] = ks;
  for (const k of ks) {
    await (await dep.sendTransaction({ to: k.address, value: ethers.parseEther("1") })).wait();
    await (await c0.usdc.mint(k.address, 100_000_000n)).wait();
  }
  const register = async (w, pid, stake) => {
    const c = contracts(cfg, w);
    if (stake) await (await c.usdc.approve(cfg.registry, stake)).wait();
    await (await c.registry.register(pid, "llm", stake, 2)).wait();
  };
  await register(P, "0x01", 2_000_000n);
  for (const [i, v] of [V1, V2, V3, V4].entries()) await register(v, "0x1" + (i + 1), 5_000_000n);
  const W = Object.fromEntries([V1, V2, V3, V4].map((w) => [w.address.toLowerCase(), w]));
  const mine = async (n = 1) => { for (let i = 0; i < n; i++) await chain.send("evm_mine", []); };
  const now = async () => (await chain.getBlock("latest")).timestamp;
  const job = async ({ provider = P, hash = ethers.id("junk"), requireDisputable = true } = {}) => {
    const cb = contracts(cfg, B);
    await (await cb.usdc.approve(cfg.escrow, 1_000_000n)).wait();
    const rc = await (await cb.escrow.createJob(provider.address, 1_000_000n, (await now()) + 600, ethers.id("spec"), 1, requireDisputable)).wait();
    const id = rc.logs.map((l) => { try { return c0.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated").args.id;
    if (hash) await (await contracts(cfg, provider).escrow.commitResult(id, hash)).wait();
    return id;
  };
  const challengeRaw = async (id) => {
    const cb = contracts(cfg, B);
    await (await cb.usdc.approve(cfg.escrow, 10_000_000n)).wait();
    await (await cb.escrow.challenge(id)).wait();
  };
  const router = (w) => new GasRouter({ chain, cfg, signer: w, p2p: { request: async () => { throw new Error("no relay"); }, findProviders: async () => [] }, relayer: null });
  return { anvil, url, chain, cfg, c0, dep, B, P, P2, V1, V2, V3, V4, K, W, mine, job, challengeRaw, router, contracts, register };
}
function walletStub() {
  return { reserveSpend: () => ({ commit() {}, cancel() {} }), recordRefund() {}, authorizeSpend() {}, ensureAllowance: async () => {} };
}
async function buyerObj(E, extra = {}) {
  const { Buyer } = await import("../src/buyer.js");
  const b = new Buyer({ p2p: { peerId: "buyer-peer", request: async () => { throw new Error("no p2p"); } }, wallet: walletStub(), chain: E.chain, cfg: E.cfg, log: () => {} });
  b.signer = E.B;
  b.c = E.contracts(E.cfg, E.B);
  b.gas = E.router(E.B);
  b.challengeEthCheck = async () => ({ ok: true });
  b.wallet.ensureAllowance = async (_c, _cfg, usdAmt) => { await (await b.c.usdc.approve(E.cfg.escrow, 50_000_000n)).wait(); };
  Object.assign(b, extra);
  return b;
}

test("C-05: third-party nodes complete a pending verifier draw; a stale draw is never called (it would pay the provider)", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const E = await env();
  try {
    const { ProviderNode } = await import("../src/provider.js");
    const { JOB_STATUS } = await import("../src/chain.js");
    // a bystander provider node (K is registered as nobody in this dispute); its settle() loop runs as usual
    const mk = (w) => { const o = Object.create(ProviderNode.prototype); Object.assign(o, { name: "k", log: () => {}, cfg: E.cfg, chain: E.chain, signer: w, address: w.address, c: E.contracts(E.cfg, w), gas: E.router(w), jobs: new Map(), results: new Map(), appealing: new Map(), coverHeld: new Map() }); return o; };
    process.env.COD_KEEPER_JITTER = "0";
    const k = mk(E.K);
    // 1) buyer challenged and went offline: nobody but a keeper draws
    const id = await E.job();
    await E.challengeRaw(id);
    await E.mine(2);
    await k.settle();
    const ch = await E.c0.escrow.challenges(id);
    assert.notEqual(ch.verifier, ethers.ZeroAddress, "a third-party node drew the verifier while the seed was fresh");
    // 2) a draw nobody completed for > 250 blocks: a keeper must NOT call it (today that withdraws the challenge and pays the provider)
    const k2 = mk(E.V4); // fresh keeper, scans the last 300 blocks
    const id2 = await E.job();
    await E.challengeRaw(id2);
    await E.mine(260);
    await k2.settle();
    assert.equal(JOB_STATUS[Number((await E.c0.escrow.jobs(id2)).status)], "Challenged", "stale draw left alone (lane C re-seed fixes it on-chain)");
    assert.ok(k2.drawKeeper && k2.drawKeeper.stats.stale >= 1, "keeper reported the stale draw");
  } finally {
    delete process.env.COD_KEEPER_JITTER;
    try { E.chain.destroy(); } catch {}
    E.anvil.kill();
  }
});

test("V-05: the buyer's dispute keeper appeals a 'provider correct' verdict on an objectively bad result and wins 2-of-3", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const E = await env();
  try {
    const b = await buyerObj(E);
    const id = await E.job({ hash: ethers.id("junk") });
    const out = await b.challenge(id, { reason: "hash_mismatch", objective: true });
    let v1 = (await E.c0.escrow.challenges(id)).verifier;
    if (v1 === ethers.ZeroAddress) { await E.mine(1); await b.disputeTick?.(); v1 = (await E.c0.escrow.challenges(id)).verifier; }
    assert.notEqual(v1, ethers.ZeroAddress, "verifier drawn");
    // a colluding / lazy verifier says the provider was right
    await (await E.contracts(E.cfg, E.W[v1.toLowerCase()]).escrow.submitVerdict(id, true, ethers.ZeroHash)).wait();
    const buyer0 = await E.c0.usdc.balanceOf(E.B.address);
    await b.disputeTick?.();
    assert.equal(Number((await E.c0.appeals.rounds(id)).state), 1, "buyer appealed automatically (objective reason)");
    // the keeper keeps the appeal moving: draws, the appeal verifiers vote 'provider wrong' twice
    const voters = new Set([v1]);
    for (let i = 0; i < 8 && Number((await E.c0.appeals.rounds(id)).state) === 1; i++) {
      await E.mine(1);
      await b.disputeTick();
      const r = await E.c0.appeals.rounds(id);
      if (Number(r.state) === 1 && r.verifier !== ethers.ZeroAddress && !voters.has(r.verifier)) {
        voters.add(r.verifier);
        await (await E.contracts(E.cfg, E.W[r.verifier.toLowerCase()]).appeals.submitVerdict(id, false, ethers.ZeroHash)).wait();
      }
    }
    assert.equal(Number((await E.c0.appeals.rounds(id)).state), 2, "appeal closed");
    assert.ok((await E.c0.usdc.balanceOf(E.B.address)) > buyer0, "buyer got money back after the overturn");
    await b.disputeTick();
    assert.ok(!b.disputes.has(String(id)), "finished disputes are dropped");
    // a subjective challenge is not auto-appealed by default
    await E.chain.send("evm_increaseTime", [7 * 86400]); // past the buyer's challenge cooldown
    await E.mine(1);
    const b2 = await buyerObj(E);
    const id2 = await E.job({ hash: ethers.id("fine") });
    await b2.challenge(id2, { reason: "challenge_job", objective: false });
    let w2 = (await E.c0.escrow.challenges(id2)).verifier;
    if (w2 === ethers.ZeroAddress) { await E.mine(1); await b2.disputeTick(); w2 = (await E.c0.escrow.challenges(id2)).verifier; }
    await (await E.contracts(E.cfg, E.W[w2.toLowerCase()]).escrow.submitVerdict(id2, true, ethers.ZeroHash)).wait();
    await b2.disputeTick();
    assert.equal(Number((await E.c0.appeals.rounds(id2)).state), 0, "no auto-appeal for a subjective challenge");
    assert.ok(out && out.jobId);
  } finally {
    try { E.chain.destroy(); } catch {}
    E.anvil.kill();
  }
});

test("C-17 / W-03: no release against a commitment a second RPC does not show, or that is not yet final", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const E = await env();
  try {
    const { JOB_STATUS } = await import("../src/chain.js");
    // the delivered result is a valid answer, but NOT what the provider committed on-chain (the lying RPC hides that)
    const { createRequire } = await import("node:module");
    const junk = { type: "json", value: createRequire(import.meta.url)("../../worker/lib/jobs.cjs").cpuTask("sha256", "x") };
    const FORGED = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(junk)));
    const id = await E.job({ hash: ethers.id("the real commitment") });
    // a lying primary RPC: escrow.jobs() answers with the hash of the junk the provider delivers
    const sel = E.c0.escrow.interface.getFunction("jobs").selector;
    class Lying extends ethers.JsonRpcProvider {
      async call(tx) {
        const r = await super.call(tx);
        if (String(tx.to).toLowerCase() === E.cfg.escrow.toLowerCase() && String(tx.data).startsWith(sel)) {
          const d = E.c0.escrow.interface.decodeFunctionResult("jobs", r).toArray();
          d[d.length - 1] = FORGED;
          return E.c0.escrow.interface.encodeFunctionResult("jobs", d);
        }
        return r;
      }
    }
    const lying = new Lying(E.url, 31337, { staticNetwork: true, cacheTimeout: -1 });
    const released = [];
    const second = "http://127.0.0.1:" + new URL(E.url).port; // the same honest node, as a different RPC URL
    const b = await buyerObj(E, { chain: lying });
    b.cfg = { ...E.cfg, rpcUrl: "http://lying.invalid", rpcUrls: [second] };
    b.c = E.contracts(b.cfg, E.B.connect(lying));
    b.gas = { release: async (jid) => (released.push(String(jid)), { hash: "0xrel" }) };
    b.p2p.request = async () => ({ result: junk, resultHash: FORGED });
    const q = { tool: "run_cpu_task", args: { task: "sha256", input: "x" }, priceUsd: 1, wallet: E.P.address, specHash: ethers.id("spec"), requireEncryption: false };
    b.jobs.set(String(id), { quote: q });
    process.env.COD_FINALITY_WAIT_SEC = "1";
    const out = await b.deliver({ peerId: "p", addrs: [] }, q, String(id), { release: true });
    assert.deepEqual(released, [], "W-03: not paid on the lying RPC's word: " + JSON.stringify(out).slice(0, 400));
    assert.equal(out.code, "rpc_mismatch", JSON.stringify(out).slice(0, 600));
    assert.equal(JOB_STATUS[Number((await E.c0.escrow.jobs(id)).status)], "Committed");
    // C-17: an honest single RPC, but the commit is only 0 blocks deep and the owner asked for 3 confirmations
    const b2 = await buyerObj(E);
    b2.cfg = { ...E.cfg, confirmations: 3 };
    const real = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(junk)));
    const id2 = await E.job({ hash: real });
    const notYet = await b2.jobStateChecked?.(String(id2), real, { waitSec: 0 });
    assert.ok(notYet && !notYet.ok && notYet.code === "not_final", "not final at depth 0");
    await E.mine(3);
    assert.equal((await b2.jobStateChecked(String(id2), real, { waitSec: 0 })).ok, true, "final after 3 blocks");
  } finally {
    delete process.env.COD_FINALITY_WAIT_SEC;
    try { E.chain.destroy(); } catch {}
    E.anvil.kill();
  }
});

test("V-02: results of non-disputable jobs are audited; junk is not released and the provider drops out of this buyer's ranking", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const E = await env();
  try {
    await E.register(E.P2, "0x02", 0n); // unstaked: its jobs are not disputable
    const released = [];
    const b = await buyerObj(E);
    b.gas = { release: async (jid) => (released.push(String(jid)), { hash: "0xrel" }) };
    // a provider that answers every llm_chat with a looping filler text (passes the shape check)
    const junk = { type: "text", text: Array(60).fill("token").join(" ") };
    const hash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(junk)));
    b.p2p.request = async () => ({ result: junk, resultHash: hash });
    const q = { tool: "llm_chat", args: { messages: [{ role: "user", content: "Write a poem about rivers" }] }, priceUsd: 1, wallet: E.P2.address, specHash: ethers.id("spec"), requireEncryption: false };
    const outs = [];
    for (let i = 0; i < 3; i++) {
      const id = await E.job({ provider: E.P2, hash, requireDisputable: false });
      assert.equal(await E.c0.escrow.disputable(id), false);
      b.jobs.set(String(id), { quote: q });
      outs.push(await b.deliver({ peerId: "p2", addrs: [] }, q, String(id), { release: true }));
    }
    assert.ok(outs[0].audit && outs[0].audit.ok === false && /repetition/.test(outs[0].audit.reason), "audit flagged the junk: " + JSON.stringify(outs[0]).slice(0, 300));
    assert.deepEqual(released, [], "junk from a non-disputable job is not released early");
    const { rankAccepts } = await import("../src/quality.js");
    const accepts = [{ peerId: "p2", wallet: E.P2.address, priceUsd: 0.5 }, { peerId: "p1", wallet: E.P.address, priceUsd: 0.9 }];
    const { ranked, dropped } = rankAccepts(accepts, { penaltyOf: (w) => b.audit.penalty(w) });
    assert.deepEqual(ranked.map((x) => x.peerId), ["p1"], "the cheaper junk provider is no longer picked");
    assert.match(dropped[0].reason, /audit/);
    // a non-disputable job whose result fails the hard validation no longer crashes deliver() with not_disputable
    const cpuQ = { tool: "run_cpu_task", args: { task: "sha256", input: "hello" }, priceUsd: 1, wallet: E.P2.address, specHash: ethers.id("spec"), requireEncryption: false };
    const bad = { type: "json", value: { sha256: "0".repeat(64) } };
    const bh = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(bad)));
    b.p2p.request = async () => ({ result: bad, resultHash: bh });
    const id4 = await E.job({ provider: E.P2, hash: bh, requireDisputable: false });
    b.jobs.set(String(id4), { quote: cpuQ });
    const o4 = await b.deliver({ peerId: "p2", addrs: [] }, cpuQ, String(id4), { release: true });
    assert.equal(o4.status, "Committed");
    assert.equal(o4.audit && o4.audit.ok, false);
  } finally {
    try { E.chain.destroy(); } catch {}
    E.anvil.kill();
  }
});
