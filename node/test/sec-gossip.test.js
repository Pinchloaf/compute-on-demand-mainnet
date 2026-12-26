// R1-4 (security hardening 2026-12-05): invalid gossip must not be forwarded mesh-wide. Three real libp2p nodes in a line
// A - B - C (A and C not connected). A publishes app-invalid messages on the market topic; C must not receive them, and
// B must reject (penalise) A. A valid signed message still reaches C.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { createCodNode, TOPICS, PROTO, gossipRateLimiter } from "../src/p2p.js";
import { MarketBook } from "../src/market.js";
import { loadPricing } from "../src/shared.js";
import { signOffer } from "../src/sig.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }

test("R1-4 gossip: unsigned / oversized / malformed market messages are rejected at the first hop, valid ones propagate", { timeout: 90000 }, async () => {
  const mk = () => createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const [a, b, c] = await Promise.all([mk(), mk(), mk()]);
  try {
    const got = [];
    for (const n of [a, b, c]) n.subscribe(TOPICS.market, (m) => { if (n === c) got.push(m); });
    await a.node.dial(b.node.getMultiaddrs()[0]);
    await c.node.dial(b.node.getMultiaddrs()[0]);
    assert.ok(await until(() => a.node.services.pubsub.getMeshPeers(TOPICS.market).length > 0 && c.node.services.pubsub.getMeshPeers(TOPICS.market).length > 0, 20000), "mesh formed");
    const w = ethers.Wallet.createRandom();
    const ps = a.node.services.pubsub;
    const enc = (o) => new TextEncoder().encode(typeof o === "string" ? o : JSON.stringify(o));
    await ps.publish(TOPICS.market, enc("not json at all")).catch(() => {});
    await ps.publish(TOPICS.market, enc({ kind: "bid", bidId: "bx", wallet: w.address, peerId: a.peerId, chainId: 31337, walletSig: "0x00" })).catch(() => {});
    await ps.publish(TOPICS.market, enc({ kind: "ask", pad: "x".repeat(600 * 1024) })).catch(() => {});
    const forged = await signOffer(w, { v: 1, kind: "ask", peerId: c.peerId, wallet: w.address, chainId: 31337, ratios: {}, ts: Date.now() }); // claims to come from C's peer id
    await ps.publish(TOPICS.market, enc(forged)).catch(() => {});
    await sleep(2500);
    assert.equal(got.length, 0, `EXPLOIT: ${got.length} invalid gossip message(s) from A were forwarded by B to C (no topic validator)`);
    const good = await signOffer(w, { v: 1, kind: "ask", peerId: a.peerId, wallet: w.address, chainId: 31337, ratios: {}, ts: Date.now() });
    await ps.publish(TOPICS.market, enc(good));
    assert.ok(await until(() => got.length === 1, 10000), "a valid signed message still reaches C");
    const score = b.node.services.pubsub.getScore ? b.node.services.pubsub.getScore(a.peerId) : null;
    if (score != null) assert.ok(score < 0, "B penalised A for the invalid messages (score " + score + ")");
  } finally {
    await Promise.all([a.stop(), b.stop(), c.stop()]);
  }
});

test("R2-3 inbound streams: one free identity cannot make a node buffer 32 x 4 MiB requests per protocol (memory DoS)", { timeout: 30000 }, async () => {
  const os = await import("node:os"), path = await import("node:path");
  const mk = (n) => createCodNode({ home: path.join(os.tmpdir(), `sec-r23-${n}-${Date.now()}`), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const v = await mk("v"), a = await mk("a");
  let handled = 0;
  await v.handle(PROTO.job, async () => { handled++; return { ok: true }; });
  try {
    await a.node.dial(v.node.getMultiaddrs()[0]);
    const streams = [];
    for (let i = 0; i < 24; i++) {
      const st = await a.node.dialProtocol(v.node.peerId, PROTO.job).catch(() => null);
      if (!st) continue;
      try {
        st.send(Uint8Array.from([0xff, 0xff, 0xff, 0x01])); // announce a 4 MiB message, then stall (slowloris)
        st.send(new Uint8Array(1024));
      } catch {} // a refused stream is reset at once
      streams.push(st);
    }
    await new Promise((r) => setTimeout(r, 1500));
    const reading = v.limits?.readAll ?? 24;
    assert.ok(reading <= 8, `EXPLOIT: ${reading} stalled 4 MiB requests from one peer are buffered at once`);
    // the node still serves an honest peer
    const b = await mk("b");
    try {
      const res = await b.request(v.node.peerId.toString(), PROTO.job, { hello: 1 }, { addrs: v.node.getMultiaddrs().map(String), timeoutMs: 8000 }).catch((e) => ({ error: e.message }));
      assert.ok(res.ok, "an honest peer is still served: " + JSON.stringify(res));
    } finally { await b.stop(); }
  } finally { await a.stop(); await v.stop(); }
});

test("R4-1 DHT: PUT_VALUE records under /constructor/, /toString/, /pk/ ... are not stored (CVE-2026-144572 disk exhaustion)", { timeout: 30000 }, async () => {
  const os = await import("node:os"), path = await import("node:path"), fs = await import("node:fs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sec-r41-v-"));
  const v = await createCodNode({ home, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const a = await createCodNode({ home: fs.mkdtempSync(path.join(os.tmpdir(), "sec-r41-a-")), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: v.node.getMultiaddrs().map(String) });
  try {
    await a.node.dial(v.node.getMultiaddrs()[0]);
    await new Promise((r) => setTimeout(r, 1500));
    const du = () => { let n = 0; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : (n += fs.statSync(path.join(d, f.name)).size); }; walk(path.join(home, "peerstore")); return n; };
    const before = du();
    const enc = new TextEncoder();
    for (const ns of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "pk"]) {
      for (let i = 0; i < 3; i++) {
        try { for await (const _ of a.node.services.dht.put(enc.encode(`/${ns}/${i}-${Date.now()}`), new Uint8Array(32 * 1024))) {} } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 800));
    const grown = du() - before;
    assert.ok(grown < 32 * 1024, `EXPLOIT: a remote peer stored ${grown} bytes of unvalidated DHT records on our disk`);
  } finally { await a.stop(); await v.stop(); }
});

test("R5-1 persisted peer store is bounded: churned free peer ids cannot fill the disk", { timeout: 30000 }, async () => {
  const os = await import("node:os"), path = await import("node:path"), fs = await import("node:fs");
  const { generateKeyPair } = await import("@libp2p/crypto/keys");
  const { peerIdFromPrivateKey } = await import("@libp2p/peer-id");
  const { multiaddr } = await import("@multiformats/multiaddr");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sec-r51-"));
  const keepId = peerIdFromPrivateKey(await generateKeyPair("Ed25519"));
  const v = await createCodNode({ home, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: [`/ip4/198.51.100.1/tcp/4001/p2p/${keepId}`] });
  try {
    for (let i = 0; i < 60; i++) {
      const id = peerIdFromPrivateKey(await generateKeyPair("Ed25519"));
      await v.node.peerStore.merge(id, { multiaddrs: [multiaddr(`/ip4/203.0.113.${i % 250}/tcp/4001`)], protocols: [PROTO.job] });
    }
    await v.node.peerStore.merge(keepId, { multiaddrs: [multiaddr("/ip4/198.51.100.1/tcp/4001")] });
    assert.ok(typeof v.prunePeerStore === "function", "EXPLOIT: no peer-store bound (61 churned peers stay on disk for 14 days)");
    await v.prunePeerStore({ max: 30, keep: 20 });
    const left = await v.node.peerStore.all();
    assert.ok(left.length <= 20, `peer store still holds ${left.length}`);
    assert.ok(left.some((p) => p.id.equals(keepId)), "configured bootstrap peers are kept");
  } finally { await v.stop(); }
});

test("R6-1 DHT provider records other peers push are kept in bounded memory, not as files on our disk", { timeout: 30000 }, async () => {
  const os = await import("node:os"), path = await import("node:path"), fs = await import("node:fs");
  const { CID } = await import("multiformats/cid");
  const { sha256 } = await import("multiformats/hashes/sha2");
  const raw = await import("multiformats/codecs/raw");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sec-r61-v-"));
  const v = await createCodNode({ home, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const a = await createCodNode({ home: fs.mkdtempSync(path.join(os.tmpdir(), "sec-r61-a-")), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: v.node.getMultiaddrs().map(String) });
  try {
    await a.node.dial(v.node.getMultiaddrs()[0]);
    await new Promise((r) => setTimeout(r, 1500));
    const files = () => { let f = 0; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : f++; }; walk(path.join(home, "peerstore")); return f; };
    const f0 = files();
    const cids = [];
    for (let i = 0; i < 40; i++) {
      const cid = CID.create(1, raw.code, await sha256.digest(new TextEncoder().encode("r61-" + i + Date.now())));
      cids.push(cid);
      try { for await (const _ of a.node.services.dht.provide(cid)) {} } catch {}
    }
    await new Promise((r) => setTimeout(r, 800));
    const grown = files() - f0;
    assert.ok(grown < 10, `EXPLOIT: ${grown} provider-record files written to our disk by a remote peer`);
    // the records still work (served from memory)
    let have = 0;
    for await (const _ of v.node.services.dht.findProviders(cids[1], { signal: AbortSignal.timeout(3000) })) { have++; break; }
    assert.ok(have >= 1, "provider records pushed to us are still answered");
  } finally { await a.stop(); await v.stop(); }
});

// R8-1: valid signed gossip had no rate limit and the market book kept every bid 24 h with no count limit.
test("R8-1 gossip flood: one author's valid bids are rate-limited at the first hop and the book is bounded", { timeout: 90000 }, async () => {
  const mk = () => createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  const [a, b, c] = await Promise.all([mk(), mk(), mk()]);
  try {
    let got = 0;
    for (const n of [a, b, c]) n.subscribe(TOPICS.market, () => { if (n === c) got++; });
    await a.node.dial(b.node.getMultiaddrs()[0]);
    await c.node.dial(b.node.getMultiaddrs()[0]);
    assert.ok(await until(() => a.node.services.pubsub.getMeshPeers(TOPICS.market).length > 0 && c.node.services.pubsub.getMeshPeers(TOPICS.market).length > 0, 20000), "mesh formed");
    const w = ethers.Wallet.createRandom();
    const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
    for (let i = 0; i < 200; i++) {
      const bid = await signOffer(w, { v: 1, kind: "bid", bidId: "flood" + i, peerId: a.peerId, wallet: w.address, chainId: 31337, tool: "run_cpu_task", price: { task: "sha256" }, maxPriceUsd: 1, trustedOnly: false, addrs: [], expiresAt: Date.now() + 60e3, ts: Date.now() });
      await a.node.services.pubsub.publish(TOPICS.market, enc(bid)).catch(() => {});
    }
    await sleep(3000);
    assert.ok(got > 0, "valid bids still propagate");
    assert.ok(got <= 80, `EXPLOIT: ${got} of 200 valid bids published by one free key in a burst reached the far node (no gossip rate limit)`);
  } finally {
    await Promise.all([a.stop(), b.stop(), c.stop()]);
  }
  const lim = gossipRateLimiter({ self: "me" });
  let ok = 0, self = 0;
  for (let i = 0; i < 1000; i++) { if (lim("src" + (i % 50), "author1")) ok++; if (lim("x", "me")) self++; }
  assert.ok(ok <= 62, `EXPLOIT: ${ok} messages of one author accepted in a burst`);
  assert.equal(self, 1000, "our own messages are never limited");
  const book = new MarketBook({ pricing: loadPricing(), chainId: 31337 });
  book.maxBids = 50;
  for (let i = 0; i < 120; i++) {
    const bid = await signOffer(w2, { v: 1, kind: "bid", bidId: "bk" + i, peerId: "p" + i, wallet: w2.address, chainId: 31337, tool: "run_cpu_task", price: { task: "sha256" }, maxPriceUsd: 1, trustedOnly: false, addrs: [], expiresAt: Date.now() + 60e3, ts: Date.now() });
    book.ingest(bid, null);
  }
  assert.ok(book.bids.size <= 50, `EXPLOIT: the market book kept ${book.bids.size} bids (no count limit)`);
  assert.ok(book.bids.has("bk119"), "the newest bid is kept");
});
const w2 = ethers.Wallet.createRandom();

// R8-2: every gossiped fill made the node look the escrow up on chain, with no rate limit.
test("R8-2 fake fills: on-chain fill verification is rate-limited", async () => {
  let calls = 0;
  const book = new MarketBook({ pricing: loadPricing(), chainId: 31337, verifyFill: async () => { calls++; return null; } });
  for (let i = 0; i < 200; i++) {
    const f = await signOffer(w2, { v: 1, kind: "fill", bidId: "fb" + i, peerId: "pf", wallet: w2.address, provider: w2.address, chainId: 31337, tool: "run_cpu_task", price: { task: "sha256" }, priceUsd: 0.01, jobId: String(1000 + i), ts: Date.now() });
    book.ingest(f, null);
  }
  await sleep(50);
  assert.ok(calls <= 35, `EXPLOIT: ${calls} on-chain lookups for 200 fake gossiped fills`);
});

// R9-1: the starter kept every signed offer/avail (avail was never pruned) and every looked-up peer id, with no limit.
test("R9-1 starter: offers / avail / peerInfo maps are bounded", async () => {
  const { StarterNode } = await import("../src/starter.js");
  const subs = {};
  const fakeP2p = { subscribe: (t, fn) => (subs[t] = fn), handle: async () => {}, provide: async () => {}, node: { getPeers: () => [], getConnections: () => [] } };
  const s = new StarterNode({ p2p: fakeP2p, pricing: loadPricing() });
  s.maxPeers = 20;
  await s.start();
  try {
    for (let i = 0; i < 60; i++) {
      const w = ethers.Wallet.createRandom();
      const pid = "12D3KooWsybil" + i;
      subs[TOPICS.avail](await signOffer(w, { v: 1, kind: "avail", peerId: pid, wallet: w.address, busyJobs: 0, ts: Date.now() }), pid);
      subs[TOPICS.offers](await signOffer(w, { v: 1, kind: "offer", peerId: pid, wallet: w.address, capabilities: [], ts: Date.now() }), pid);
      await s.lookupPeer(pid);
    }
    assert.ok(s.avail.size <= 20 && s.offers.size <= 20 && s.peerInfo.size <= 20, `EXPLOIT: starter kept avail ${s.avail.size}, offers ${s.offers.size}, peerInfo ${s.peerInfo.size} entries for 60 throwaway peers`);
  } finally {
    await s.stop();
  }
});
