import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createRequire } from "node:module";
import { ethers } from "ethers";

import { createOpenAiProxy } from "../src/easy/proxy.js";
import { setMining } from "../src/easy/seller-control.js";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { priceRef, publicArgs, reference } from "../src/market.js";
import { signOffer } from "../src/sig.js";

const require = createRequire(import.meta.url);
const MM = require("../../worker/lib/mining-mode.cjs");
const C = require("../../worker/lib/config.cjs");
const pricing = JSON.parse(fs.readFileSync(new URL("../../hub/pricing.json", import.meta.url), "utf8"));

function tmpEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-fix-test-"));
  const env = { ...process.env, COD_WORKER_DIR: dir };
  return { dir, env };
}

// =========================================================================
// B1. febx69 Mining Mode bug fixes
// =========================================================================

test("Issue #9 (febx69 #1): Mining Mode samples VRAM baseline BEFORE pausing, so fast-freeing miners pass immediately", async () => {
  const { env } = tmpEnv();
  C.write("config.json", {
    mining: { enabled: true, pauseCmd: ["echo", "pause"], resumeCmd: ["echo", "resume"], maxLoadSec: 1, resumeDelaySec: 0 },
  }, env);
  let minerPaused = false;
  const mm = new MM.MiningMode({
    env,
    execFn: async (_bin, args) => {
      if (args[0] === "pause") minerPaused = true;
      if (args[0] === "resume") minerPaused = false;
      return { ok: true };
    },
    // Before pause: 100 MB free. Immediately after pause: stable 800 MB free (< 1024 MB threshold).
    vramFn: async () => (minerPaused ? 800 : 100),
    sleep: async () => {},
  });
  const res = await mm.beginJob();
  assert.equal(res.ok, true, `expected beginJob to succeed immediately, got ${JSON.stringify(res)}`);
  assert.equal(mm.paused, true);
  await mm.endJob({ ok: true });
  assert.equal(mm.paused, false);
});

test("Issue #9 (febx69 #2): runCommandSync and setMining refuse shells and shell operators", async () => {
  const marker = path.join(os.tmpdir(), "cod-mining-shell-marker-" + process.pid + "-" + Date.now());
  try { fs.unlinkSync(marker); } catch {}

  const r1 = MM.runCommandSync(["bash", "-c", `touch ${marker}`]);
  assert.equal(r1.ok, false);
  assert.equal(fs.existsSync(marker), false, "bash -c must never execute in runCommandSync");

  const r2 = MM.runCommandSync(["/usr/bin/env", "echo; touch " + marker]);
  assert.equal(r2.ok, false);
  assert.equal(fs.existsSync(marker), false, "shell operators must be refused in runCommandSync");

  // setMining must reject shell commands at save time
  const { env } = tmpEnv();
  assert.throws(
    () => setMining({ env }, { enabled: true, pauseCmd: ["echo", "ok"], resumeCmd: ["bash", "-c", "touch /tmp/nope"] }),
    (e) => e.code === "bad_mining" && /must not be a shell/i.test(e.message)
  );
  assert.throws(
    () => setMining({ env }, { enabled: false, pauseCmd: ["myminer", "--pause; rm -rf /"] }),
    (e) => e.code === "bad_mining" && /shell operators/i.test(e.message)
  );
});

test("Issue #9 (febx69 #3): disabling Mining Mode mid-job still resumes the paused miner on job end and watchdog", async () => {
  // Case A: endJob resumes even after enabled becomes false
  {
    const { env } = tmpEnv();
    C.write("config.json", {
      mining: { enabled: true, pauseCmd: ["echo", "pause"], resumeCmd: ["echo", "resume"], maxLoadSec: 2, resumeDelaySec: 5 },
    }, env);
    const calls = [];
    const mm = new MM.MiningMode({
      env,
      execFn: async (_bin, args) => { calls.push(args[0]); return { ok: true }; },
      vramFn: async () => null,
      sleep: async () => {},
    });
    const b = await mm.beginJob();
    assert.equal(b.ok, true);
    assert.equal(mm.paused, true);
    // Disable Mining Mode mid-job
    C.write("config.json", {
      mining: { enabled: false, pauseCmd: ["echo", "pause"], resumeCmd: ["echo", "resume"], maxLoadSec: 2, resumeDelaySec: 5 },
    }, env);
    await mm.endJob({ ok: true });
    assert.equal(mm.paused, false, "miner must be resumed on endJob even when Mining Mode was disabled mid-job");
    assert.deepEqual(calls, ["pause", "resume"]);
  }

  // Case B: watchdog resumes even after enabled becomes false
  {
    const { env } = tmpEnv();
    C.write("config.json", {
      mining: { enabled: true, pauseCmd: ["echo", "pause"], resumeCmd: ["echo", "resume"], maxLoadSec: 2, watchdogMin: 1 },
    }, env);
    let nowMs = 1_000_000;
    const calls = [];
    const mm = new MM.MiningMode({
      env,
      now: () => nowMs,
      execFn: async (_bin, args) => { calls.push(args[0]); return { ok: true }; },
      vramFn: async () => null,
      sleep: async () => {},
    });
    await mm.beginJob();
    assert.equal(mm.paused, true);
    C.write("config.json", {
      mining: { enabled: false, pauseCmd: ["echo", "pause"], resumeCmd: ["echo", "resume"], maxLoadSec: 2, watchdogMin: 1 },
    }, env);
    nowMs += 3 * 60_000; // past 2x watchdogMin
    await mm.watchdog();
    assert.equal(mm.paused, false, "watchdog must resume a paused miner even after Mining Mode was disabled");
    assert.deepEqual(calls, ["pause", "resume"]);
  }
});

// =========================================================================
// B2. OmarElsiry OpenClaw streaming proxy bug fixes
// =========================================================================

async function runProxySample(deltas, { tools = false, text = "Good morning", finalTools = null } = {}) {
  const fn = { name: "lookup", arguments: '{"city":"Cairo"}' };
  const call = { id: "c1", type: "function", function: fn };
  const resultTools = finalTools || (tools ? [call] : null);
  const result = {
    type: "text",
    model: "local-demo",
    text: tools && !text ? "" : text,
    ...(resultTools ? { tool_calls: resultTools, finish_reason: "tool_calls" } : { finish_reason: "stop" }),
  };
  const buyer = {
    runJob: async (_tool, _args, opt) => {
      for (const d of deltas) opt.onDelta(d);
      return { status: "Paid", result };
    },
  };
  const proxy = createOpenAiProxy({ buyer, autoRefund: false });
  const body = {
    stream: true,
    model: "local-demo",
    messages: [{ role: "user", content: "Hi" }],
    ...(tools ? { tools: [{ type: "function", function: { name: fn.name } }] } : {}),
  };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: "POST",
    url: "/v1/chat/completions",
    headers: { host: "localhost", authorization: ["Bearer", proxy.token].join(" ") },
  });
  let raw = "";
  await proxy.server.listeners("request")[0](req, {
    writeHead(n) { if (n !== 200) throw Error(String(n)); },
    write(s) { raw += s; },
    end(s) { raw += s || ""; },
  });
  const events = raw.split("\n").filter((x) => x.startsWith("data: {")).map((x) => JSON.parse(x.slice(6)));
  const choices = events.filter((e) => Array.isArray(e.choices) && e.choices[0]).map((e) => e.choices[0]);
  const errors = events.filter((e) => e.error).map((e) => e.error);
  const seenText = choices.map(({ delta: d }) => d.content || "").join("");
  const seenTools = new Map();
  for (const { delta: d } of choices) {
    for (const tc of d.tool_calls || []) {
      const idx = tc.index ?? 0;
      const cur = seenTools.get(idx) || { id: "", name: "", arguments: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      seenTools.set(idx, cur);
    }
  }
  return {
    raw,
    finishReason: choices.at(-1)?.finish_reason ?? null,
    seenText,
    seenTools,
    errors,
    done: raw.includes("[DONE]"),
  };
}

test("Issue #9 (OmarElsiry): OpenClaw proxy reconciles interrupted streams (text, reasoning prelude, tool calls, Arabic, multi-tool, mismatch, progress)", async () => {
  // 1. Controls + interrupted text + reasoning prelude
  const noLive = await runProxySample([]);
  assert.equal(noLive.finishReason, "stop");
  assert.equal(noLive.seenText, "Good morning");
  assert.equal(noLive.done, true);

  const complete = await runProxySample([{ content: "Good morning" }]);
  assert.equal(complete.finishReason, "stop");
  assert.equal(complete.seenText, "Good morning");

  const resume = await runProxySample([{ content: "Good " }]);
  assert.equal(resume.finishReason, "stop");
  assert.equal(resume.seenText, "Good morning");

  const prelude = await runProxySample([{ reasoning: "internal fixture" }]);
  assert.equal(prelude.finishReason, "stop");
  assert.equal(prelude.seenText, "Good morning");
  assert.equal(prelude.raw.includes("internal fixture"), false, "reasoning must stay out of reply");

  // 2. Interrupted tool-call JSON
  const partialCall = { index: 0, id: "c1", type: "function", function: { name: "lookup", arguments: '{"city":' } };
  const toolRes = await runProxySample([{ tool_calls: [partialCall] }], { tools: true, text: "" });
  assert.equal(toolRes.finishReason, "tool_calls");
  assert.equal(toolRes.seenTools.get(0).arguments, '{"city":"Cairo"}');
  assert.equal(toolRes.done, true);

  // 3. Arabic UTF-8 text prefix reconciliation
  const arabic = await runProxySample([{ content: "صباح " }], { text: "صباح الخير" });
  assert.equal(arabic.finishReason, "stop");
  assert.equal(arabic.seenText, "صباح الخير");

  // 4. Two tool calls at different cut points
  const finalTwo = [
    { id: "c1", type: "function", function: { name: "lookup", arguments: '{"city":"Cairo"}' } },
    { id: "c2", type: "function", function: { name: "weather", arguments: '{"unit":"C"}' } },
  ];
  const twoRes = await runProxySample([
    { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "lookup", arguments: '{"city":"Cai' } }] },
    { tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "wea", arguments: "" } }] },
  ], { tools: true, text: "", finalTools: finalTwo });
  assert.equal(twoRes.finishReason, "tool_calls");
  assert.equal(twoRes.seenTools.get(0).arguments, '{"city":"Cairo"}');
  assert.equal(twoRes.seenTools.get(1).name, "weather");
  assert.equal(twoRes.seenTools.get(1).arguments, '{"unit":"C"}');

  // 5. Diverged text prefix signals stream_mismatch error (no normal stop)
  const diverged = await runProxySample([{ content: "Goodbye " }], { text: "Good morning" });
  assert.equal(diverged.errors.length, 1);
  assert.equal(diverged.errors[0].code, "stream_mismatch");
  assert.equal(diverged.finishReason, null);
  assert.equal(diverged.done, true);

  // 6. Progress heartbeat frames become SSE comments, never leak into content, and don't suppress fallback
  const prog = await runProxySample([{ type: "progress", phase: "prompt", pct: 40 }, { type: "progress", phase: "generating", tokens: 3, pct: 10 }]);
  assert.equal(prog.finishReason, "stop");
  assert.equal(prog.seenText, "Good morning");
  assert.ok(prog.raw.includes(": cod progress prompt 40%"));
  assert.ok(prog.raw.includes(": cod progress generating 10% 3tok"));
});

// =========================================================================
// A2 + A4. Provider fit-based bidding + capped-output pricing
// =========================================================================

test("A2 + A4: Provider declines unfinishable bids with reason 'deadline' and prices capped output fairly while remaining backward-compatible", async () => {
  const provWallet = ethers.Wallet.createRandom();
  const buyerWallet = ethers.Wallet.createRandom();
  const sent = [];
  const p = Object.create(ProviderNode.prototype);
  p.name = "slow-prov";
  p.signer = provWallet;
  p.address = provWallet.address;
  p.cfg = { chainId: 31337 };
  p.pricing = pricing;
  p.book = { ingest: (m) => m };
  p.isKnownBuyer = () => false;
  p.stats = { bidsSeen: 0, accepted: 0, declinedLow: 0, declinedModel: 0 };
  p.perf = { "slow-27b": 2.6 };
  p.decodePerf = { "slow-27b": 2.6 };
  p.promptPerf = { "slow-27b": 26 };
  p.askRatio = () => 1.0;
  p.policy = () => ({ allowedJobTypes: ["llm_chat"] });
  p.capsNow = { runnable: ["llm_chat"], config: { backends: { lmstudio: { enabled: true } } }, backends: { lmstudio: { ok: true, models: ["slow-27b"] } } };
  p.gate = { check: () => null };
  p.gaming = null;
  p.mining = null;
  p.modelFor = () => ({ id: "slow-27b" });
  p.buyerRep = async () => ({ challengesLost: 0 });
  p.maxBuyerLostChallenges = 5;
  p.accepted = new Map();
  p.pruneAccepted = () => {};
  p.encrypt = false;
  p.attestationReport = () => null;
  p.bidAddrs = () => [];
  p.log = () => {};
  p.p2p = {
    peerId: "12D3KooWSlowProv",
    addrs: () => [],
    request: async (_peer, _proto, msg) => { sent.push(msg); return { ok: true }; },
  };

  // 1. Huge 10K-token prompt (35000 chars) + 2048 max_tokens on 600s deadline -> cannot finish -> signed decline reason "deadline"
  const bigBid = await signOffer(buyerWallet, {
    v: 1, kind: "bid", bidId: "b_big", peerId: "12D3KooWBuyer", wallet: buyerWallet.address, chainId: 31337,
    tool: "llm_chat", price: { max_tokens: 2048, input_chars: 35000 }, maxPriceUsd: 0.02, deadlineSec: 600,
    expiresAt: Date.now() + 30000, ts: Date.now(),
  });
  await p.onMarket(bigBid);
  assert.equal(p.stats.declinedDeadline, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "decline");
  assert.equal(sent[0].reason, "deadline");

  // 2. Short prompt (200 chars) + 2048 max_tokens on 600s deadline -> fits with capped output (~1188 tokens) -> priced on capped output!
  sent.length = 0;
  const shortArgs = { messages: [{ role: "user", content: "x".repeat(200) }], max_tokens: 2048 };
  const fullRef = reference(pricing, "llm_chat", { ...shortArgs, model: "slow-27b" });
  const shortBid = await signOffer(buyerWallet, {
    v: 1, kind: "bid", bidId: "b_cap", peerId: "12D3KooWBuyer", wallet: buyerWallet.address, chainId: 31337,
    tool: "llm_chat", price: publicArgs("llm_chat", shortArgs), maxPriceUsd: 0.02, deadlineSec: 600,
    expiresAt: Date.now() + 30000, ts: Date.now(),
  });
  await p.onMarket(shortBid);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "accept");
  assert.ok(sent[0].cappedMaxTokens < 2048 && sent[0].cappedMaxTokens >= 512);
  assert.ok(sent[0].priceUsd < fullRef.refUsd, `capped price ${sent[0].priceUsd} must be less than uncapped ref ${fullRef.refUsd}`);
  // Backward compatibility: acc.price still matches buyer's pinned() publicArgs!
  const b = Object.create(Buyer.prototype);
  b.pricing = pricing;
  const pinned = b.pinned("llm_chat", reference(pricing, "llm_chat", shortArgs), sent[0].model, { price: sent[0].price }, {});
  assert.ok(pinned, "accept must remain compatible with Buyer.pinned()");
});

// =========================================================================
// A3. Buyer progress heartbeat routing & stall detection
// =========================================================================

test("A3: Buyer routes progress heartbeats to onProgress/onUpdate (not onDelta) and surfaces stalls without auto-refunding", async () => {
  const buyerWallet = ethers.Wallet.createRandom();
  const provWallet = ethers.Wallet.createRandom();
  const result = { type: "text", model: "demo", text: "ok" };
  const bytes = ethers.toUtf8Bytes(JSON.stringify(result));
  const resultHash = ethers.keccak256(bytes);
  const specHash = ethers.id("spec");
  const receipt = await signOffer(provWallet, {
    v: 1, kind: "receipt", jobId: "42", tool: "llm_chat", model: "demo", specHash, resultHash,
    wallet: provWallet.address, peerId: "12D3KooWProv", chainId: 31337, ts: Date.now(),
  });

  const deltas = [];
  const progresses = [];
  const updates = [];
  const b = Object.create(Buyer.prototype);
  b.signer = buyerWallet;
  b.cfg = { chainId: 31337, escrow: "0x0000000000000000000000000000000000000099" };
  b.pricing = pricing;
  b.offers = new Map();
  b.jobs = new Map([["42", {}]]);
  b.commitmentVisible = () => true;
  b.log = () => {};
  b.p2p = {
    peerId: "12D3KooWBuyer",
    requestStream: async (_peer, _proto, _req, { onFrame }) => {
      onFrame({ delta: { type: "progress", phase: "prompt", pct: 50 } });
      // Pause longer than stallTimeoutMs (120ms) to trigger stall detection
      await new Promise((r) => setTimeout(r, 180));
      onFrame({ delta: { content: "ok" } });
      return { jobId: "42", resultHash, receipt, result };
    },
  };
  b.waitForCommittedJob = async () => ({ status: 2n, resultHash, provider: provWallet.address, buyer: buyerWallet.address, amount: 1000n, disputeUntil: 0n, tipBps: 200n });
  b.openDelivery = async (r) => r;
  b.checkCommitmentFinality = async () => ({ ok: true });
  b.audit = { check: async () => ({ ok: true }), record: () => {} };
  b.gas = { release: async () => ({ hash: "0xrel" }) };
  b.c = { escrow: { jobs: async () => ({ status: 2n, resultHash }), disputable: async () => false, tipRecipient: async () => ethers.ZeroAddress } };
  b.ackDelivery = () => {};
  b.saveReceipt = () => {};

  const out = await b.deliver(
    { peerId: "12D3KooWProv", addrs: [], wallet: provWallet.address },
    { tool: "llm_chat", args: { model: "demo", messages: [{ role: "user", content: "hi" }] }, priceUsd: 0.001, wallet: provWallet.address, specHash, requireEncryption: false, llmStream: true },
    "42",
    {
      release: false,
      deadline: Math.floor(Date.now() / 1000) + 600,
      stallTimeoutMs: 120,
      onDelta: (d) => deltas.push(d),
      onProgress: (p) => progresses.push(p),
      onUpdate: (u) => updates.push(u),
    }
  );
  assert.equal(out.result.text, "ok");
  assert.deepEqual(deltas, [{ content: "ok" }], "progress frames must not be forwarded to onDelta");
  assert.ok(progresses.some((p) => p.type === "progress" && p.phase === "prompt"));
  assert.ok(progresses.some((p) => p.type === "stall"), "expected stall event when heartbeats stop");
  assert.ok(updates.some((u) => u.status === "Stalled"), "expected Stalled status update");
});
