// Launch L-17 (market-scale sim + CPU profile): every provider re-announced offer + avail + ask every 10 s, so per-node
// gossip work grew with the network (0.3 msg/s per provider, each a ~2 ms secp256k1 recovery): ~1 core per node at ~1,000
// providers. The re-announce interval now grows with the providers a node sees (0.5 s each, 10 s .. 4 min).
import test from "node:test";
import assert from "node:assert/strict";
import { ProviderNode } from "../src/provider.js";

test("re-announce interval grows with the number of providers seen (10 s floor, 4 min cap, env override)", () => {
  const p = Object.create(ProviderNode.prototype);
  p.offerEverySec = 10;
  const at = (n) => { p.book = { asks: { size: n } }; return p.announceIntervalMs(); };
  assert.equal(at(0), 10e3);
  assert.equal(at(20), 10e3);
  assert.equal(at(100), 50e3);
  assert.equal(at(400), 200e3);
  assert.equal(at(10000), 240e3);
  process.env.COD_ANNOUNCE_MAX_SEC = "10";
  try { assert.equal(at(10000), 10e3, "COD_ANNOUNCE_MAX_SEC=10 restores the fixed 10 s"); } finally { delete process.env.COD_ANNOUNCE_MAX_SEC; }
  // network-wide announce rate stays ~2/s from 20 providers up to the cap (480 providers), then grows slowly
  for (const n of [50, 200, 480]) assert.ok(n / (at(n) / 1000) <= 2.01, `${n}`);
});
