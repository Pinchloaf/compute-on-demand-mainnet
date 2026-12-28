// Regression tests for Issue #8 tester reports: mrbuho-O (BUG-006, BUG-007), chenyiheng162-byte (BUG-008),
// oppo2357 (BUG-009), VC9Cool (BUG-010).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { createCodNode, TOPICS } from "../src/p2p.js";
import { StarterNode } from "../src/starter.js";
import { Buyer } from "../src/buyer.js";
import { AgentWallet } from "../src/wallet.js";
import { signOffer } from "../src/sig.js";
import { paramsB, unmet, modelCatalog, paramsFromSize } from "../src/models.js";
import { tools, offerStatus } from "../src/mcp.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-mrbuho-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHAIN = JSON.parse(fs.readFileSync(new URL("../../networks/base/chain.json", import.meta.url), "utf8"));

// ---------------------------------------------------------------- BUG-006
function fakeRt({ peers, offers = [], firstPeerAgoMs = 1000 }) {
  const now = Date.now();
  const p2p = { peerId: "12D3KooWself", addrs: () => [], startedAt: now - 60000, firstPeerAt: peers ? now - firstPeerAgoMs : null, node: { getPeers: () => Array(peers).fill("p") } };
  const buyer = {
    offers: new Map(offers.map((o) => [o.peerId, o])), offerUpdates: offers.length, p2p, snapshot: false,
    discover: async () => [], marketStats: async () => ({ run_cpu_task: { providersAsking: 0 } }),
    marketQuote: () => ({ basis: "reference list price (no market data yet)", providersAsking: 0, medianFillRatio: null }),
    loadState: () => ({ loadStatus: "checking" }),
  };
  return { p2p: async () => p2p, buyer: async () => buyer };
}

test("BUG-006: connected with no offers yet says 'Connected, waiting for the first offer'", async () => {
  const t = tools(fakeRt({ peers: 1, firstPeerAgoMs: 2000 }));
  const by = (n) => t.find((x) => x.name === n);
  const ns = await by("network_status").run({});
  assert.equal(ns.connecting, undefined);
  assert.equal(ns.waitingForOffers, true);
  assert.match(ns.hint, /^Connected, waiting for the first offer/);
  assert.equal(ns.distinctPublishers, 0);
  const d = await by("discover_providers").run({ capability: "/cod/cpu" });
  assert.equal(d.waitingForOffers, true);
  assert.deepEqual(d.providers, []);
  assert.equal((await by("market_stats").run({ tool: "run_cpu_task" })).waitingForOffers, true);
  assert.equal((await by("market_quote").run({ tool: "run_cpu_task", args: { task: "sha256", input: "hi" } })).waitingForOffers, true);
});

test("BUG-006: after 15 s connected with still 0 offers says 'No offers seen in 15s (still listening)'", async () => {
  const ns = await tools(fakeRt({ peers: 1, firstPeerAgoMs: 16000 })).find((x) => x.name === "network_status").run({});
  assert.equal(ns.waitingForOffers, true);
  assert.equal(ns.noOffersSeen, true);
  assert.match(ns.hint, /^No offers seen in 15s \(still listening\)/);
});

test("BUG-006: once offers arrive the waiting hint goes away; distinct publishers counted separately from updates", async () => {
  const rt = fakeRt({ peers: 2, offers: [{ peerId: "A", wallet: "0x1", name: "a", tools: [] }, { peerId: "B", wallet: "0x2", name: "b", tools: [] }], firstPeerAgoMs: 30000 });
  (await rt.buyer()).offerUpdates = 7;
  const ns = await tools(rt).find((x) => x.name === "network_status").run({});
  assert.equal(ns.waitingForOffers, undefined);
  assert.equal(ns.hint, undefined);
  assert.equal(ns.distinctPublishers, 2);
  assert.equal(ns.offerUpdates, 7);
  assert.equal(ns.offers.length, 2);
  // 0 peers keeps the existing connecting hint
  const s0 = offerStatus({ node: { getPeers: () => [] } }, { offers: new Map() });
  assert.equal(s0.connecting, true);
});

test("BUG-006: dashboard reports distinctPublishers, offerUpdates and the offers status", async () => {
  const p = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const s = await new StarterNode({ p2p: p, chain: null, cfg: null }).start();
  try {
    const st = await s.state();
    assert.equal(st.distinctPublishers, 0);
    assert.equal(st.offerUpdates, 0);
    assert.equal(typeof st.offersStatus, "string");
  } finally { await s.stop(); await p.stop(); }
});

// ---------------------------------------------------------------- BUG-007
function runChild(script, args = [], timeoutMs = 20000) {
  return new Promise((resolve) => {
    const f = path.join(tmp(), "child.mjs");
    fs.writeFileSync(f, script);
    const t0 = Date.now();
    const c = spawn(process.execPath, [f, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    const killer = setTimeout(() => { c.kill("SIGKILL"); }, timeoutMs);
    c.on("exit", (code, signal) => { clearTimeout(killer); resolve({ code, signal, out, ms: Date.now() - t0 }); });
  });
}
const P2P = new URL("../src/p2p.js", import.meta.url).href;

test("BUG-007: process exits on its own after CodNode.stop() while waitForTopicPeers is still polling", { timeout: 60000 }, async () => {
  const relay = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0/ws"], mdns: false, lan: true, relay: true });
  try {
    const addr = relay.addrs().find((a) => a.includes("/ws/"));
    const r = await runChild(`
      import { createCodNode, TOPICS } from ${JSON.stringify(P2P)};
      const node = await createCodNode({ listen: [], mdns: false, bootstrap: [process.argv[2]] });
      node.subscribe(TOPICS.offers, () => {});
      const waiting = node.waitForTopicPeers(TOPICS.offers, 15000); // not finished when stop() is called
      await new Promise((r) => setTimeout(r, 1500));
      const t = Date.now();
      await node.stop();
      console.log("stopped " + (Date.now() - t));
      await waiting;
      console.log("wait returned");
    `, [addr]);
    assert.equal(r.signal, null, "child had to be killed: " + r.out);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /wait returned/);
    assert.ok(r.ms < 12000, "exited promptly, took " + r.ms + " ms: " + r.out);
  } finally { await relay.stop(); }
});

test("BUG-007: process exits on its own after stop() right after start (dial still in flight) and after a normal session", { timeout: 60000 }, async () => {
  const relay = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0/ws"], mdns: false, lan: true, relay: true });
  try {
    const addr = relay.addrs().find((a) => a.includes("/ws/"));
    for (const delay of [0, 3000]) {
      const t0 = Date.now();
      const r = await runChild(`
        import { createCodNode, TOPICS } from ${JSON.stringify(P2P)};
        const node = await createCodNode({ listen: [], mdns: false, bootstrap: [process.argv[2]] });
        node.subscribe(TOPICS.offers, () => {});
        if (Number(process.argv[3]) > 0) { await node.waitForTopicPeers(TOPICS.offers, 5000); await new Promise((r) => setTimeout(r, Number(process.argv[3]))); }
        await node.stop();
        console.log("stopped");
      `, [addr, String(delay)]);
      assert.equal(r.signal, null, "child had to be killed: " + r.out);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /stopped/);
      assert.ok(Date.now() - t0 < 20000, "delay=" + delay + " took too long: " + r.out);
    }
  } finally { await relay.stop(); }
});

// ---------------------------------------------------------------- BUG-008
test("BUG-008: paramsB parses Ollama ids with ':' tags and keeps version dots out of the size", () => {
  assert.equal(paramsB("qwen2.5:0.5b"), 0.5);
  assert.equal(paramsB("qwen3:0.6b"), 0.6);
  assert.equal(paramsB("qwen3:1.7b"), 1.7);
  assert.equal(paramsB("llama3.2:1b"), 1);
  assert.equal(paramsB("qwen2.5:7b"), 7);
  // unchanged for the existing id styles
  assert.equal(paramsB("qwen2.5-7b-instruct"), 7);
  assert.equal(paramsB("llama-3.2-1b-instruct"), 1);
  assert.equal(paramsB("mixtral-8x7b-instruct"), 56);
  const m = (id) => ({ id, paramsB: paramsB(id) });
  assert.match(unmet(m("qwen2.5:0.5b"), { minParamsB: 4 }), /params 0\.5B < 4B/);
  assert.match(unmet(m("qwen3:1.7b"), { minParamsB: 4 }), /params 1\.7B < 4B/);
  assert.equal(unmet(m("qwen2.5:7b"), { minParamsB: 4 }), null);
  assert.equal(unmet(m("llama3.2:1b"), { minParamsB: 4 }) != null, true);
  // Ollama /api/tags details.parameter_size is preferred when the probe supplies it
  assert.equal(paramsFromSize("1.7B"), 1.7);
  const cat = modelCatalog({ lmstudio: { ok: true, models: ["qwen2.5:0.5b", "custom:latest"], details: { "custom:latest": { parameterSize: "3.8B" } } } }, {});
  assert.deepEqual(cat.llm.map((x) => x.paramsB), [0.5, 3.8]);
});

// ---------------------------------------------------------------- BUG-009 / BUG-010 helpers
async function buyerFixture() {
  const home = tmp();
  const wallet = new AgentWallet({ home, env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  await wallet.create({ ownerPassphrase: "buyer-owner-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400" });
  const p2p = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const handlers = [];
  const orig = p2p.subscribe.bind(p2p);
  p2p.subscribe = (t, h) => { handlers.push(h); return orig(t, h); };
  const buyer = new Buyer({ p2p, wallet, chain: null, cfg: CHAIN, snapshot: false });
  await buyer.start();
  const deliver = (msg, from) => { for (const h of handlers) h(msg, from); };
  return { buyer, p2p, deliver, close: async () => { await p2p.stop(); } };
}

test("BUG-009: a replayed older offer snapshot does not resurrect a removed model", async () => {
  const f = await buyerFixture();
  try {
    const w = ethers.Wallet.createRandom();
    const peerId = "12D3KooWProviderA";
    const mk = async (ts, ids) => ({ ...(await signOffer(w, { v: 1, kind: "offer", peerId, wallet: w.address, chainId: CHAIN.chainId, name: "p", ts, capabilities: [], tools: ["llm_chat"], models: { llm: ids.map((id) => ({ id })) }, prices: {} })) });
    const ids = () => (f.buyer.offers.get(peerId)?.models?.llm || []).map((m) => m.id);
    const base = Date.now();
    f.deliver(await mk(base + 500, ["A", "B"]), peerId);
    assert.deepEqual(ids(), ["A", "B"]);
    f.deliver(await mk(base + 1000, ["B"]), peerId);
    assert.deepEqual(ids(), ["B"]);
    f.deliver(await mk(base + 500, ["A", "B"]), peerId); // older snapshot replayed
    assert.deepEqual(ids(), ["B"], "strictly older offer ignored");
    f.deliver(await mk(base + 1500, ["B"]), peerId);
    assert.deepEqual(ids(), ["B"]);
    assert.equal(f.buyer.offers.get(peerId).ts, base + 1500);
  } finally { await f.close(); }
});

test("BUG-010: availability goes checking -> live (zero load) -> stale/last_seen", async () => {
  const f = await buyerFixture();
  try {
    const w = ethers.Wallet.createRandom();
    const peerId = "12D3KooWProviderB";
    const now = Date.now();
    f.deliver(await signOffer(w, { v: 1, kind: "offer", peerId, wallet: w.address, chainId: CHAIN.chainId, name: "p", ts: now, capabilities: [], tools: [], models: {}, prices: {} }), peerId);
    let st = f.buyer.loadState(peerId);
    assert.equal(st.loadStatus, "checking");
    assert.equal(st.busyJobs, null);
    f.deliver(await signOffer(w, { v: 1, kind: "avail", peerId, wallet: w.address, chainId: CHAIN.chainId, ts: now + 18, busyJobs: 0, sessions: 0 }), peerId);
    st = f.buyer.loadState(peerId);
    assert.equal(st.loadStatus, "live");
    assert.equal(st.busyJobs, 0);
    assert.equal(typeof st.loadAgeMs, "number");
    assert.ok(st.loadUpdatedAt);
    // provider disconnected: its last reading (0) is only "last seen", not a live zero load
    f.buyer.lostPeers.add(peerId);
    st = f.buyer.loadState(peerId);
    assert.equal(st.loadStatus, "stale");
    assert.match(st.loadNote, /last_seen/);
    assert.equal(st.busyJobs, null);
    assert.equal(st.lastSeenBusyJobs, 0);
    // old reading while still "connected" is stale too
    f.buyer.lostPeers.delete(peerId);
    const later = f.buyer.loadState(peerId, Date.now() + 60000);
    assert.equal(later.loadStatus, "stale");
  } finally { await f.close(); }
});
