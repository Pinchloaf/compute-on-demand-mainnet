// Robustness fixes found by the rt8 leak tests (2026-12-05): requests that time out must not leak streams,
// and a buyer must dial a provider again after the connection is lost.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCodNode, PROTO } from "../src/p2p.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }
const mk = (o = {}) => createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
const jobStreams = (n) => n.node.getConnections().flatMap((c) => c.streams.filter((s) => s.protocol === PROTO.job));

test("timed-out and failed requests do not leak protocol streams (32 per peer and protocol was the hidden limit)", { timeout: 60000 }, async () => {
  const a = await mk(), b = await mk();
  try {
    await a.handle(PROTO.job, async (req) => { if (req.slow) await sleep(600); return { ok: true }; });
    await b.node.dial(a.node.getMultiaddrs()[0]);
    for (let i = 0; i < 45; i++) await b.request(a.peerId, PROTO.job, { slow: 1 }, { timeoutMs: 80 }).then(() => assert.fail("must time out"), () => {});
    assert.ok(await until(() => jobStreams(a).length === 0 && jobStreams(b).length === 0, 8000), `leaked streams: provider ${jobStreams(a).length}, buyer ${jobStreams(b).length}`);
    for (let i = 0; i < 40; i++) assert.deepStrictEqual(await b.request(a.peerId, PROTO.job, { slow: 0 }), { ok: true }); // still works after 45 timeouts (> 32)
  } finally { await a.stop(); await b.stop(); }
});

test("a stream the requester never closes is reaped by the handler", { timeout: 60000 }, async () => {
  const a = await mk(), b = await mk();
  try {
    await a.handle(PROTO.job, async () => ({ ok: true }));
    await b.node.dial(a.node.getMultiaddrs()[0]);
    // a requester that reads the reply but never closes its end
    const { lpStream } = await import("@libp2p/utils");
    const s = await b.openStream(a.node.peerId, PROTO.job, 5000);
    const lp = lpStream(s);
    await lp.write(new TextEncoder().encode("{}"));
    await lp.read();
    assert.ok(jobStreams(a).length <= 1);
    assert.ok(await until(() => jobStreams(a).length === 0, 15000), "provider reaped the half-closed stream");
  } finally { await a.stop(); await b.stop(); }
});

test("a buyer dials a known provider again after the connection is lost (backoff), and again after the provider restarts", { timeout: 90000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-redial-"));
  const probe = await mk({ home });
  const addr = probe.addrs()[0];
  const port = addr.match(/tcp\/(\d+)/)[1];
  await probe.stop();
  let a = await mk({ home, listen: [`/ip4/127.0.0.1/tcp/${port}`] });
  const b = await mk();
  b.enableRedial({ baseMs: 100, maxMs: 800 });
  try {
    await a.handle(PROTO.job, async () => ({ ok: true }));
    await b.node.dial(a.node.getMultiaddrs()[0]);
    await b.request(a.peerId, PROTO.job, {}); // the buyer now knows this provider
    const connected = () => b.node.getConnections(a.node.peerId).some((c) => c.status === "open");
    // 1. the link drops while both sides are up
    await b.node.hangUp(a.node.peerId);
    assert.ok(await until(connected, 10000), "redialed after the connection was closed");
    // 2. the provider restarts (same key and port): the first redials fail, then one succeeds
    await a.stop();
    assert.ok(await until(() => !connected(), 5000));
    await sleep(1500); // a few failed attempts
    a = await mk({ home, listen: [`/ip4/127.0.0.1/tcp/${port}`] });
    await a.handle(PROTO.job, async () => ({ ok: true }));
    assert.ok(await until(connected, 20000), "redialed after the provider restarted");
    assert.deepStrictEqual(await b.request(a.peerId, PROTO.job, {}), { ok: true });
  } finally { await b.stop(); await a.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test("redial gives up on a provider not seen for the ttl and is off unless enabled", async () => {
  const b = await mk();
  try {
    b.rememberPeer("12D3KooWEVJsrGpXnkSPLS25G8mAUFx5qz5YbxzLCw14nHPiHEMq"); // not enabled: ignored
    assert.equal(b.redial, undefined);
    b.enableRedial({ baseMs: 10, maxMs: 20, ttlMs: 1 });
    b.rememberPeer("12D3KooWEVJsrGpXnkSPLS25G8mAUFx5qz5YbxzLCw14nHPiHEMq");
    assert.equal(b.redial.peers.size, 1);
    await sleep(20);
    await b._redialOnce("12D3KooWEVJsrGpXnkSPLS25G8mAUFx5qz5YbxzLCw14nHPiHEMq");
    assert.equal(b.redial.peers.size, 0);
  } finally { await b.stop(); }
});

test("a provider that is connected but no longer a market subscriber gets its connection reset (bids would reach nobody otherwise)", { timeout: 60000 }, async () => {
  const a = await mk(), b = await mk();
  b.enableRedial({ baseMs: 100, maxMs: 500 });
  try {
    await a.handle(PROTO.job, async () => ({ ok: true }));
    await b.node.dial(a.node.getMultiaddrs()[0]);
    await b.request(a.peerId, PROTO.job, {});
    const ids = () => b.node.getConnections(a.node.peerId).map((c) => c.id).join();
    const before = ids();
    assert.ok(before);
    const real = b.node.services.pubsub.getSubscribers.bind(b.node.services.pubsub);
    b.node.services.pubsub.getSubscribers = () => []; // the gossip state for this peer is lost while the connection stays up
    assert.deepStrictEqual(await b.healPubsub(), [], "one silent check is not enough");
    assert.deepStrictEqual(await b.healPubsub(), [a.peerId], "two in a row reset the peer");
    b.node.services.pubsub.getSubscribers = real;
    assert.ok(await until(() => ids() && ids() !== before, 10000), "a fresh connection replaced the silent one");
    assert.deepStrictEqual(await b.request(a.peerId, PROTO.job, {}), { ok: true });
    // a request to a non-provider protocol does not make a peer "remembered"
    const c = await mk();
    try { await c.handle(PROTO.book, async () => ({ ok: true })); await b.node.dial(c.node.getMultiaddrs()[0]); await b.request(c.peerId, PROTO.book, {}); assert.ok(!b.redial.peers.has(c.peerId)); } finally { await c.stop(); }
  } finally { await a.stop(); await b.stop(); }
});
