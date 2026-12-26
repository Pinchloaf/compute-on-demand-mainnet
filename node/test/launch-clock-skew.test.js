// Launch L-8 (chaos C7): a bid's expiresAt is on the buyer's clock (now + 20 s). A provider whose clock ran more than 20 s
// ahead of the buyer's dropped every bid in silence and never got a job. Bids are now kept within a clock-skew allowance.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { signOffer } from "../src/provider.js";
import { MarketBook, publicArgs, newBidId, BID_SKEW_MS } from "../src/market.js";
import { loadPricing } from "../src/shared.js";

const ARGS = { task: "sha256", input: "skew" };
async function bid(w, skewMs) {
  const now = Date.now() + skewMs; // the buyer's (wrong) clock
  return signOffer(w, { v: 1, kind: "bid", bidId: newBidId(), peerId: "12D3KooWBuyer", wallet: w.address, chainId: 31337, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: [], expiresAt: now + 20000, ts: now });
}

test("bids from a buyer whose clock is behind (= provider ahead) by up to the allowance are still taken", async () => {
  const book = new MarketBook({ pricing: loadPricing(), chainId: 31337 });
  const w = ethers.Wallet.createRandom();
  assert.ok(BID_SKEW_MS >= 120e3);
  for (const skew of [0, -30e3, -60e3, -120e3, 90e3]) assert.ok(book.ingest(await bid(w, skew)), `skew ${skew / 1000}s`);
  assert.equal(book.ingest(await bid(w, -BID_SKEW_MS - 60e3)), null, "a bid that expired long ago is still dropped");
});
