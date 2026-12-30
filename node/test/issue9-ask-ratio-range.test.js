// Issue #9 regression: a signed ask must not store ratios outside the
// 0 < ratio < 100 range saveAsk accepts. Before the fix, ingest kept any
// finite ratio (0, negative, 100, 1000), so suggested prices could be
// zero/negative or orders of magnitude above the reference price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Market } from "../src/market.js";
import { signOffer } from "../src/sig.js";

const WALLET = "0x1111111111111111111111111111111111111111";
const KEY = "0x" + "11".repeat(32);

test("ask ingest drops out-of-range ratios and keeps valid ones", async () => {
  const m = new Market({ pricing: {} });
  const ask = await signOffer(
    {
      kind: "ask",
      peerId: "peer-ask-ratio",
      wallet: WALLET,
      ratios: { llm_chat: 1.5, zero: 0, negative: -2, hundred: 100, huge: 1000 },
      models: {},
      ts: Date.now(),
    },
    KEY,
    WALLET,
  );
  assert.ok(m.ingest(ask, "peer-ask-ratio"), "signed ask should be accepted");
  assert.deepEqual({ ...m.asks.get("peer-ask-ratio").ratios }, { llm_chat: 1.5 });
});
