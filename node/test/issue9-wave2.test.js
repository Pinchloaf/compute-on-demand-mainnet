// Wave 2 Issue #9 regressions (comments after PRs #11-#13).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { mock } from "node:test";
import { QualityPrefs, rankAccepts } from "../src/quality.js";
import { BatchRunner } from "../src/batch.js";
import { StarterNode } from "../src/starter.js";
import { knownPeers } from "../src/relaynet.js";
import { llmFamily, modelCatalog, modelKind, modelLabel } from "../src/models.js";
import { ProviderNode, saveAsk } from "../src/provider.js";
import { askFreshMsFor, MarketBook, reference } from "../src/market.js";
import { Buyer } from "../src/buyer.js";
import { layout, writeJson, settings, tcpPort } from "../src/easy/paths.js";
import { pickPort } from "../src/easy/seller.js";
import * as SC from "../src/easy/seller-control.js";
import { connectLmStudio, disconnectLmStudio } from "../src/easy/setup.js";
import { loadPricing } from "../src/shared.js";
import { proposeAsks } from "../src/onboarding.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-wave2-"));
const W = (n) => "0x" + String(n).repeat(40);

test("batch spread keeps the min-stars tier, and strict:true inherits independently", async () => {
  const dir = tmp();
  const prefs = new QualityPrefs(path.join(dir, "quality.json"));
  prefs.set({ minStars: 4, strict: false });
  const offers = [["meets", 5, 0.003], ["fallback", 2, 0.001]].map(([peerId, stars, priceUsd], i) => ({ peerId, stars, priceUsd, wallet: W(i + 1) }));
  const qualityOf = (w) => ({ stars: offers.find((a) => a.wallet === w).stars, rated: true });
  const picks = [];
  const buyer = {
    prefs, wallet: { authorizeSpend() {} },
    async runJob(tool, args, o) {
      const { ranked } = rankAccepts(args.low ? offers.slice(1) : offers, { prefs: o.prefs, qualityOf });
      picks.push({ name: args.name, strict: o.prefs.get().strict, pick: o.pick(ranked)?.peerId, ranked: ranked.map((x) => x.peerId) });
      return { status: "unfilled", reason: "fixture" };
    },
  };
  const r = new BatchRunner({ dir: path.join(dir, "batches"), buyer });
  const check = async (name, options, low = false) => {
    const { batchId } = r.start({ pieces: [{ tool: "run_cpu_task", args: { name, low } }], budget_usd: 0.01, max_per_piece_usd: 0.005, max_retries: 0, ...options });
    await r.wait(batchId, 2000);
  };
  await check("default", {});
  await check("strict only", { strict: true, spread: false }, true);
  assert.equal(picks[0].pick, "meets");
  assert.equal(picks[1].strict, true);
  assert.equal(picks[1].pick, undefined);
});

test("QualityPrefs.set leaves live and saved prefs unchanged when a block id is rejected", () => {
  const dir = tmp();
  const file = path.join(dir, "quality.json");
  const prefs = new QualityPrefs(file);
  prefs.set({ minStars: 4, strict: false });
  assert.throws(() => prefs.set({ minStars: 5, strict: true, block: ["typo"] }), (e) => e.code === "bad_id");
  assert.deepEqual(prefs.get(), { minStars: 4, strict: false, blocklist: [] });
  assert.deepEqual(new QualityPrefs(file).get(), { minStars: 4, strict: false, blocklist: [] });
  assert.throws(() => prefs.set({ minStars: true }), (e) => e.code === "bad_stars");
});

test("starter dashboard stays pending until the first chain read, then marks failed refreshes stale", async () => {
  const logs = [], empty = () => {}, z = W(0), first = Promise.withResolvers();
  const p2p = { subscribe: empty, handle: empty, provide: async () => {}, gossipLog: [], addrs: () => [], node: { services: {}, getPeers: () => [], addEventListener: empty } };
  const cfg = { chainId: 31337, deployBlock: 99, registry: z, usdc: z, reputation: z, escrow: z };
  let n = 0;
  const chain = { send: async () => ({ timestamp: "0x65" }), async getBlockNumber() { n++; if (n === 1) await first.promise; if (n === 2 || n === 3) throw Error("offline fixture " + n); return 99 + n; } };
  const s = new StarterNode({ p2p, cfg, chain, log: (t) => logs.push(t) });
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  try {
    const boot = s.start();
    await new Promise(setImmediate);
    s.c = { escrow: { filters: s.c.escrow.filters, runner: chain, queryFilter: async () => [], tipRecipient: async () => z, tipsPaid: async () => 0n, tipBps: async () => 0n, arbiter: async () => z }, usdc: { balanceOf: async () => 0n }, registry: { providerCount: async () => 0n } };
    mock.timers.tick(5000);
    await boot;
    let d = await s.state();
    assert.equal(d.chain.pending, true);
    assert.equal(d.chain.ok, false);
    first.resolve();
    await new Promise(setImmediate);
    d = await s.state();
    assert.equal(d.chain.ok, true);
    assert.equal(d.chain.block, 100);
    mock.timers.tick(5000);
    await new Promise(setImmediate);
    d = await s.state();
    assert.equal(d.chain.stale, true);
    assert.equal(d.chain.block, 100);
    mock.timers.tick(5000);
    await new Promise(setImmediate);
    mock.timers.tick(5000);
    await new Promise(setImmediate);
    d = await s.state();
    assert.equal(d.chain.ok, true);
    assert.equal(d.chain.stale, false);
    assert.equal(d.chain.block, 103);
  } finally {
    await s.stop();
    mock.timers.reset();
  }
});

test("starter history scan does not double-count a completed chunk after a later chunk retry", async () => {
  const counts = [];
  for (const retry of [false, true]) {
    let fail = retry;
    const z = W(0), empty = () => {};
    const p2p = { subscribe: empty, handle: empty, provide: async () => {}, gossipLog: [], addrs: () => [], node: { services: {}, getPeers: () => [], addEventListener: empty } };
    const chain = { getBlockNumber: async () => 5001, send: async () => ({ timestamp: "0x1" }) };
    const s = new StarterNode({ p2p, cfg: { chainId: 31337, deployBlock: 1, registry: z, usdc: z, reputation: z, escrow: z }, chain });
    s.c = {
      escrow: {
        filters: { JobPaid: () => "JobPaid", JobRefunded: () => "JobRefunded", JobResolved: () => "JobResolved", SessionClaimed: () => "SessionClaimed", JobChallenged: () => "JobChallenged", SessionExpired: () => "SessionExpired" },
        runner: chain,
        queryFilter: async (k, from) => {
          if (from === 5001 && fail) throw new Error("temporary");
          return k === "JobPaid" && from === 1 ? [{ blockNumber: 1, args: { toProvider: 1n, tip: 0n } }] : [];
        },
        tipRecipient: async () => z, tipsPaid: async () => 0n, tipBps: async () => 0n, arbiter: async () => z,
      },
      usdc: { balanceOf: async () => 0n },
      registry: { providerCount: async () => 0n },
    };
    if (retry) {
      await assert.rejects(() => s._pollChain(), /temporary/);
      fail = false;
    }
    await s._pollChain();
    counts.push(s.events.length);
  }
  assert.deepEqual(counts, [1, 1]);
});

test("dashboard labels binary RAM as MiB and shows loading/stale chain states", () => {
  const app = fs.readFileSync(new URL("../src/dashboard/app.js", import.meta.url), "utf8");
  assert.match(app, /RAM \$\{n\.rssMb\} MiB/);
  assert.match(app, /chain loading/);
  assert.match(app, /chain stale/);
  const render = app.slice(0, app.indexOf("let pollSeq"));
  const status = { textContent: "", className: "" };
  const document = {
    getElementById: (id) => (id === "status" ? status : { replaceChildren() {} }),
    createElement: () => ({ append() {}, className: "" }),
  };
  const base = { peers: { list: [], agents: 0, registered: 0 }, jobs: { lastHour: { completed: 0 }, lastDay: {}, allTime: {} }, market: { stats: {}, openBids: [] }, chain: { configured: true, pending: true }, node: { systemLoad: [], addrs: [], rssMb: 256, heapMb: 10, systemFreeMemMb: 1, systemTotalMemMb: 2, cpuPct: 0, uptimeSec: 1, peerId: "p", platform: "x" }, gossip: { byTopic: {}, perMinute: 0 }, providersByCapability: {}, relay: {}, dht: {}, bandwidth: { totalIn: 0, totalOut: 0, inBps: 0, outBps: 0 }, ratings: {}, modelsOnline: [] };
  vm.runInNewContext(render + "\ndl=()=>{};table=()=>{};render(state)", { document, state: base });
  assert.equal(status.textContent, "chain loading…");
  vm.runInNewContext(render + "\ndl=()=>{};table=()=>{};render(state)", { document, state: { ...base, chain: { configured: true, ok: true, stale: true, block: 100 } } });
  assert.equal(status.textContent, "chain stale · block 100");
});

test("knownPeers returns newest last-seen first and slices after sorting", async () => {
  const all = async () => [1, 3, 2].map((t) => ({ id: { equals: () => false }, addresses: [{ multiaddr: "local" }], metadata: new Map([["last-seen", [t]]]) }));
  assert.deepEqual((await knownPeers({ peerStore: { all }, peerId: {} }, 3, { lan: true })).map((p) => p.t), [3, 2, 1]);
  assert.deepEqual((await knownPeers({ peerStore: { all }, peerId: {} }, 1, { lan: true })).map((p) => p.t), [3]);
});

test("llmFamily matches family tokens, not substrings inside dolphin", () => {
  assert.equal(llmFamily("dolphin-2.9-8b", "llama"), "llama");
  assert.equal(llmFamily("chat-8b", "llama"), "llama");
  assert.equal(llmFamily("qwen2.5-7b-instruct"), "qwen");
  assert.equal(llmFamily("phi-3-mini"), "phi");
  assert.equal(modelCatalog({ lmstudio: { ok: true, models: ["chat-7B-IQ4_XS.gguf"] } }).llm[0].quant, "IQ4_XS");
});

test("non-numeric announce / ask-fresh env vars fall back to finite defaults", () => {
  const p = Object.create(ProviderNode.prototype);
  p.offerEverySec = 10;
  p.book = { asks: { size: 10000 } };
  process.env.COD_ANNOUNCE_MAX_SEC = "oops";
  try { assert.equal(p.announceIntervalMs(), 240000); } finally { delete process.env.COD_ANNOUNCE_MAX_SEC; }
  process.env.COD_ASK_FRESH_SEC = "oops";
  try { assert.equal(Number.isFinite(askFreshMsFor(2)), true); } finally { delete process.env.COD_ASK_FRESH_SEC; }
});

test("mixed decline reasons are summarized instead of reported as busy ()", () => {
  const b = Object.create(Buyer.prototype);
  b.book = { quote: () => null };
  const mix = b.unfilled({ declines: [{ reason: "daily_limit" }, { reason: "no_deposit" }], bidId: "x", maxPriceUsd: 1 }, "llm_chat", {}, false);
  assert.equal(mix.busy, false);
  assert.match(mix.reason, /daily_limit/);
  assert.match(mix.reason, /no_deposit/);
  assert.doesNotMatch(mix.reason, /busy \(\)/);
});

test("LM Studio reconnect tracks the current mcp.json file", () => {
  const dir = tmp();
  const L = layout({ COD_EASY_HOME: dir });
  writeJson(L.settings, { mode: { buy: true } });
  const fileA = path.join(dir, "A.json"), fileB = path.join(dir, "B.json");
  connectLmStudio(L, { file: fileA });
  connectLmStudio(L, { file: fileB });
  assert.equal(settings(L).mcpJson, fileB);
  disconnectLmStudio(L);
  assert.equal(fs.existsSync(fileB) ? JSON.parse(fs.readFileSync(fileB, "utf8")).mcpServers?.["compute-on-demand"] : undefined, undefined);
});

test("Easy seller * price updates seeded tool asks; resume does not claim earning while waiting", () => {
  const dir = tmp();
  const L = layout({ COD_EASY_HOME: dir });
  const tools = ["llm_chat", "run_cpu_task"];
  writeJson(path.join(L.sellerWorker, "consent.json"), { limits: { allowedJobTypes: tools, minAskRatio: 0.5 } });
  const p = Object.assign(Object.create(ProviderNode.prototype), { workerEnv: { COD_WORKER_HOME: L.sellerWorker }, askFile: L.askFile, askRatios: {}, defaultAskRatio: 1 });
  const book = new MarketBook({ pricing: loadPricing(), chainId: 8453 });
  for (const [t, a] of Object.entries(proposeAsks(book, tools))) saveAsk(L.askFile, t, (p.askRatios[t] = a.askRatio));
  SC.setPrice(L, "*", 1.5);
  p.askMtime = undefined;
  p.loadAskFile();
  assert.deepEqual(tools.map((t) => p.askRatio(t)), [1.5, 1.5]);
  writeJson(L.sellerPid, { pid: process.pid });
  SC.writeStatus(L, { state: "waiting_for_lmstudio" });
  SC.pause(L);
  const r = SC.resume(L);
  assert.equal(SC.status(L).selling, false);
  assert.match(r.note, /waiting for LM Studio/);
});

test("onboarding offer summary keeps tagged model ids after the first @", () => {
  const src = fs.readFileSync(new URL("../src/onboarding.js", import.meta.url), "utf8");
  const display = src.slice(src.indexOf("const offers ="), src.indexOf("return { provider: prov"));
  const sample = src.slice(src.indexOf("const SAMPLE_ARGS"), src.indexOf("/** Proposed asks"));
  const id = "acme/model@q4_k_m";
  const pricing = loadPricing();
  const book = new MarketBook({ pricing, chainId: 8453 });
  book.fills.push({ tool: "llm_chat", model: id, ratio: 1, priceUsd: 0.01, ts: Date.now() });
  const models = modelCatalog({ lmstudio: { ok: true, models: [id] } });
  const asks = proposeAsks(book, ["llm_chat"], { models });
  const offers = vm.runInNewContext(sample + display + ";offers", { asks, pricing, reference, modelKind, modelLabel, prov: { capsNow: { models } } });
  assert.deepEqual(offers["llm_chat@" + id].models.map((m) => m.id), [id]);
});

test("seller ports must be integer TCP ports in range", async () => {
  assert.equal(tcpPort(70000, 4001), 4001);
  assert.equal(tcpPort(1.5, 4001), 4001);
  assert.equal(tcpPort(4001, 4001), 4001);
  await assert.rejects(() => pickPort(70000, 1, async () => true), /1-65535/);
  await assert.rejects(() => pickPort(1.5, 1, async () => true), /1-65535/);
  assert.equal(await pickPort(4001, 1, async () => true), 4001);
});
