// Launch L-19 (COD-31 agent chain): an offline provider's ask stays in the book for 10 min (and new nodes get it in the
// starter's snapshot). When it was cheaper than every live accept, cheaperPending() kept every bid waiting the full window
// (+6 s per bid, ~12 s per chain hop instead of ~4 s). A peer that ignored a bid is not waited for again until it announces.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { markSilent, dropSilent, askFreshMs } from "../src/buyer.js";

test("a peer that stayed silent on a bid is not waited for until it announces a newer ask", () => {
  const silent = new Map();
  const book = { asks: new Map([["dead", { ts: 1000 }], ["live", { ts: 1000 }], ["slowpoke", { ts: 1000 }]]) };
  const expect1 = new Map([["dead", 0.0004], ["live", 0.0005], ["slowpoke", 0.0003]]);
  markSilent(silent, expect1, { accepts: [{ peerId: "live" }], declines: [] }, 2000);
  assert.deepEqual([...silent.keys()].sort(), ["dead", "slowpoke"]);
  // next bid: neither is expected any more (no newer ask), the live one still is
  const expect2 = new Map([["dead", 0.0004], ["live", 0.0005], ["slowpoke", 0.0003]]);
  dropSilent(silent, expect2, book, 5000);
  assert.deepEqual([...expect2.keys()], ["live"]);
  // the slow one is alive: it re-announces, so it is waited for again; answering clears it
  book.asks.get("slowpoke").ts = 3000;
  const expect3 = new Map([["dead", 0.0004], ["live", 0.0005], ["slowpoke", 0.0003]]);
  dropSilent(silent, expect3, book, 5000);
  assert.deepEqual([...expect3.keys()].sort(), ["live", "slowpoke"]);
  markSilent(silent, expect3, { accepts: [{ peerId: "live" }], declines: [{ peerId: "slowpoke" }] }, 4000);
  assert.ok(!silent.has("slowpoke") && !silent.has("live"));
  // the freshness window follows the announce interval (L-17): 2 x max(10 s, min(240 s, 0.5 s x N)) + 10 s
  const bk = (n) => ({ asks: { size: n } });
  assert.equal(askFreshMs(bk(5)), 30e3); assert.equal(askFreshMs(bk(100)), 110e3); assert.equal(askFreshMs(bk(5000)), 490e3);
  // an ask older than the freshness window is not waited for at all
  const e4 = new Map([["old", 0.0001], ["new", 0.0002]]);
  dropSilent(new Map(), e4, { asks: new Map([["old", { ts: 0 }], ["new", { ts: 290e3 }]]) }, 301e3);
  assert.deepEqual([...e4.keys()], ["new"]);
});

test("postBid uses it around collectAccepts", () => {
  const src = fs.readFileSync(new URL("../src/buyer.js", import.meta.url), "utf8");
  assert.match(src, /dropSilent\(this\.silentPeers, expect, this\.book\);[^\n]*\n\s*const cheaperPending/);
  assert.match(src, /await collectAccepts\(pb[^\n]*\n\s*this\.pendingBids\.delete\(bidId\);\n\s*markSilent\(this\.silentPeers, expect, pb\);/);
});
