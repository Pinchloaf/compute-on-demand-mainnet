import test from "node:test";
import assert from "node:assert/strict";
import { MarketBook } from "../src/market.js";

function market() {
  const book = new MarketBook({ pricing: { tools: { llm_chat: {} } }, chainId: 8453 });
  const now = Date.now();
  book.asks.set("provider-a", {
    wallet: "fixture-a", ratios: { llm_chat: 1.25, "llm_chat@alpha": 1.75 },
    models: { llm_chat: ["alpha", "beta"] }, trusted: false, ts: now, seen: now,
  });
  book.asks.set("provider-b", {
    wallet: "fixture-b", ratios: { llm_chat: 1.5, "llm_chat@alpha": 2 },
    models: { llm_chat: ["alpha"] }, trusted: false, ts: now, seen: now,
  });
  return book;
}

test("empty optional model is equivalent to no model filter", () => {
  const book = market();
  const stats = book.stats("llm_chat").llm_chat;
  assert.equal(stats.bestAskRatio, 1.25);
  assert.equal(stats.providersAsking, 2);
  for (const model of [undefined, null, ""]) {
    assert.deepEqual(book.stats("llm_chat", { model }).llm_chat, stats);
  }
  assert.deepEqual(book.asksFor("llm_chat", { model: "" }).map(a => a.ratio), [1.25, 1.5]);
});

test("named model uses the per-model ask or falls back to its tool ask", () => {
  const book = market();
  const alpha = book.stats("llm_chat", { model: "alpha" }).llm_chat;
  assert.equal(alpha.bestAskRatio, 1.75);
  assert.equal(alpha.providersAsking, 2);
  const beta = book.stats("llm_chat", { model: "beta" }).llm_chat;
  assert.equal(beta.bestAskRatio, 1.25);
  assert.equal(beta.providersAsking, 1);
  const unknown = book.stats("llm_chat", { model: "missing" }).llm_chat;
  assert.equal(unknown.bestAskRatio, null);
  assert.equal(unknown.providersAsking, 0);
});
