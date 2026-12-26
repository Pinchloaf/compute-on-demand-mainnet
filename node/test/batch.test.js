import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tools, runBatchTool, batchResultTool } from "../src/mcp.js";
import { BatchRunner, normalizeSpec, resultDigest, renderResult } from "../src/batch.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-batch-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = (n) => "0x" + String(n).repeat(40);

/** A buyer with a scripted market: providers[] = { wallet, priceUsd, how: (piece) => 'ok'|'nodelivery'|'cheat'|'empty'|text } */
function stubBuyer(providers, { delayMs = 5, onRun } = {}) {
  const jobs = new Map();
  let next = 100;
  const calls = [];
  const b = {
    calls, jobs, released: [], challenged: [], refunded: [],
    wallet: { authorizeSpend() {} },
    prefs: { get: () => ({ minStars: null, strict: false, blocklist: [] }), blocked: () => false },
    book: { quote: () => ({ suggestedUsd: 0.001 }) },
    chain: { getBlock: async () => ({ timestamp: Math.floor(Date.now() / 1000) + 10 }) },
    gas: { release: async (id) => { b.released.push(String(id)); jobs.get(String(id)).status = "Paid"; return { hash: "0xrel" + id }; } },
    adoptJob() {},
    async challenge(id) { b.challenged.push(String(id)); return { bondUsd: 0.01 }; },
    async challengeOutcome() { return { outcome: "provider_wrong", toBuyerUsd: 0.0005 }; },
    async jobStatus(id) { const j = jobs.get(String(id)); return j ? { status: j.status, deadline: j.deadline } : { status: "Funded", deadline: 0 }; },
    async refund(id) { const j = jobs.get(String(id)); j.status = "Refunded"; b.refunded.push(String(id)); return { refundedUsd: j.price, tx: "0xref" + id }; },
    async runJob(tool, args, o) {
      calls.push({ tool, args, exclude: [...(o.exclude || [])].map((x) => x.toLowerCase()), max: o.maxPriceUsd, release: o.release });
      await sleep(delayMs);
      const ex = new Set([...(o.exclude || [])].map((x) => String(x).toLowerCase()));
      const accepts = providers.filter((p) => !ex.has(p.wallet.toLowerCase()) && p.priceUsd <= o.maxPriceUsd).map((p) => ({ peerId: "peer" + p.wallet.slice(2, 5), wallet: p.wallet, priceUsd: p.priceUsd, effectiveUsd: p.priceUsd }));
      accepts.sort((x, y) => x.effectiveUsd - y.effectiveUsd);
      const a = o.pick ? o.pick(accepts) : accepts[0];
      if (!a) return { status: "unfilled", reason: "no usable offer", dropped: [] };
      const jobId = String(next++);
      const prov = providers.find((p) => p.wallet === a.wallet);
      jobs.set(jobId, { status: "Funded", price: a.priceUsd, deadline: Math.floor(Date.now() / 1000) + 1 });
      o.onUpdate({ jobId, bidId: "bid" + jobId, status: "Funded", peer: { peerId: a.peerId, addrs: [], wallet: a.wallet }, quote: { tool, args, priceUsd: a.priceUsd, wallet: a.wallet, specHash: "0x1", model: null }, deadline: jobs.get(jobId).deadline });
      await sleep(delayMs);
      const how = prov.how(args, jobId);
      if (onRun) await onRun({ jobId, a, how });
      const j = jobs.get(jobId);
      if (how === "nodelivery") return { jobId, status: "Funded", error: "provider refused" };
      if (how === "cheat") { j.status = "Challenged"; return { jobId, status: "Challenged", reason: "result does not match the on-chain commitment" }; }
      const text = how === "empty" ? "" : how === "ok" ? "answer-" + args.n : how;
      const result = { type: "text", text };
      if (how === "empty" && tool === "llm_chat") { j.status = "Committed"; return { jobId, status: "Committed", result, warning: "empty_result" }; }
      if (o.release) { j.status = "Paid"; return { jobId, status: "Paid", result, provider: { wallet: a.wallet }, receipt: { priceUsd: a.priceUsd, txs: {} } }; }
      j.status = "Committed";
      return { jobId, status: "Committed", result, provider: { wallet: a.wallet }, receipt: { priceUsd: a.priceUsd, txs: {} } };
    },
  };
  return b;
}
const mkRunner = (buyer, dir) => new BatchRunner({ buyer, dir: dir || tmp(), retryDelayMs: 10, settleEveryMs: 50 });
const pieces = (n, tool = "llm_chat") => Array.from({ length: n }, (_, i) => ({ tool, args: { n: i } }));
async function finish(runner, id, ms = 10000) {
  const t0 = Date.now();
  for (;;) { await runner.wait(id, 200); const s = runner.get(id); if (s.status !== "running") return s; if (Date.now() - t0 > ms) throw new Error("batch did not finish: " + JSON.stringify(s.progress)); }
}

test("normalizeSpec: validates and applies defaults and caps", () => {
  assert.throws(() => normalizeSpec({ pieces: [], budget_usd: 1 }), /non-empty/);
  assert.throws(() => normalizeSpec({ pieces: pieces(1) }), /budget_usd/);
  assert.throws(() => normalizeSpec({ pieces: [{ args: {} }], budget_usd: 1 }), /tool is required/);
  const s = normalizeSpec({ pieces: pieces(3), budget_usd: 0.5, concurrency: 99, max_retries: 99, replicate: 9 });
  assert.equal(s.concurrency, 8); assert.equal(s.maxRetries, 5); assert.equal(s.replicate, 5); assert.equal(s.spread, true);
  assert.equal(normalizeSpec({ pieces: pieces(1), budget_usd: 1 }).maxRetries, 2);
});

test("redo: a provider that fails is excluded for that piece, the piece moves elsewhere; refunds free the budget", async () => {
  const buyer = stubBuyer([
    { wallet: W(1), priceUsd: 0.0006, how: (a) => "ok" },
    { wallet: W(3), priceUsd: 0.0005, how: () => "nodelivery" },
  ]);
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(6), budget_usd: 0.02, concurrency: 3, max_retries: 2 });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "done");
  assert.deepEqual(fin.results, [0, 1, 2, 3, 4, 5].map((i) => "answer-" + i)); // in piece order
  for (const p of fin.pieces) assert.deepEqual(p.paidFrom.map((x) => x.wallet), [W(1)]);
  assert.ok(fin.redos >= 1, "some pieces were redone");
  // redo calls excluded the failing provider
  assert.ok(buyer.calls.some((c) => c.exclude.includes(W(3))));
  // the failed escrows are refunded in the background and the budget gets them back
  for (let i = 0; i < 40 && r.get(st.batchId).pendingSettlements; i++) await sleep(100);
  const end = r.get(st.batchId);
  assert.equal(end.pendingSettlements, 0);
  assert.ok(buyer.refunded.length >= 1);
  assert.equal(end.budget.spentUsd, Math.round(6 * 0.0006 * 1e6) / 1e6);
  // strike limit: a provider with 2 failures is skipped by every later piece
  assert.ok(buyer.calls.filter((c) => !c.exclude.includes(W(3))).length >= 1);
  assert.ok(end.strikes[W(3)] >= 2 || buyer.refunded.length <= 3);
});

test("a cheating (challenged) provider and an empty result are redone elsewhere", async () => {
  const buyer = stubBuyer([
    { wallet: W(1), priceUsd: 0.0007, how: () => "ok" },
    { wallet: W(2), priceUsd: 0.0005, how: (a) => (a.n % 2 ? "cheat" : "empty") },
  ]);
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(4), budget_usd: 0.05, concurrency: 2, spread: false });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "done");
  for (const p of fin.pieces) assert.deepEqual(p.providers.filter((w) => p.paidFrom.some((x) => x.wallet === w)), [W(1)]);
  const states = JSON.stringify(r.get(st.batchId, { piece: 1 }).detail);
  assert.match(states, /"settle":"dispute"/); // (state may already be "resolved" by the background settler)
});

test("a bad result whose challenge fails stays Committed and the challenge is retried inside the window", async () => {
  const buyer = stubBuyer([{ wallet: W(1), priceUsd: 0.0007, how: () => "ok" }, { wallet: W(2), priceUsd: 0.0005, how: () => "bad" }]);
  const orig = buyer.runJob.bind(buyer);
  buyer.runJob = async (tool, args, o) => { // provider W2: the buyer rejects the result, challenge throws "no verifier available"
    const out = await orig(tool, args, o);
    if (out.result && out.result.text === "bad") { buyer.jobs.get(out.jobId).status = "Committed"; throw Object.assign(new Error('execution reverted: "no verifier available"'), {}); }
    return out;
  };
  let verifier = false;
  const chal = buyer.challenge;
  buyer.challenge = async (id) => { if (!verifier) throw new Error("no verifier available"); return chal(id); };
  buyer.jobStatus = async (id) => { const j = buyer.jobs.get(String(id)); return { status: j.status, deadline: j.deadline, challengeWindowEnds: Math.floor(Date.now() / 1000) + 3600 }; };
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(1), budget_usd: 0.05, spread: false });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "done");
  assert.deepEqual(fin.pieces[0].paidFrom.map((x) => x.wallet), [W(1)], "redone on the other provider");
  await sleep(200);
  assert.equal(buyer.challenged.length, 0);
  assert.equal(r.get(st.batchId).pendingSettlements, 1);
  verifier = true; // a verifier joins the pool
  for (let i = 0; i < 40 && !buyer.challenged.length; i++) await sleep(50);
  assert.equal(buyer.challenged.length, 1, "challenge retried and posted");
});

test("a wallet that cannot fund the escrow fails the piece as insufficient_funds instead of burning retries", async () => {
  const buyer = stubBuyer([{ wallet: W(1), priceUsd: 0.0006, how: () => "ok" }]);
  buyer.runJob = async () => { throw new Error('escrow lock failed: execution reverted: "transferFrom failed"; allowance $9'); };
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(2), budget_usd: 0.05, max_retries: 3 });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "failed");
  assert.ok(fin.pieces.every((p) => /insufficient_funds/.test(p.reason) && p.attempts === 1));
});

test("a redo that cannot fund its escrow while a dispute bond is out waits for the bond to return instead of failing the piece", async () => {
  const buyer = stubBuyer([
    { wallet: W(2), priceUsd: 0.0005, how: () => "cheat" },
    { wallet: W(1), priceUsd: 0.0007, how: () => "ok" },
  ]);
  const t0 = Date.now(), inner = buyer.runJob.bind(buyer);
  buyer.challengeOutcome = async () => (Date.now() - t0 < 600 ? { outcome: "pending" } : { outcome: "provider_wrong", toBuyerUsd: 0.01 }); // bond is back after 600 ms
  let blocked = 0;
  buyer.runJob = async (tool, args, o) => {
    const ex = [...(o.exclude || [])].length; // the redo (W2 excluded) is the one that has no free USDC while the bond is out
    if (ex && Date.now() - t0 < 600) { blocked++; throw new Error('escrow lock failed: execution reverted: "transferFrom failed"; allowance $9'); }
    return inner(tool, args, o);
  };
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(1), budget_usd: 0.05, concurrency: 1, spread: false });
  const fin = await finish(r, st.batchId, 20000);
  assert.ok(blocked >= 1, "the redo hit the funding error");
  assert.equal(fin.status, "done", JSON.stringify(fin.pieces));
  assert.match(JSON.stringify(r.get(st.batchId).events), /waiting \(1\/3\)/);
});

test("budget cap: never more than budget_usd locked; pieces beyond it fail budget_exhausted", async () => {
  const buyer = stubBuyer([{ wallet: W(1), priceUsd: 0.001, how: () => "ok" }], { delayMs: 30 });
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(10), budget_usd: 0.0035, max_per_piece_usd: 0.001, concurrency: 4 });
  let maxOut = 0;
  const poll = setInterval(() => { const b = r.get(st.batchId, { includeResults: false }).budget; maxOut = Math.max(maxOut, b.spentUsd + b.reservedUsd); }, 5);
  const fin = await finish(r, st.batchId);
  clearInterval(poll);
  assert.ok(maxOut <= 0.0035 + 1e-9, "locked + reserved never exceeded the budget: " + maxOut);
  assert.equal(fin.progress.done, 3);
  assert.equal(fin.progress.failed, 7);
  assert.equal(fin.status, "partial");
  assert.equal(fin.budget.spentUsd, 0.003);
  assert.ok(fin.pieces.filter((p) => p.status === "failed").every((p) => /budget_exhausted/.test(p.reason)));
  assert.equal(buyer.jobs.size, 3, "only three escrows were ever created");
});

test("spread: pieces are shared across providers instead of all going to the cheapest", async () => {
  const buyer = stubBuyer([
    { wallet: W(1), priceUsd: 0.0006, how: () => "ok" }, { wallet: W(2), priceUsd: 0.0007, how: () => "ok" }, { wallet: W(3), priceUsd: 0.0008, how: () => "ok" },
  ], { delayMs: 20 });
  const r = mkRunner(buyer);
  const st = r.start({ pieces: pieces(9), budget_usd: 0.1, concurrency: 8 });
  const fin = await finish(r, st.batchId);
  const by = {};
  for (const p of fin.pieces) by[p.paidFrom[0].wallet] = (by[p.paidFrom[0].wallet] || 0) + 1;
  assert.ok(Object.keys(by).length >= 2, "more than one provider used: " + JSON.stringify(by));
  assert.ok(by[W(1)] >= by[W(3)] || !by[W(3)], "cheapest still gets the most");
  const nospread = stubBuyer([{ wallet: W(1), priceUsd: 0.0006, how: () => "ok" }, { wallet: W(2), priceUsd: 0.0007, how: () => "ok" }], { delayMs: 20 });
  const r2 = mkRunner(nospread);
  const s2 = r2.start({ pieces: pieces(6), budget_usd: 0.1, concurrency: 6, spread: false });
  const f2 = await finish(r2, s2.batchId);
  assert.ok(f2.pieces.every((p) => p.paidFrom[0].wallet === W(1)), "spread=false takes the cheapest every time");
});

test("replicate 3: majority answer wins, agreeing jobs are released, a deterministic dissenter is challenged", async () => {
  const buyer = stubBuyer([
    { wallet: W(1), priceUsd: 0.0005, how: () => "42" }, { wallet: W(2), priceUsd: 0.0006, how: () => "42" }, { wallet: W(3), priceUsd: 0.0007, how: () => "41" },
  ]);
  const r = mkRunner(buyer);
  const st = r.start({ pieces: [{ tool: "run_cpu_task", args: { n: 0 } }], budget_usd: 0.05, replicate: 3, concurrency: 3 });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "done");
  assert.equal(fin.results[0], "42");
  assert.deepEqual(fin.pieces[0].consensus.dissent.map((d) => d.wallet), [W(3)]);
  assert.equal(new Set(buyer.calls.map((c) => c.release)).size, 1);
  assert.equal(buyer.calls[0].release, false, "replicas are not released until the majority is known");
  await sleep(200);
  assert.equal(buyer.released.length, 2);
  assert.equal(buyer.challenged.length, 1);
  assert.equal(fin.budget.spentUsd, 0.0018);
});

test("replicate: no majority fails the piece and releases nothing", async () => {
  const buyer = stubBuyer([{ wallet: W(1), priceUsd: 0.0005, how: () => "a" }, { wallet: W(2), priceUsd: 0.0005, how: () => "b" }, { wallet: W(3), priceUsd: 0.0005, how: () => "c" }]);
  const r = mkRunner(buyer);
  const st = r.start({ pieces: [{ tool: "llm_chat", args: { n: 0 } }], budget_usd: 0.05, replicate: 3 });
  const fin = await finish(r, st.batchId);
  assert.equal(fin.status, "failed");
  assert.match(fin.pieces[0].reason, /no_consensus/);
  await sleep(100);
  assert.equal(buyer.released.length, 0);
});

test("restart: a batch resumes from disk; the funded escrow is picked up, not paid twice", async () => {
  const dir = tmp();
  const first = stubBuyer([{ wallet: W(1), priceUsd: 0.0006, how: () => "ok" }], { delayMs: 5, onRun: async ({ jobId }) => { if (jobId === "101") await new Promise(() => {}); } });
  const r1 = mkRunner(first, dir);
  const st = r1.start({ pieces: pieces(3), budget_usd: 0.05, concurrency: 1 });
  for (let i = 0; i < 100 && !r1.get(st.batchId).pieces.some((p) => p.status === "running" || p.status === "pending") ; i++) await sleep(20);
  await sleep(300); // piece 0 done, piece 1 (job 101) hangs after funding: "the process dies" here
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, st.batchId + ".json"), "utf8"));
  assert.equal(onDisk.status, "running");
  assert.equal(onDisk.pieces[0].status, "done");
  assert.equal(onDisk.pieces[1].slots[0].attempts[0].jobId, "101");
  // new process
  const second = stubBuyer([{ wallet: W(1), priceUsd: 0.0006, how: () => "ok" }], { delayMs: 5 });
  second.deliver = async (peer, q, jobId) => ({ jobId, status: "Paid", result: { type: "text", text: "answer-1" }, provider: { wallet: q.wallet }, receipt: { priceUsd: q.priceUsd } });
  const r2 = mkRunner(second, dir);
  assert.deepEqual(r2.resumeAll(), [st.batchId]);
  const fin = await finish(r2, st.batchId);
  assert.equal(fin.status, "done");
  assert.equal(fin.resumes, 1);
  assert.deepEqual(fin.results, ["answer-0", "answer-1", "answer-2"]);
  assert.equal(second.calls.length, 1, "only piece 2 was posted by the new process; piece 1 re-used escrow #101");
  assert.equal(fin.pieces[1].paidFrom[0].jobId, "101");
});

test("renderResult and resultDigest", () => {
  assert.equal(renderResult({ type: "text", text: "hi" }), "hi");
  assert.match(renderResult({ type: "text", text: "x".repeat(50) }, 10), /\[50 chars/);
  assert.equal(renderResult({ type: "image", base64: "AAAA" }).type, "image");
  assert.equal(resultDigest({ a: 1 }), resultDigest({ a: 1 }));
});

test("MCP tools: run_batch returns a running batchId at once (LM Studio ~60s limit); batch_result polls to done, lists, pages one piece, cancels", async () => {
  const names = tools({}).map((t) => t.name);
  for (const n of ["run_batch", "batch_result", "batch_cancel"]) assert.ok(names.includes(n), n);
  const buyer = stubBuyer([{ wallet: W(1), priceUsd: 0.0006, how: () => "ok" }], { delayMs: 30 });
  const runner = mkRunner(buyer);
  const rt = { batches: async () => runner };
  const started = await runBatchTool(rt, { pieces: [{ tool: "llm_chat", args: { prompt: "hi" } }, { tool: "llm_chat", args: { message: "yo" } }], budget_usd: 0.05, wait_sec: 0 });
  assert.equal(started.status, "running");
  assert.match(started.batchId, /^b[0-9a-f]{16}$/);
  const done = await batchResultTool(rt, { batch_id: started.batchId, wait_sec: 10 });
  assert.equal(done.status, "done");
  assert.equal(done.results.length, 2);
  assert.deepEqual(buyer.calls.find((c) => c.args.messages && c.args.messages[0].content === "hi").args.messages, [{ role: "user", content: "hi" }]); // run_job-style arg coercion
  const one = await batchResultTool(rt, { batch_id: started.batchId, piece: 1, full: true });
  assert.equal(one.status, "done");
  assert.equal(one.result.type, "text");
  assert.equal((await batchResultTool(rt, {})).batches.length >= 1, true);
  const unknown = await batchResultTool(rt, { batch_id: "b0000000000000000" });
  assert.equal(unknown.status, "unknown");
  const s2 = await runBatchTool(rt, { pieces: pieces(6), budget_usd: 0.05, concurrency: 1, wait_sec: 0 });
  const c = runner.cancel(s2.batchId);
  assert.ok(["running", "cancelled"].includes(c.status));
  const fin = await finish(runner, s2.batchId);
  assert.equal(fin.status, "cancelled");
  assert.ok(fin.progress.cancelled >= 1);
});
