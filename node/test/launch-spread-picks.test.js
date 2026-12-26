// Launch L-21 (COD-31 swarm): parallel run_job calls from one buyer all picked the same (cheapest) provider. Without a
// caller pick, a buyer now prefers the best-ranked accept it is not already running a job with.
import test from "node:test";
import assert from "node:assert/strict";
import { Buyer } from "../src/buyer.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test("parallel jobs from one buyer spread over the accepts; finished jobs free the provider again", async () => {
  const b = Object.create(Buyer.prototype);
  const accepts = [{ wallet: "0xA", priceUsd: 0.0005 }, { wallet: "0xB", priceUsd: 0.00051 }, { wallet: "0xC", priceUsd: 0.00052 }];
  b._runJob = async (tool, args, o) => { const a = o.pick(accepts); await sleep(20); return a.wallet; };
  const picks = await Promise.all([1, 2, 3, 4].map(() => b.runJob("llm_chat", {})));
  assert.deepEqual(picks, ["0xA", "0xB", "0xC", "0xA"], "distinct first, then the cheapest again");
  assert.equal(b.activeWith.size, 0, "released");
  assert.equal(await b.runJob("llm_chat", {}), "0xA", "a sequential job still takes the best-ranked accept");
  let used = null; b._runJob = async (t, a, o) => (used = o.pick, "x");
  const mine = () => accepts[2];
  await b.runJob("llm_chat", {}, { pick: mine });
  assert.equal(used, mine, "a caller's pick (run_batch) is kept");
});
