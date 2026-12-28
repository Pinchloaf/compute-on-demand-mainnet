// Regression tests for Issue #9 core runtime / catalog / setup / batch / market bugs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import net from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { modelCatalog, pickModel, modelLabel, paramsB, paramsFromSize, llmFamily, unmet, normalizeWant, imageFamily } from "../src/models.js";
import { parseLenient, installEntry } from "../src/easy/mcpjson.js";
import { ResultStore, waitFor } from "../src/job-results.js";
import { BatchRunner, renderResult } from "../src/batch.js";
import { batchResultTool } from "../src/mcp.js";
import { Reprober, waitForLmStudio } from "../src/easy/seller.js";
import { MarketBook } from "../src/market.js";
import { createCodNode } from "../src/p2p.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-issue9-"));

test("BUG-011/012/013: exact checkpoint ids, LLM labels, loaded/slot context", () => {
  const image = modelCatalog({ comfyui: { ok: true, features: ["txt2img"], models: ["studio.ckpt", "studio.safetensors"] } });
  assert.equal(pickModel(image, "generate_image", { model: "studio.safetensors" })?.id, "studio.safetensors");
  assert.equal(pickModel({ image: image.image.slice(0, 1) }, "generate_image", { model: "studio.safetensors" }), null);
  const chat = modelCatalog({ lmstudio: { ok: true, models: ["mistral-instruct"] } });
  assert.equal(modelLabel(chat.llm[0]), "mistral-instruct (mistral)");
  const slot = modelCatalog({ lmstudio: { ok: true, models: ["llama-3-8b"], loadedContext: 8192 } });
  assert.equal(pickModel(slot, "llm_chat", {}, { minContext: 4096 })?.id, "llama-3-8b");
  const loaded = modelCatalog({ lmstudio: { ok: true, models: ["llama-3-8b"], details: { "llama-3-8b": { contextLength: 131072, loadedContext: 4096 } } } });
  assert.equal(pickModel(loaded, "llm_chat", {}, { minContext: 8192 }), null);
});

test("BUG-018/021-024/110 and queued catalog parsing", () => {
  for (const arch of ["Granite3", "granite3"]) {
    const cat = modelCatalog({ lmstudio: { ok: true, models: ["local-chat-3b"], details: { "local-chat-3b": { arch } } } });
    assert.equal(pickModel(cat, "llm_chat", {}, { family: cat.llm[0].family })?.id, "local-chat-3b");
  }
  for (const id of ["Mixtral-8x7B-Instruct-v0.1", "mistralai/Mixtral-8x7B-Instruct-v0.1"]) {
    const cat = modelCatalog({ lmstudio: { ok: true, models: [id] } });
    assert.equal(cat.llm[0].family, "mixtral");
    assert.ok(pickModel(cat, "llm_chat", {}, { family: "mixtral" }));
  }
  for (const sep of ["-", "_"]) {
    const id = "chat-7B" + sep + "Q4_K_M.gguf";
    const cat = modelCatalog({ lmstudio: { ok: true, models: [id] } });
    assert.equal(cat.llm[0].quant, "Q4_K_M");
    assert.equal(paramsB("mixtral-8x7B" + sep + "instruct"), 56);
  }
  assert.equal(paramsFromSize("0.4996B"), paramsFromSize("499.6M"));
  assert.match(modelLabel({ id: "small", contextLength: 1536 }), /1\.5k ctx/);
  assert.equal(imageFamily("sd-3.5_large.safetensors"), "sd3");
  const q = modelCatalog({ lmstudio: { ok: true, models: ["chat-7B-Q4_K_M_Instruct.gguf"] } });
  assert.equal(q.llm[0].quant, "Q4_K_M");
  assert.equal(llmFamily("x", "Granite3"), "granite");
  assert.equal(unmet({ id: "a", family: "Granite" }, normalizeWant({ family: "granite" })), null);
});

test("BUG-014/025-027 and queued mcpjson parser/backup", () => {
  const data = { mcpServers: { csv: { command: "csv-tool", args: ["--split", "[;,]"] } } };
  const json = JSON.stringify(data);
  for (const text of [json, "// Export settings\n" + json, json.slice(0, -1) + ",}"]) {
    assert.deepEqual(parseLenient(text).mcpServers.csv.args, ["--split", "[;,]"]);
  }
  for (const nl of ["\n", "\r\n", "\r"]) assert.equal(parseLenient("{// note" + nl + '"n":1}').n, 1);
  assert.throws(() => parseLenient('{"n":1} /* unfinished'), (e) => e.code === "mcp_json_invalid");
  assert.throws(() => parseLenient('{"timeout":1/* seconds */2}'), (e) => e.code === "mcp_json_invalid");
  assert.throws(() => parseLenient('{"args":[,]}'), (e) => e.code === "mcp_json_invalid");
  assert.deepEqual(parseLenient('{"args":[1,2,]}').args, [1, 2]);
  const dir = tmp();
  const file = path.join(dir, "mcp.json");
  installEntry({ command: "demo", args: ["one"] }, { file });
  assert.equal(installEntry({ args: ["one"], command: "demo" }, { file }).changed, false);
  const original = '{"mcpServers":{"other":{"command":"demo"}}}';
  fs.writeFileSync(file, original);
  const now = new Date(0);
  const a = installEntry({ command: "one" }, { file, now });
  const b = installEntry({ command: "two" }, { file, now });
  assert.notEqual(a.backup, b.backup);
  assert.equal(fs.readFileSync(a.backup, "utf8"), original);
});

test("BUG-028/029 and queued ResultStore cache / waitFor snapshot errors", async () => {
  const dir = tmp();
  const db = () => new ResultStore(dir);
  db().put({ runId: "r1", bidId: "b1", jobId: "42", status: "running" });
  db().put({ jobId: "42", status: "Paid" });
  assert.deepEqual(["42", "r1", "b1"].map((id) => db().get(id).status), ["Paid", "Paid", "Paid"]);
  const writer = new ResultStore(dir), reader = new ResultStore(dir);
  writer.put({ runId: "rx", status: "running" });
  reader.get("rx");
  writer.put({ runId: "rx", status: "Paid" });
  assert.equal(reader.get("rx").status, "Paid");
  await assert.rejects(() => waitFor(new Promise(() => {}), 10, () => { throw new Error("snapshot failed"); }), /snapshot failed/);
});

test("BUG-032-035/039-041: batch preview, attempts, progress, cancel, max_chars", async () => {
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const base64 = Buffer.alloc(n).toString("base64");
    assert.equal(renderResult({ type: "image", base64 }).bytes, n);
  }
  const text = "a".repeat(99) + "🌐" + "z".repeat(100);
  for (const n of [99, 100, 101]) assert.equal(renderResult({ type: "text", text }, n).isWellFormed(), true);

  const dir = tmp();
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0;
  const buyer = { wallet: { authorizeSpend() {} }, prefs: { get: () => ({ blocklist: [] }) }, async runJob() { calls++; entered.resolve(); return finish.promise; } };
  const runner = new BatchRunner({ buyer, dir });
  const { batchId: id } = runner.start({ budget_usd: 1, max_per_piece_usd: 0.01, concurrency: 1, pieces: [1, 1, 2].map((replicate) => ({ tool: "llm_chat", args: { messages: [{ role: "user", content: "Hello" }] }, replicate })) });
  const poll = (opts = {}) => batchResultTool({ batches: async () => runner }, { batch_id: id, wait_sec: 0, ...opts });
  await entered.promise;
  assert.equal((await poll()).progress.running, 1);
  assert.equal((await poll()).progress.pending, 2);
  runner.cancel(id);
  finish.resolve({ status: "Paid", result: { type: "text", text: "x".repeat(150) } });
  await runner.wait(id, 2000);
  const out = await poll();
  assert.deepEqual(out.pieces.slice(1).map((x) => x.status), ["cancelled", "cancelled"]);
  assert.equal((await poll({ max_chars: 12 })).results[0].indexOf("…"), 12);

  const recDir = tmp();
  const done = new BatchRunner({ buyer: {}, dir: recDir });
  const result = { type: "text", text: "a".repeat(4100) + "END" };
  const slot = { status: "done", result, attempts: [{ state: "abandoned" }, { state: "paid" }] };
  const piece = { index: 0, tool: "llm_chat", status: "done", slots: [slot], result };
  const batchId = "b0000000000000001";
  done.live.set(batchId, { rec: { batchId, status: "done", events: [], strikes: {}, spec: { budgetUsd: 1 }, pieces: [piece] } });
  const all = done.get(batchId, { includeResults: false });
  assert.equal(all.attempts, all.pieces[0].attempts);
  const one = done.get(batchId, { piece: 0, maxChars: 100, full: false });
  assert.equal(one.result.includes("END"), false);
  assert.equal(JSON.stringify(one.detail).includes("END"), false);
  assert.equal(JSON.stringify(done.get(batchId, { piece: 0, includeResults: false })).includes("END"), false);
});

test("BUG-042-045: seller refresh serialization, stop, retry, deadline", async () => {
  const probeResult = (name) => ({ ok: true, models: [name] });
  let queue = [], status = [], announcements = 0;
  const rp = new Reprober({ probe: () => new Promise((r) => queue.push(r)), onStatus: (x) => status.push(x.models[0]), announce: async () => { announcements++; } });
  const slow = rp.tick();
  const fast = rp.tick();
  await Promise.resolve();
  queue[0](probeResult("old"));
  await slow;
  await Promise.resolve();
  queue[1](probeResult("new"));
  await fast;
  assert.deepEqual(rp.models, ["new"]);
  const late = rp.tick();
  await Promise.resolve();
  rp.stop();
  if (typeof queue[2] === "function") queue[2](probeResult("after-stop"));
  await late;
  assert.notEqual(status.at(-1), "after-stop");

  let calls = 0, successes = 0;
  const retry = new Reprober({ probe: async () => probeResult("A"), announce: async () => { if (++calls === 1) throw Error("transient"); successes++; } });
  await retry.tick();
  retry.probe = async () => probeResult("B");
  await retry.tick();
  await retry.tick();
  assert.ok(successes >= 1);

  let clock = 0, tries = 0;
  const w = await waitForLmStudio({ maxMs: 100, everyMs: 1000, now: () => clock, sleep: async (ms) => { clock += ms; }, probe: async () => (++tries === 1 ? { ok: false } : probeResult("late")) });
  assert.equal(w.ok, false);
  assert.equal(w.timedOut, true);
  assert.ok(clock <= 100);
  assert.equal(tries, 1);
});

test("BUG-046/053/054: stopped seller hides offers; market_stats uses the same live model asks", async () => {
  const t = Date.now();
  const tool = "llm_chat";
  const book = new MarketBook({ pricing: { tools: { [tool]: {} } } });
  book.asks.set("A", { ts: t, seen: t, wallet: "A", models: { [tool]: ["alpha"] }, ratios: { [tool]: 1, [tool + "@alpha"]: 1.5 } });
  const buyer = { book, prefs: { get: () => ({}), blocked: () => false }, quality: { enabled: true, many: async () => new Map(), params: async () => ({}) } };
  const { Buyer } = await import("../src/buyer.js");
  const stats = await Buyer.prototype.marketStats.call(buyer, tool, { model: "alpha" });
  assert.equal(stats[tool].bestAskRatio, 1.5);
  assert.equal(stats.quality.providers[0].askRatio, 1.5);
  book.asks.set("B", { ts: t, seen: t, wallet: "B", models: { [tool]: ["beta"] }, ratios: { [tool]: 1 } });
  const filtered = await Buyer.prototype.marketStats.call(buyer, tool, { model: "alpha" });
  assert.equal(filtered[tool].providersAsking, 1);
  assert.deepEqual(filtered.quality.providers.map((p) => p.peerId), ["A"]);
});

test("BUG-055-057: MarketBook bid-only models, fill time, capped history", () => {
  const t = Date.now();
  const tool = "llm_chat";
  const book = new MarketBook({ pricing: { tools: { [tool]: {} } } });
  book.bids.set("demo", { ts: t, expiresAt: t + 20000, status: "open", tool, want: { model: "gamma" }, refUsd: 1, maxPriceUsd: 1 });
  assert.ok(book.stats(tool)[tool].byModel.gamma);
  const live = new MarketBook({ pricing: { tools: { [tool]: {} } } });
  live.recordFill({ tool, ts: t - 1000, priceUsd: 2, jobId: "2", bidId: "id2" }, 1, false);
  live.recordFill({ tool, ts: t - 3000, priceUsd: 1, jobId: "1", bidId: "id1" }, 1, false);
  assert.equal(live.stats(tool)[tool].lastFillUsd, 2);
  const hist = new MarketBook({ pricing: { tools: { [tool]: {} } } });
  hist.maxBids = 2;
  hist.recordFill({ tool, ts: t - 2000, priceUsd: 2, jobId: "2", bidId: "h2" }, 1, true);
  hist.recordFill({ tool, ts: t - 1000, priceUsd: 3, jobId: "3", bidId: "h3" }, 1, true);
  hist.recordFill({ tool, ts: t - 3000, priceUsd: 1, jobId: "1", bidId: "h1" }, 1, true);
  assert.deepEqual(hist.stats(tool)[tool].recentFills.map((x) => x.priceUsd), [3, 2]);
});

test("BUG-020: stopping the last CodNode leaves unrelated sockets alone", async () => {
  const srv = net.createServer((c) => c.pipe(c)).listen(0, "127.0.0.1");
  await once(srv, "listening");
  const connect = async () => {
    const c = net.connect(srv.address().port, "127.0.0.1");
    await once(c, "connect");
    c.write("test");
    await once(c, "data");
    return c;
  };
  const opts = { lan: true, seeds: false, mdns: false, autoRelay: false, bootstrap: [], listen: ["/ip4/127.0.0.1/tcp/0"] };
  const app = await connect();
  const cod = await createCodNode(opts);
  await cod.stop();
  assert.equal(app.destroyed, false);
  const next = await connect();
  await delay(600);
  assert.equal(next.destroyed, false);
  app.destroy(); next.destroy(); srv.close();
});

test("BUG-015/058-060/084-089: wizard preview, LM Studio summary, owner feedback", async () => {
  const html = fs.readFileSync(new URL("../src/easy/ui/wizard.html", import.meta.url), "utf8");
  const script = html.split("<script>")[1].split("</script>")[0];
  const elements = {};
  const element = (id) => elements[id] ??= { addEventListener(evt, cb) { this[evt] = cb; }, style: {}, value: "", disabled: false, innerHTML: "", textContent: "" };
  const ctx = { URLSearchParams, location: { search: "" }, sessionStorage: { getItem() {} }, document: { getElementById: element, querySelector: element }, setInterval() {} };
  vm.runInNewContext(script, ctx);
  vm.runInNewContext("D={lmStudio:{detected:false,models:[]},sellerLimits:{},buyerCaps:{},configured:true}", ctx);
  element("mBuy").checked = false;
  element("mSell").checked = false;
  element("mBuy").input();
  assert.match(element("summary").innerHTML, /Choose buy, sell or both/);
});
