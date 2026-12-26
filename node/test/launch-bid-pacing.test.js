// Launch L-22 (COD-31 swarm): providers accept at most 10 bids per bidding peer in a burst, then 1/s, and drop the rest in
// silence; a 25-piece fan-out lost 11 pieces. The buyer paces its own bids: burst 8, then 1/s.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Buyer } from "../src/buyer.js";
test("a burst of bids is paced to the providers' per-peer budget", async () => {
  process.env.COD_BID_BURST = "3"; process.env.COD_BID_RATE = "10";
  try {
    const b = Object.create(Buyer.prototype);
    const t0 = Date.now(), at = [];
    await Promise.all(Array.from({ length: 6 }, () => b.paceBid().then(() => at.push(Date.now() - t0))));
    at.sort((x, y) => x - y);
    assert.ok(at[2] < 50, `first 3 at once (${at})`);
    assert.ok(at[3] >= 80 && at[5] >= 260 && at[5] < 900, `then 10/s (${at})`);
  } finally { delete process.env.COD_BID_BURST; delete process.env.COD_BID_RATE; }
  const src = fs.readFileSync(new URL("../src/buyer.js", import.meta.url), "utf8");
  assert.match(src, /await this\.paceBid\(\); \/\/ L-22\n\s*await this\.p2p\.publish\(TOPICS\.market, bid\);/);
  assert.match(fs.readFileSync(new URL("../src/provider.js", import.meta.url), "utf8"), /this\.bidLimit\.take\("p:" \+ msg\.peerId, 10, 1\)/, "budget the pacing matches");
});
