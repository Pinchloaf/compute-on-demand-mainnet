// P-1 (launch readiness): start-earning took ~68 s after a restart because capability keys were announced to the DHT
// one after another with 15 s timeouts. Keys are now announced in parallel and in the background.
import test from "node:test";
import assert from "node:assert";
import { createCodNode } from "../src/p2p.js";
import { ProviderNode } from "../src/provider.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("p2p.provide announces keys in parallel (4 slow keys take ~1 timeout, not 4)", { timeout: 30000 }, async () => {
  const a = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true });
  try {
    let inflight = 0, peak = 0;
    a.node.contentRouting.provide = async () => { inflight++; peak = Math.max(peak, inflight); await sleep(400); inflight--; };
    const t0 = Date.now();
    const done = await a.provide(["/cod/llm", "/cod/cpu", "/cod/tool/llm_chat", "/cod/llm/x"]);
    const ms = Date.now() - t0;
    assert.equal(done.length, 4);
    assert.ok(peak >= 4, `parallel announces (peak ${peak})`);
    assert.ok(ms < 1200, `4 x 400 ms keys took ${ms} ms (serial would be >= 1600)`);
    // failures are reported per key and do not stop the others
    a.node.contentRouting.provide = async (cid) => { if (String(cid).endsWith("a")) throw new Error("x"); };
    const r = await a.provide(["/cod/llm", "/cod/cpu"]);
    assert.ok(r.length <= 2);
  } finally { await a.stop(); }
});

test("provider DHT announce runs in the background, retries failed keys only, one round at a time", { timeout: 30000 }, async () => {
  const calls = [];
  let fail = new Set(["/cod/b"]), delay = 300;
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, { name: "t", log: () => {}, capKeys: ["/cod/a", "/cod/b", "/cod/c"], p2p: { provide: async (keys) => { calls.push([...keys]); await sleep(delay); return keys.filter((k) => !fail.has(k)); } } });
  const t0 = Date.now();
  const pr = p.provideInBackground({ retryMs: 200 });
  assert.ok(Date.now() - t0 < 50, "returns immediately (the caller does not await the DHT)");
  assert.strictEqual(p.provideInBackground({ retryMs: 200 }), pr, "no second round while one is running");
  await pr;
  assert.deepStrictEqual(calls, [["/cod/a", "/cod/b", "/cod/c"]]);
  assert.notEqual(p.providedKey, p.capKeys.join());
  await p.provideInBackground({ retryMs: 200 }); // within retryMs: skipped
  assert.equal(calls.length, 1);
  await sleep(220);
  fail = new Set();
  await p.provideInBackground({ retryMs: 200 });
  assert.deepStrictEqual(calls[1], ["/cod/b"], "only the failed key is retried");
  assert.equal(p.providedKey, p.capKeys.join());
  await p.provideInBackground({ retryMs: 200 });
  assert.equal(calls.length, 2, "nothing to do once all keys are announced");
  p.capKeys = ["/cod/a", "/cod/d"]; // capabilities changed: the new set is announced
  await p.provideInBackground({ retryMs: 200 });
  assert.deepStrictEqual(calls[2], ["/cod/a", "/cod/d"]);
});
