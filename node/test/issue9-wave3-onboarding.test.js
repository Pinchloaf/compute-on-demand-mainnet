// Wave-3 onboarding + remaining Issue #9 regressions: Base bootstrap, GasRouter minEth,
// docs/dashboard rendering, and leftover node/src + docs bugs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { GasRouter } from "../src/gas.js";
import { nodeConfig } from "../src/context.js";
import { modelCatalog, pickModel, paramsB } from "../src/models.js";
import { proposeAsks } from "../src/onboarding.js";
import { MarketBook } from "../src/market.js";
import { StarterNode } from "../src/starter.js";
import { pullChunks } from "../src/delivery.js";
import { Buyer, cleanLabel } from "../src/buyer.js";
import { formatReleaseVersion } from "../src/easy/updates.js";
import { BatchRunner } from "../src/batch.js";
import { loadPricing } from "../src/shared.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");
const RELAY = "/dns4/ark-workstation.tail635da0.ts.net/tcp/8443/wss/p2p/12D3KooWM2dGCJi6s7XqL1fkHi3hynprp92EpqYwQH7oC7auZ6XP";
const CFG = { chainId: 8453, registry: "0x" + "11".repeat(20), escrow: "0x" + "22".repeat(20), usdc: "0x" + "33".repeat(20), reputation: "0x" + "44".repeat(20) };

test("networks/base/chain.json ships a non-empty WSS bootstrap relay list", () => {
  const chain = JSON.parse(read("networks/base/chain.json"));
  const net = JSON.parse(read("network.json"));
  assert.ok(Array.isArray(chain.bootstrap) && chain.bootstrap.length > 0);
  assert.ok(chain.bootstrap.includes(RELAY));
  assert.deepEqual(chain.bootstrap, net.bootstrap);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-boot-"));
  const cfg = nodeConfig({ COD_NODE_HOME: home, COD_CHAIN_FILE: path.join(ROOT, "networks/base/chain.json") });
  assert.deepEqual(cfg.bootstrap, [RELAY]);
});

test("GasRouter minEth defaults to a Base L2 floor and stays overridable", async () => {
  const mk = (bal, extra = {}) => new GasRouter({
    chain: { getBalance: async () => ethers.parseEther(String(bal)) },
    cfg: CFG, signer: { address: "0x" + "11".repeat(20) }, p2p: { findProviders: async () => [] }, ...extra,
  });
  const drip = mk("0.000013");
  assert.equal(drip.minEth, ethers.parseEther("0.000005"));
  assert.equal(await drip.gasless(), false);
  assert.equal(await mk("0.000001").gasless(), true);
  assert.equal(await mk("0.000013", { minEth: "0.00005" }).gasless(), true);
  assert.equal(await mk("0.000013", { cfg: { ...CFG, minEth: "0.00005" } }).gasless(), true);
  const prev = process.env.COD_MIN_ETH;
  try {
    process.env.COD_MIN_ETH = "0.00005";
    assert.equal(await mk("0.000013").gasless(), true);
  } finally {
    if (prev == null) delete process.env.COD_MIN_ETH;
    else process.env.COD_MIN_ETH = prev;
  }
});

test("docs keep a single sticky-header scroll offset and name both copy buttons", () => {
  const docs = read("docs/index.html");
  assert.match(docs, /scroll-padding-top/);
  assert.doesNotMatch(docs, /scroll-margin-top/);
  assert.match(docs, /aria-label="Copy mcp.json"/);
  assert.match(docs, /aria-label="Copy shell"/);
  assert.match(docs, /Select and copy/);
  assert.match(docs, /if \(!navigator\.clipboard/);
});

test("dashboard capability bars stay empty at 0 providers and keep address selection across sibling updates", () => {
  const css = read("node/src/dashboard/style.css");
  assert.match(css, /\.bar i \{[^}]*min-width:0/);
  assert.match(css, /\.bar i\.has-providers \{ min-width:2px; \}/);
  assert.match(css, /forced-colors:\s*active/);
  const app = read("node/src/dashboard/app.js");
  assert.match(app, /n > 0 \? "has-providers"/);
  assert.match(app, /appliedSeq = n; \/\/ a newer failed poll/);

  const nodes = {};
  const make = () => {
    const kids = [];
    return {
      dataset: {}, style: {}, textContent: "", className: "",
      children: kids,
      append(...xs) { kids.push(...xs); },
      replaceChildren(...xs) { kids.length = 0; kids.push(...xs); },
      querySelectorAll(sel) { return kids.filter((c) => c.tag === sel); },
    };
  };
  const document = {
    getElementById: (id) => (nodes[id] ??= Object.assign(make(), { id })),
    createElement: (tag) => Object.assign(make(), { tag }),
  };
  const render = app.slice(0, app.indexOf("let pollSeq"));
  const ctx = { document, Node: function Node() {} };
  vm.runInNewContext(render + "\nthis.render = render; this.dl = dl;", ctx);
  const node = document.getElementById("node");
  ctx.dl("node", [["uptime", "1m 1s"], ["share these addresses", "address-A\naddress-B"]]);
  const addr = node.querySelectorAll("dd")[1];
  ctx.dl("node", [["uptime", "1m 4s"], ["share these addresses", "address-A\naddress-B"]]);
  assert.equal(node.querySelectorAll("dd")[1], addr);
  assert.equal(addr.textContent, "address-A\naddress-B");
});

test("model catalog keeps explicit audio ids, parses 360M, and offers the 21st LoRA", () => {
  const [a, b] = ["lab/whisper-base", "lab-whisper-base"];
  const audio = modelCatalog({ whisper: { ok: true, models: [a, b] } });
  assert.equal(pickModel(audio, "transcribe_audio", { model: a }, {}, { audio: b })?.id, a);
  assert.equal(paramsB("SmolLM2-360M-Instruct"), 0.36);
  assert.equal(modelCatalog({ lmstudio: { ok: true, models: ["SmolLM2-360M-Instruct"] } }).llm[0].paramsB, 0.36);
  const all = Array.from({ length: 21 }, (_, i) => "ink" + i + ".safetensors");
  const cat = modelCatalog({ comfyui: { ok: true, features: ["txt2img"], models: ["sdxl_base_1.0.safetensors"], loras: all } });
  assert.equal(cat.image[0].loras.length, 21);
  assert.equal(pickModel(cat, "generate_image", { model: "sdxl_base_1.0.safetensors" }, { lora: "ink20.safetensors" })?.id, "sdxl_base_1.0.safetensors");
});

test("models online uses the variant peer ask, and market_quote counts only eligible asks", async () => {
  const node = { services: {}, getPeers: () => ["A", "B"], getConnections: () => [] };
  const d = new StarterNode({ p2p: { node, gossipLog: [], addrs: () => [] } });
  d.ratings = [];
  const ts = Date.now();
  d.offers.set("B", { peerId: "B", ts, capabilities: ["/cod/llm"], models: { llm: [{ id: "cedar", contextLength: 32768 }] } });
  d.offers.set("A", { peerId: "A", ts, capabilities: ["/cod/llm"], models: { llm: [{ id: "cedar", contextLength: 4096 }] } });
  d.book.asks.set("B", { ts, ratios: { llm_chat: 1.75 }, models: { llm_chat: ["cedar"] } });
  d.book.asks.set("A", { ts, ratios: { llm_chat: 1 }, models: { llm_chat: ["cedar"] } });
  const rows = (await d.state()).modelsOnline.filter((m) => m.id === "cedar");
  assert.equal(rows.find((r) => r.contextLength === 32768).bestAskRatio, 1.75);
  assert.equal(rows.find((r) => r.contextLength === 4096).bestAskRatio, 1);

  const book = new MarketBook({ pricing: loadPricing(), chainId: 8453 });
  book.asks.set("one", { ts: Date.now(), trusted: false, ratios: { llm_chat: 1, "llm_chat@beta": 2 }, models: { llm_chat: ["beta"] } });
  const q = book.quote("llm_chat", { messages: [{ role: "user", content: "Hello" }], max_tokens: 1000 }, { trustedOnly: true, model: "beta" });
  assert.equal(q.providersAsking, 0);
  assert.equal(q.bestAskUsd, null);
});

test("batch default cap uses want.model, paidFrom lists paid jobs only, retries count redos", async () => {
  const seen = [];
  const buyer = {
    wallet: { authorizeSpend() {} },
    prefs: { get: () => ({ minStars: null, strict: false, blocklist: [] }) },
    book: { quote: (tool, args, o) => { seen.push(o); return { suggestedUsd: o && o.model === "beta" ? 0.0018 : 0.0009 }; } },
    async runJob(tool, args, o) { return { status: "unfilled", reason: "no usable offer" }; },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-batch-"));
  const runner = new BatchRunner({ buyer, dir, retryDelayMs: 1 });
  const id = runner.start({ budget_usd: 1, max_retries: 0, pieces: [{ tool: "llm_chat", args: { messages: [{ role: "user", content: "Hi" }] }, want: { model: "beta" } }] }).batchId;
  await runner.wait(id, 2500);
  assert.equal(seen[0].model, "beta");
  const piece = runner.get(id, { piece: 0 });
  assert.equal(piece.detail.slots[0].retries, 0);

  const recId = "b" + "a".repeat(16);
  const rec = { batchId: recId, createdAt: 1, status: "done", strikes: {}, events: [], spec: { budgetUsd: 1, maxPerPieceUsd: 1 },
    pieces: [{ index: 0, tool: "llm_chat", args: {}, status: "done", replicate: 2, result: null, slots: [
      { r: 0, attempts: [{ wallet: "w1", jobId: "j1", priceUsd: 0.5, state: "paid" }] },
      { r: 1, attempts: [{ wallet: "w2", jobId: "j2", priceUsd: 0.5, state: "committed" }] },
    ] }] };
  runner.live.set(recId, { rec });
  assert.deepEqual(runner.get(recId).pieces[0].paidFrom.map((x) => x.jobId), ["j1"]);
});

test("clamped onboarding asks omit the unused markdown, labels keep emoji, pullChunks honours maxFailures", async () => {
  const book = { stats: (t) => ({ [t]: { medianFillRatio: 0.1, fills24h: 5, bestAskRatio: 0.15 } }) };
  const ask = proposeAsks(book, ["run_cpu_task"], { markdown: 0.95, floor: 0.5 }).run_cpu_task;
  assert.equal(ask.askRatio, 0.5);
  assert.equal(ask.basis, "median fill 0.1x over 5 fill(s); clamped to the owner floor 0.5x");
  const label = cleanLabel("A" + "😀".repeat(64), 64);
  assert.equal([...label].length, 64);
  assert.equal(label.includes("\uFFFD"), false);
  let calls = 0;
  await assert.rejects(pullChunks(async () => { calls++; throw new Error("reset"); }, 4, { maxFailures: 1, backoffMs: 0 }), /reset/);
  assert.equal(calls, 1);
});

test("gasless buyer with ETH approves the escrow before createJob can fall back to self-pay", async () => {
  const mk = (eth) => {
    const b = Object.create(Buyer.prototype);
    const order = [];
    const qProv = "0x" + "aa".repeat(20);
    const specHash = "0x" + "11".repeat(32);
    Object.assign(b, {
      log() {}, jobs: new Map(),
      signer: { address: "0x" + "bb".repeat(20) },
      chain: {
        send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }),
        getBalance: async () => eth,
      },
      cfg: { escrow: "0x" + "22".repeat(20), chainId: 8453 },
      c: { escrow: { interface: { parseLog: (l) => l.parsed } } },
      wallet: { reserveSpend: () => ({ commit() {}, cancel() {} }), ensureAllowance: async () => { order.push("approve"); } },
      reserveCapacity: async () => {},
      assertFunds: async (_amount, _what, opts) => { if (opts && opts.allowance) order.push("allowance-check"); },
      gas: {
        gasless: async () => true,
        maxRelayFee: 0n,
        createJob: async () => {
          order.push("createJob");
          if (eth > 0n && !order.includes("approve")) throw new Error("transferFrom failed: allowance $0");
          return { hash: "0xtx", logs: [{ parsed: { name: "JobCreated", args: { id: 3n, amount: 10000n, provider: qProv, specHash } } }] };
        },
      },
      p2p: { request: async () => ({}) },
      deliver: async () => ({ status: "Released" }),
      relayFeeMax: async () => 0n,
    });
    return { b, order, qProv, specHash };
  };
  const funded = mk(ethers.parseEther("0.000013"));
  await funded.b.payAndRun(
    { peerId: "12D3KooWx", addrs: [], wallet: funded.qProv },
    { tool: "run_cpu_task", args: {}, priceUsd: 0.01, wallet: funded.qProv, specHash: funded.specHash, requireEncryption: false },
    { disputable: false },
  );
  assert.deepEqual(funded.order, ["approve", "allowance-check", "createJob"]);

  const empty = mk(0n);
  await empty.b.payAndRun(
    { peerId: "12D3KooWx", addrs: [], wallet: empty.qProv },
    { tool: "run_cpu_task", args: {}, priceUsd: 0.01, wallet: empty.qProv, specHash: empty.specHash, requireEncryption: false },
    { disputable: false },
  );
  assert.deepEqual(empty.order, ["createJob"]);
});

test("GasRouter.createJob falls back to self-pay when the relayer fails and the wallet still has ETH", async () => {
  const logs = [];
  const signer = { address: "0x" + "bb".repeat(20), signTypedData: async () => "0x" + "11".repeat(65) };
  const g = new GasRouter({
    chain: { getBalance: async () => ethers.parseEther("0.000013"), send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }) },
    cfg: CFG, signer, p2p: { findProviders: async () => [] }, minEth: "0.00005", log: (m) => logs.push(m),
  });
  assert.equal(await g.gasless(), true);
  g.permit = async () => ({ value: "10000", deadline: 1, v: 27, r: "0x" + "11".repeat(32), s: "0x" + "22".repeat(32) });
  g.relay = async () => { throw Object.assign(new Error("no relayer"), { code: "no_gas" }); };
  let selfPaid = null;
  g.c = { escrow: { createJob: async (...args) => { selfPaid = args; return { wait: async () => ({ logs: [] }), hash: "0xself" }; } } };
  g.direct = async (tx) => { const t = await tx; return { hash: t.hash, relayed: false, logs: [] }; };
  const rc = await g.createJob({ provider: "0x" + "aa".repeat(20), amount: 10000n, deadline: Math.floor(Date.now() / 1000) + 600, specHash: "0x" + "11".repeat(32), capBit: 1, requireDisputable: false, maxRelayFee: 0n });
  assert.equal(rc.relayed, false);
  assert.ok(selfPaid);
  assert.match(logs.join("\n"), /sending it with this wallet's own ETH/);

  g.chain.getBalance = async () => 0n;
  await assert.rejects(g.createJob({ provider: "0x" + "aa".repeat(20), amount: 10000n, deadline: Math.floor(Date.now() / 1000) + 600, specHash: "0x" + "11".repeat(32), capBit: 1 }), /no relayer/);
});

test("release versions render as semver, docs match the live tree, wizard uses consent", () => {
  assert.equal(formatReleaseVersion(203), "0.2.3");
  assert.equal(formatReleaseVersion(204), "0.2.4");
  assert.equal(formatReleaseVersion("0.2.3"), "0.2.3");
  assert.match(read("docs/distribution.md"), /io\.github\.Pinchloaf\/compute-on-demand/);
  assert.doesNotMatch(read("docs/distribution.md"), /no LICENSE file/);
  assert.match(read("docs/gpu-provider.md"), /node\/scripts\/launch\/e2e-buyer\.mjs/);
  assert.match(read("docs/relay-vps.md"), /COD_RELAY_DATA_MB` = 1024 MB/);
  assert.match(read("README.md"), /compute-on-demand-0\.2\.3-win-x64-mainnet\.zip/);
  const html = read("node/src/easy/ui/wizard.html");
  assert.match(html, /S\.consent\.idleOnly/);
  assert.match(html, /D\.configured && S && S\.consent/);
  assert.match(html, /--acc:#2357b2/);
  assert.match(html, /heading\.focus/);
});
