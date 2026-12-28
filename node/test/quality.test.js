// Buyer quality ratings: scoring, ranking (never a block by score alone), min score, blocklist,
// result size limit, MCP tools, and the on-chain contract end-to-end on anvil (direct + gasless).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { qualityFromAgg, rankFactor, rankAccepts, QualityPrefs, QualityBook } from "../src/quality.js";
import { Buyer, resultLimit, DEFAULT_MAX_RESULT_BYTES } from "../src/buyer.js";
import { tools } from "../src/mcp.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

const P1 = "0x1111111111111111111111111111111111111111";
const P2 = "0x2222222222222222222222222222222222222222";
const P3 = "0x3333333333333333333333333333333333333333";
const prior = { priorWeight: 2000, priorStars: 3.5 };

test("quality: Bayesian prior keeps one rating from swinging a provider; factor 1x..2x", () => {
  assert.equal(qualityFromAgg([0n, 0n, 0n, 0n, 0n], prior).stars, 3.5);
  const one = qualityFromAgg([667n, 667n, 1n, 1n, 0n], prior); // one fresh-buyer 1-star rating
  assert.ok(one.stars > 2.8 && one.stars < 3.5, String(one.stars));
  const many = qualityFromAgg([20000n, 100000n, 10n, 5n, 0n], prior); // lots of 5 stars
  assert.ok(many.stars > 4.8);
  assert.equal(rankFactor({ stars: 5 }), 1);
  assert.equal(rankFactor({ stars: 1 }), 2);
  assert.equal(rankFactor(null), 1);
  assert.equal(rankFactor({ stars: -100 }), 2, "clamped");
});

test("ranking: a cheap low-quality provider loses to a better one, but is still used when it is the only one", () => {
  const q = new Map([[P1, { stars: 4.9, rated: true, ratings: 9 }], [P2, { stars: 1.3, rated: true, ratings: 9 }]]);
  const acc = [{ peerId: "a", wallet: P1, priceUsd: 0.0012 }, { peerId: "b", wallet: P2, priceUsd: 0.001 }];
  const { ranked } = rankAccepts(acc, { qualityOf: (w) => q.get(w) });
  assert.deepEqual(ranked.map((x) => x.peerId), ["a", "b"], "quality-adjusted: 0.0012*1.025 < 0.001*1.925");
  const solo = rankAccepts([acc[1]], { qualityOf: (w) => q.get(w) });
  assert.equal(solo.ranked.length, 1, "a low score never blocks on its own");
  // a much cheaper low-quality provider can still win on price
  const cheap = rankAccepts([acc[0], { peerId: "c", wallet: P2, priceUsd: 0.0004 }], { qualityOf: (w) => q.get(w) });
  assert.equal(cheap.ranked[0].peerId, "c");
});

test("min score is soft (fallback) unless strict; unrated meets it; blocklist is hard and persisted", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-q-"));
  const file = path.join(dir, "quality.json");
  const prefs = new QualityPrefs(file);
  prefs.set({ minStars: 4 });
  const q = new Map([[P1, { stars: 4.5, rated: true }], [P2, { stars: 2, rated: true }], [P3, { stars: 3.5, rated: false }]]);
  const acc = [{ peerId: "b", wallet: P2, priceUsd: 0.0001 }, { peerId: "a", wallet: P1, priceUsd: 0.01 }, { peerId: "c", wallet: P3, priceUsd: 0.005 }];
  let r = rankAccepts(acc, { qualityOf: (w) => q.get(w), prefs });
  assert.deepEqual(r.ranked.map((x) => x.peerId), ["c", "a", "b"], "meeting the minimum first (unrated counts), below-min last");
  r = rankAccepts([acc[0]], { qualityOf: (w) => q.get(w), prefs });
  assert.equal(r.ranked.length, 1, "soft: only a below-min provider -> still used");
  prefs.set({ strict: true });
  r = rankAccepts([acc[0]], { qualityOf: (w) => q.get(w), prefs });
  assert.equal(r.ranked.length, 0);
  assert.match(r.dropped[0].reason, /strict/);
  prefs.set({ strict: false, block: [P1.toUpperCase().replace("0X", "0x"), "12D3KooWJ7m3w5b8qKqf6Hc8bHk2sXyZ9T3wG7nRrRrRrRrRrRrR"] });
  r = rankAccepts(acc, { qualityOf: (w) => q.get(w), prefs });
  assert.ok(!r.ranked.some((x) => x.peerId === "a"), "blocked wallet never used");
  assert.equal(r.dropped.find((d) => d.peerId === "a").reason, "blocklisted");
  const again = new QualityPrefs(file); // saved
  assert.equal(again.get().minStars, 4);
  assert.ok(again.blocked(P1));
  assert.ok(again.blocked(null, "12D3KooWJ7m3w5b8qKqf6Hc8bHk2sXyZ9T3wG7nRrRrRrRrRrRrR"));
  again.set({ unblock: [P1] });
  assert.ok(!again.blocked(P1));
  assert.throws(() => again.set({ minStars: 7 }), /between 1 and 5/);
  assert.throws(() => again.set({ block: ["not-an-id"] }), /not a wallet/);
  assert.equal(again.set({ minStars: null }).minStars, null);
});

test("result size limit: default 256 MiB, configurable, and an oversized chunked result is refused before download", async () => {
  assert.equal(DEFAULT_MAX_RESULT_BYTES, 256 * 1024 * 1024);
  assert.equal(resultLimit(undefined), DEFAULT_MAX_RESULT_BYTES);
  assert.equal(resultLimit("1073741824"), 1073741824);
  assert.throws(() => resultLimit(10), /between/);
  const b = Object.create(Buyer.prototype);
  b.maxResultBytes = 32 * 1048576;
  b.pricing = { limits: { maxResultBytes: 12000000 }, tools: {} };
  assert.equal(b.pricingFor().limits.maxResultBytes, 32 * 1048576, "validateResult uses the buyer's limit");
  let pulled = 0;
  b.p2p = { request: async () => (pulled++, {}) };
  await assert.rejects(b.pullResult({ peerId: "x" }, "1", { chunked: { bytes: 80 * 1048576 }, resultHash: "0x" }), (e) => e.code === "result_too_large");
  assert.equal(pulled, 0, "nothing downloaded");
});

test("MCP: rate_job, quality_prefs, job_fetch, run_job.max_result_mb", () => {
  const list = tools({});
  for (const n of ["rate_job", "quality_prefs", "job_fetch"]) assert.ok(list.find((t) => t.name === n), n);
  assert.ok(list.find((t) => t.name === "run_job").inputSchema.properties.max_result_mb);
  assert.match(list.find((t) => t.name === "discover_providers").description, /quality/);
  assert.match(list.find((t) => t.name === "market_stats").description, /quality/);
});

test("on-chain: paid buyer rates once (direct and gasless via relayer); unpaid / stranger / competitor refused or not counted; scores rank", { timeout: 120000, skip: NEEDS_CHAIN }, async () => {
  const { deployAll, contracts } = await import("../src/chain.js");
  const { Relayer, GasRouter } = await import("../src/gas.js");
  const port = 24545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  let chain;
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    chain = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true, pollingInterval: 100, cacheTimeout: -1 });
    const dep = await chain.getSigner(0);
    const cfg = { chainId: 31337, ...(await deployAll(dep, { ratings: { minRatedUsdc: 0.01, maxWeightPerJobUsdc: 1, maxWeightPerBuyerUsdc: 3, diversityMinStakeUsdc: 0 } })) };
    assert.ok(ethers.isAddress(cfg.ratings), "ratings deployed with the rest");
    const keys = [1, 2, 3, 4, 5, 6].map(() => ethers.Wallet.createRandom().connect(chain));
    const [good, bad, buyerW, gaslessW, competitor, stranger] = keys;
    const c0 = contracts(cfg, dep);
    for (const k of keys) {
      await (await dep.sendTransaction({ to: k.address, value: ethers.parseEther(k === gaslessW ? "0" : "1") })).wait();
      await (await c0.usdc.mint(k.address, 100_000_000n)).wait();
    }
    const reg = async (w, pid) => (await contracts(cfg, w).registry.register(pid, "llm", 0, 2)).wait();
    await reg(good, "0x01");
    await reg(bad, "0x02");
    await reg(competitor, "0x03");
    const paidJob = async (b, p, amount) => {
      const c = contracts(cfg, b);
      await (await c.usdc.approve(cfg.escrow, amount)).wait();
      const now = (await chain.getBlock("latest")).timestamp;
      const rc = await (await c.escrow.createJob(p.address, amount, now + 600, ethers.ZeroHash, 1, false)).wait();
      const id = rc.logs.map((l) => { try { return c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated").args.id;
      await (await contracts(cfg, p).escrow.commitResult(id, ethers.id("r"))).wait();
      return { id, release: async () => (await c.escrow.release(id)).wait() };
    };
    const mkBuyer = (w, gas) => {
      const b = Object.create(Buyer.prototype);
      Object.assign(b, { cfg, chain, signer: w, c: contracts(cfg, w), quality: new QualityBook({ contract: contracts(cfg, chain).ratings }) });
      b.gas = gas || new GasRouter({ chain, cfg, signer: w, p2p: null });
      return b;
    };
    const buyer = mkBuyer(buyerW);
    const j1 = await paidJob(buyerW, good, 900_000n);
    await assert.rejects(buyer.rateJob(j1.id, 5), /only Paid/, "committed, not paid yet");
    await j1.release();
    await assert.rejects(mkBuyer(stranger).rateJob(j1.id, 1), /only the buyer/);
    // even bypassing the client check, the contract refuses a stranger
    await assert.rejects(contracts(cfg, stranger).ratings.rate.staticCall(j1.id, 1, ethers.ZeroHash), /not buyer/);
    const r1 = await buyer.rateJob(j1.id, 5);
    assert.equal(r1.weightUsd, 0.3, "fresh buyer: 1/3 of $0.90");
    await assert.rejects(buyer.rateJob(j1.id, 5), /already rated/);
    const j2 = await paidJob(buyerW, bad, 900_000n);
    await j2.release();
    const r2 = await buyer.rateJob(j2.id, 1);
    assert.ok(r2.weightUsd > 0.59 && r2.weightUsd < 0.61, "second provider: 2/3");
    // competitor (a registered provider) buys from `good` and rates 1: recorded, counted 0
    const j3 = await paidJob(competitor, good, 900_000n);
    await j3.release();
    const r3 = await mkBuyer(competitor).rateJob(j3.id, 1);
    assert.equal(r3.counted, false);
    // gasless buyer (0 ETH) rates through a relayer
    const relayer = new Relayer({ p2p: null, signer: await chain.getSigner(1), cfg });
    const p2p = { request: async (peer, proto, req) => relayer.onRelay(req, "peerX") };
    const gl = mkBuyer(gaslessW, new GasRouter({ chain, cfg, signer: gaslessW, p2p, relayer: { peerId: "peerX", addrs: [] } }));
    // the gasless wallet can't pay for its job's txs: fund ETH just for createJob/release, then drain back below the gas floor
    await (await dep.sendTransaction({ to: gaslessW.address, value: ethers.parseEther("0.01") })).wait();
    const j4 = await paidJob(gaslessW, good, 900_000n);
    await j4.release();
    const bal = await chain.getBalance(gaslessW.address);
    // Drain below this router's live minEth. Leave only the drain tx's gas so the leftover is a few wei,
    // which stays under both the old 0.00005 floor and the current Base L2 default (0.000005).
    if (bal >= gl.gas.minEth) {
      const fee = await chain.getFeeData();
      const gasPrice = fee.gasPrice ?? fee.maxFeePerGas ?? ethers.parseUnits("2", "gwei");
      const gasCost = gasPrice * 21000n;
      await (await gaslessW.sendTransaction({ to: dep.address, value: bal - gasCost, gasLimit: 21000n, gasPrice })).wait();
    }
    assert.ok(await gl.gas.gasless(), "wallet below the gas floor");
    const r4 = await gl.rateJob(j4.id, 4);
    assert.ok(r4.relayed && r4.weightUsd === 0.3, JSON.stringify(r4));
    const qGood = await buyer.quality.get(good.address, { fresh: true });
    const qBad = await buyer.quality.get(bad.address, { fresh: true });
    assert.ok(qGood.stars > qBad.stars, `${qGood.stars} > ${qBad.stars}`);
    assert.equal(qGood.ignored, 1, "competitor rating recorded, not counted");
    const { ranked } = rankAccepts([{ peerId: "g", wallet: good.address, priceUsd: 0.0011 }, { peerId: "b", wallet: bad.address, priceUsd: 0.001 }], { qualityOf: (w) => buyer.quality.cached(w) });
    assert.equal(ranked[0].peerId, "g", "better-rated provider wins at a slightly higher price");
  } finally {
    try { chain && chain.destroy(); } catch {}
    anvil.kill();
  }
});
