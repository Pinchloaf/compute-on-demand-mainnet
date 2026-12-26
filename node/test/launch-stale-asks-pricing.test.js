// Phase2 L-26 (multi-machine LAN test): after an agent swarm left the network, every default llm_chat bid priced off their
// dead, cheaper asks (still in the book / the starter snapshot for 10 min) and sat below every live provider's ask: all
// llm_chat jobs came back "no provider accepted" for minutes. Quotes now price off fresh asks only.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { MarketBook } from "../src/market.js";
import { signOffer } from "../src/sig.js";
import { loadPricing } from "../src/shared.js";
const ask = async (peerId, ratio, ts) => { const w = ethers.Wallet.createRandom(); return signOffer(w, { v: 1, kind: "ask", peerId, wallet: w.address, chainId: 31337, ratios: { llm_chat: ratio }, models: {}, trusted: true, ts }); };
test("L-26: a quote is not priced off asks of providers that went quiet", async () => {
  const book = new MarketBook({ pricing: loadPricing(), chainId: 31337 });
  const now = Date.now();
  // three departed agents, cheap, last heard 3 min ago (via the starter snapshot: from = null)
  for (const p of ["gone1", "gone2", "gone3"]) assert.ok(book.ingest(await ask(p, 0.9, now - 180e3), null), p);
  // two live providers heard just now by gossip
  for (const p of ["live1", "live2"]) assert.ok(book.ingest(await ask(p, 1.0, now), p), p);
  const ref = book.quote("llm_chat", { messages: [{ role: "user", content: "hi" }], max_tokens: 32 });
  const liveAskUsd = ref.referenceUsd * 1.0;
  assert.ok(ref.bidUsd >= liveAskUsd - 1e-9, `bid ${ref.bidUsd} must reach the cheapest LIVE ask ${liveAskUsd}`);
  assert.equal(book.asksFor("llm_chat").length, 2);
  assert.equal(book.asksFor("llm_chat", { includeStale: true }).length, 5);
  // a gossip-heard ask that has not been refreshed for a long time is stale too
  book.asks.get("live2").seen = now - 600e3;
  assert.equal(book.asksFor("llm_chat").length, 1);
  // nothing fresh at all: fall back to everything (better than the reference price)
  book.asks.get("live1").seen = now - 600e3;
  assert.equal(book.asksFor("llm_chat").length, 5);
});
