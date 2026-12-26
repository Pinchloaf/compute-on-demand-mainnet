// Launch L-23 (10-min fuzz): market_stats {tool:"constructor"} answered "((a.models || {})[tool] || []).includes is not a
// function": ask maps were plain objects, so tool names like "constructor" / "__proto__" hit Object.prototype.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { MarketBook } from "../src/market.js";
import { signOffer } from "../src/sig.js";
import { loadPricing } from "../src/shared.js";
import { expectedAcceptors } from "../src/buyer.js";
test("prototype-named tools match no ask and do not throw", async () => {
  const book = new MarketBook({ pricing: loadPricing(), chainId: 31337 });
  const w = ethers.Wallet.createRandom();
  assert.ok(book.ingest(await signOffer(w, JSON.parse(JSON.stringify({ v: 1, kind: "ask", peerId: "p1", wallet: w.address, chainId: 31337, ratios: { llm_chat: 0.9, toString: "x" }, models: { llm_chat: ["m1", 5] }, trusted: true, ts: Date.now() }))), "p1"));
  for (const t of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.deepEqual(book.asksFor(t), [], t);
    assert.deepEqual(book.asksFor(t, { model: "m1" }), [], t);
    assert.doesNotThrow(() => book.stats(t), t);
    assert.equal(expectedAcceptors(book, t, 0.001, 1, { model: "m1" }).size, 0, t);
  }
  assert.equal(book.asksFor("llm_chat", { model: "m1" }).length, 1);
  assert.deepEqual(book.asks.get("p1").models.llm_chat, ["m1"]);
});
