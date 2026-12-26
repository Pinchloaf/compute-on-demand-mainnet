// Launch L-14 (market-scale sim, 50 providers): the default bid was exactly the cheapest live ask, so ~1 provider could take
// it; when that one was slow or busy the job came back unfilled although many others asked a few % more. The default bid
// (quote().bidUsd, used by postBid / runJob) now leaves headroom up to the 3rd-cheapest ask, at most +25%; the buyer still
// pays the ask of the provider it picks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ethers } from "ethers";
import { MarketBook, reference } from "../src/market.js";
import { signOffer } from "../src/sig.js";
import { loadPricing } from "../src/shared.js";

test("default bid leaves headroom over the cheapest ask (3rd-cheapest, capped at +25%)", async () => {
  const pricing = loadPricing();
  const args = { messages: [{ role: "user", content: "hi" }], max_tokens: 64 };
  const ref = reference(pricing, "llm_chat", args).refUsd;
  const c6 = (x) => Math.ceil(x * 1e6 - 1e-6) / 1e6;
  const bookWith = async (ratios) => {
    const book = new MarketBook({ pricing, chainId: 31337 });
    for (const [i, r] of ratios.entries()) {
      const w = ethers.Wallet.createRandom();
      assert.ok(book.ingest(await signOffer(w, { v: 1, kind: "ask", peerId: "peer" + i, wallet: w.address, chainId: 31337, ratios: { llm_chat: r }, trusted: true, ts: Date.now() }), "peer" + i));
    }
    return book.quote("llm_chat", args);
  };
  let q = await bookWith([1.1, 0.9, 1.0, 0.95]);
  assert.ok(Math.abs(q.suggestedUsd - c6(ref * 0.9)) < 2e-6, "suggestion stays the cheapest ask");
  assert.ok(Math.abs(q.bidUsd - c6(ref * 1.0)) < 2e-6, `bid at the 3rd-cheapest ask (${q.bidUsd} vs ${ref})`);
  q = await bookWith([0.9, 2.0]);
  assert.ok(Math.abs(q.bidUsd - c6(ref * 0.9 * 1.25)) < 2e-6, "capped at +25%");
  q = await bookWith([0.9]);
  assert.equal(q.bidUsd, q.suggestedUsd);
  // the buyer's default bid uses it
  assert.match(fs.readFileSync(new URL("../src/buyer.js", import.meta.url), "utf8"), /maxPriceUsd \?\? this\.book\.quote\(tool, args, \{ trustedOnly \}\)\.bidUsd/);
});
