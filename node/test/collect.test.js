import { test } from "node:test";
import assert from "node:assert/strict";
import { collectAccepts } from "../src/buyer.js";

test("collectAccepts waits past collectMs for a late first accept, then a short grace", async () => {
  const pb = { accepts: [] };
  setTimeout(() => pb.accepts.push({ p: "slow-relayed" }), 900);
  setTimeout(() => pb.accepts.push({ p: "competitor" }), 1200);
  const t = Date.now();
  await collectAccepts(pb, { collectMs: 300, maxMs: 5000, graceMs: 500 });
  const ms = Date.now() - t;
  assert.equal(pb.accepts.length, 2);
  assert.ok(ms >= 1350 && ms < 2200, `took ${ms}ms`);
});

test("collectAccepts returns at collectMs when accepts already arrived, and at maxMs when none do", async () => {
  const pb = { accepts: [{ p: "fast" }] };
  let t = Date.now();
  await collectAccepts(pb, { collectMs: 300, maxMs: 5000, graceMs: 200 });
  assert.ok(Date.now() - t < 450);
  t = Date.now();
  await collectAccepts({ accepts: [] }, { collectMs: 200, maxMs: 700 });
  const ms = Date.now() - t;
  assert.ok(ms >= 650 && ms < 1000, `took ${ms}ms`);
});

test("collectAccepts keeps waiting while a cheaper asking provider hasn't answered (capped by maxMs)", async () => {
  const { expectedAcceptors } = await import("../src/buyer.js");
  const book = { asks: new Map([
    ["cheapNat", { ratios: { llm_chat: 0.8 }, models: { llm_chat: ["m"] } }],
    ["public", { ratios: { llm_chat: 1.2 }, models: { llm_chat: ["m"] } }],
    ["perModel", { ratios: { llm_chat: 2, "llm_chat@m": 0.5 }, models: { llm_chat: ["m"] } }],
    ["tooDear", { ratios: { llm_chat: 5 }, models: { llm_chat: ["m"] } }],
  ]) };
  const exp = expectedAcceptors(book, "llm_chat", 0.001, 0.002, { model: "m" });
  assert.deepEqual([...exp.keys()].sort(), ["cheapNat", "perModel", "public"]);
  assert.equal(exp.get("perModel"), 0.0005);
  const pb = { accepts: [] };
  setTimeout(() => pb.accepts.push({ peerId: "public", priceUsd: 0.0012 }), 100);
  setTimeout(() => pb.accepts.push({ peerId: "cheapNat", priceUsd: 0.0008 }), 1500);
  const pending = (acc) => { const best = Math.min(...acc.map((x) => x.priceUsd)); const seen = new Set(acc.map((x) => x.peerId)); return [...exp].some(([p, e]) => !seen.has(p) && e < best); };
  exp.delete("perModel"); // say it is offline: only the NAT'd cheaper one is awaited
  const t = Date.now();
  await collectAccepts(pb, { collectMs: 300, maxMs: 5000, graceMs: 200, cheaperPending: pending });
  const ms = Date.now() - t;
  assert.equal(pb.accepts.length, 2);
  assert.ok(ms >= 1500 && ms < 2300, `took ${ms}ms`);
  exp.set("perModel", 0.0005); // never answers -> capped at maxMs
  const t2 = Date.now();
  await collectAccepts(pb, { collectMs: 100, maxMs: 900, graceMs: 100, cheaperPending: pending });
  assert.ok(Date.now() - t2 >= 850);
});
