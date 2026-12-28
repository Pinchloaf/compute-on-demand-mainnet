// Issue #9 (OmarElsiry): first-run Sell preselect and CPU market_quote with only `tool`.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { layout } from "../src/easy/paths.js";
import { setupDefaults } from "../src/easy/setup.js";
import { detect } from "../src/easy/lmstudio.js";
import { loadPricing } from "../src/shared.js";
import { MarketBook } from "../src/market.js";
import { tools } from "../src/mcp.js";

function home() {
  return layout({ COD_EASY_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "cod-first-run-")) });
}

function fixtureFetch(values) {
  return async (url) => {
    const u = new URL(url);
    const v = values[+u.port - 1234];
    if (u.pathname !== "/v1/models") return new Response(null, { status: 404 });
    if (v === "down") throw Error("fetch failed");
    if (v === "html") return new Response("<html>Service</html>");
    if (v === "other") return Response.json({ items: [] });
    if (typeof v === "number") return new Response(null, { status: v });
    return Response.json({ data: v === "empty" ? [] : [{ id: "chat" }] });
  };
}

async function defaultsFor(...values) {
  const orig = globalThis.fetch;
  globalThis.fetch = fixtureFetch(values);
  try {
    return await setupDefaults(home(), { ports: values.map((_, j) => 1234 + j) });
  } finally {
    globalThis.fetch = orig;
  }
}

test("first-run setup ignores unrelated local HTTP services and does not preselect Sell", async () => {
  for (const x of [404, 503, "html", "other", "down"]) {
    const d = await defaultsFor(x);
    assert.equal(d.lmStudio.detected, false, String(x));
    assert.equal(d.mode.sell, false, String(x));
  }
  const empty = await defaultsFor("empty");
  assert.equal(empty.lmStudio.detected, true);
  assert.equal(empty.mode.sell, true);
  const chat = await defaultsFor("chat");
  assert.equal(chat.lmStudio.detected, true);
  assert.equal(chat.lmStudio.models.length, 1);
});

test("a 404 on port 1234 does not beat a valid empty catalog on 1235", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = fixtureFetch([404, "empty"]);
  try {
    const r = await detect({ ports: [1234, 1235] });
    assert.equal(r.best.url, "http://127.0.0.1:1235");
    const d = await setupDefaults(home(), { ports: [1234, 1235] });
    assert.equal(d.lmStudio.detected, true);
    assert.equal(d.mode.sell, true);
    assert.match(d.lmStudio.url, /:1235$/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("CPU market_quote works with only tool, matching the MCP schema", async () => {
  const pricing = loadPricing();
  const tool = "run_cpu_task";
  const book = new MarketBook({ pricing });
  book.asks.set("cpu-fixture", { ts: Date.now(), trusted: true, ratios: { [tool]: 0.8 } });
  const buyer = {
    marketQuote: book.quote.bind(book),
    snapshot: false,
    offers: new Map([["cpu-fixture", { peerId: "cpu-fixture" }]]),
  };
  const p2p = { node: { getPeers: () => ["cpu-fixture"] } };
  const mq = tools({ buyer: async () => buyer, p2p: async () => p2p }).find((t) => t.name === "market_quote");
  assert.deepEqual(mq.inputSchema.required, ["tool"]);
  const bare = await mq.run({ tool });
  assert.equal(bare.referenceUsd, 0.0005);
  assert.equal(bare.suggestedUsd, 0.0004);
  const withTask = await mq.run({ tool, args: { task: "text_stats" } });
  assert.equal(withTask.referenceUsd, 0.0005);
  const full = await mq.run({ tool, args: { task: "text_stats", input: "Invoice paid" } });
  assert.equal(full.suggestedUsd, 0.0004);
});
