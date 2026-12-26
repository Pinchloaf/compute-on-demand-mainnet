import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describeDelivery, sliceChunk, pullChunks, hashBytes, INLINE_MAX, CHUNK } from "../src/delivery.js";

test("small results are inline, big ones are described as chunked", () => {
  const small = Buffer.from(JSON.stringify({ type: "text", text: "hi" }));
  assert.deepEqual(describeDelivery({ jobId: "1" }, small).result, { type: "text", text: "hi" });
  const big = Buffer.from(JSON.stringify({ b: "x".repeat(INLINE_MAX) }));
  const d = describeDelivery({ jobId: "1" }, big);
  assert.equal(d.result, undefined);
  assert.equal(d.chunked.bytes, big.length);
});

test("an 80 MiB result survives repeated connection resets (resumes at the same offset)", { timeout: 120000 }, async () => {
  const result = { type: "json", value: crypto.randomBytes(60 * 1024 * 1024).toString("base64") }; // ~80 MiB of JSON
  const bytes = Buffer.from(JSON.stringify(result));
  assert.ok(bytes.length > 64 * 1024 * 1024);
  const hash = hashBytes(bytes);
  let calls = 0, resets = 0, bytesThisConn = 0;
  const offsets = [];
  const transport = async (offset) => {
    calls++;
    offsets.push(offset);
    const c = sliceChunk(bytes, offset);
    bytesThisConn += c.data.length;
    if (bytesThisConn > 16 * 1024 * 1024 || Math.random() < 0.05) { // relay data limit hit / random reset: the chunk in flight is lost
      bytesThisConn = 0; resets++;
      throw new Error("stream reset");
    }
    return c;
  };
  const got = await pullChunks(transport, bytes.length, { backoffMs: 1 });
  assert.equal(hashBytes(got), hash);
  assert.deepEqual(JSON.parse(got.toString("utf8")), result);
  assert.ok(resets >= 4, `only ${resets} resets`);
  assert.ok(calls > Math.ceil(bytes.length / CHUNK), "had to retry chunks");
  assert.equal(new Set(offsets).size, Math.ceil(bytes.length / CHUNK), "never restarted from 0");
});

test("pullChunks: provider refusals stop at once, hopeless links give up, bad chunks are retried", async () => {
  await assert.rejects(pullChunks(async () => { throw Object.assign(new Error("forbidden"), { remote: true, code: "forbidden" }); }, 10, { backoffMs: 1 }), /forbidden/);
  await assert.rejects(pullChunks(async () => { throw new Error("reset"); }, 10, { backoffMs: 1, maxFailures: 3 }), /reset/);
  const bytes = Buffer.from("hello world");
  let n = 0;
  const got = await pullChunks(async (o) => (n++ === 0 ? { offset: o, data: "AAAA", next: 99 } : sliceChunk(bytes, o)), bytes.length, { backoffMs: 1 });
  assert.equal(got.toString(), "hello world");
  assert.throws(() => sliceChunk(bytes, -1), /bad offset/);
  assert.throws(() => sliceChunk(bytes, 1e9), /bad offset/);
});

test("buyer.awaitDelivery: a lost run response is recovered through chunked fetch (waits for the commit, then pulls)", async () => {
  const { Buyer } = await import("../src/buyer.js");
  const { ethers } = await import("ethers");
  const bytes = Buffer.from(JSON.stringify({ type: "text", text: "z".repeat(3 * 1024 * 1024) }));
  const base = { jobId: "9", resultHash: hashBytes(bytes), commitTx: "0x1", receipt: null };
  const meta = describeDelivery(base, bytes);
  const b = Object.create(Buyer.prototype);
  let status = 1n, fetches = 0;
  Object.assign(b, { log() {}, cfg: { escrow: "0x0000000000000000000000000000000000000e5c", chainId: 1 }, chain: { send: async () => ({ timestamp: "0x1" }) }, signer: ethers.Wallet.createRandom() });
  b.c = { escrow: { jobs: async () => ({ status }) } };
  b.p2p = { peerId: "me", request: async (peer, proto, req) => {
    fetches++;
    if (status === 1n) { setTimeout(() => (status = 2n), 20); throw Object.assign(new Error("still running"), { remote: true, code: "not_ready" }); }
    if (req.offset === undefined) return meta;
    if (fetches % 3 === 0) throw new Error("reset");
    return sliceChunk(bytes, req.offset);
  } };
  const res = await b.awaitDelivery({ peerId: "p", addrs: [] }, "9", { untilSec: 1e12, pollMs: 10 });
  assert.equal(res.result.text.length, 3 * 1024 * 1024);
});
