import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { Buyer } from "../src/buyer.js";
import { isEmptyResult } from "../src/batch.js";
import { ResultStore } from "../src/job-results.js";

const require = createRequire(import.meta.url);
const workerJobs = require("../../worker/lib/jobs.cjs");

function mkBuyer(overrides = {}) {
  const b = Object.create(Buyer.prototype);
  b.log = () => {};
  b.jobs = new Map();
  b.providerGasCache = new Map();
  b.failedProviders = new Map();
  b.minProviderEth = ethers.parseEther("0.000005");
  b.c = {
    escrow: {
      jobs: async () => ({ status: 1n, resultHash: ethers.ZeroHash }), // Funded, uncommitted
    },
  };
  Object.assign(b, overrides);
  return b;
}

test("providerHasGas skips zero-ETH providers, accepts funded ones, and caches", async () => {
  let calls = 0;
  const bals = {
    "0x545cba516762b837586413725860e669763a6fd7": ethers.parseEther("0.0000009"),
    "0x1801db6502a9b235e1fdb5c6cd3e078d31d5dced": ethers.parseEther("0.000984"),
  };
  const b = mkBuyer({
    chain: {
      getBalance: async (addr) => {
        calls++;
        return bals[addr.toLowerCase()] ?? 0n;
      },
    },
  });
  assert.equal(await b.providerHasGas("0x545cBa516762b837586413725860E669763a6fd7"), false);
  assert.equal(await b.providerHasGas("0x545cBa516762b837586413725860E669763a6fd7"), false); // cached
  assert.equal(await b.providerHasGas("0x1801dB6502a9B235e1FdB5c6CD3E078D31d5DCeD"), true);
  assert.equal(calls, 2);
});

test("runJob requeues failed funded job to another provider, puts failed provider in cooldown, and revokes stale onDelta", async () => {
  const b = mkBuyer();
  const seenExcludes = [];
  let lateDeltaFn = null;
  let attempt = 0;
  b._runJobSpread = async (_tool, _args, opts) => {
    attempt++;
    seenExcludes.push([...(opts.exclude || [])]);
    if (attempt === 1) {
      lateDeltaFn = opts.onDelta;
      b.jobs.set("101", { peer: { peerId: "peerA", wallet: "0xAAA" } });
      return { jobId: "101", status: "Stalled", priceUsd: 0.001, deadline: 999999 };
    }
    // Simulate stalled provider A emitting a late chunk during attempt 2!
    if (lateDeltaFn) lateDeltaFn({ content: "OLD " });
    if (opts.onDelta) opts.onDelta({ content: "Good day" });
    return { jobId: "102", status: "Paid", verified: true, result: { type: "text", text: "Good day" } };
  };

  const deltas = [];
  const res = await b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, {
    retries: 2,
    backoffMs: 5,
    onDelta: (d) => deltas.push(d.content),
  });

  assert.equal(res.status, "Paid");
  assert.equal(res.jobId, "102");
  assert.equal(res.retries.length, 1);
  assert.equal(res.retries[0].jobId, "101");
  assert.deepEqual(seenExcludes[1], ["peerA", "0xAAA"]);
  assert.ok(b.providerCooldown("0xAAA", "peerA"), "failed provider should be in cooldown");
  assert.deepEqual(deltas, ["Good day"], "late chunk from stalled attempt A must be dropped");
});

test("runJob respects canRetry=false so streaming partial output is never mixed with a second provider", async () => {
  const b = mkBuyer();
  let attempts = 0;
  b._runJobSpread = async () => {
    attempts++;
    b.jobs.set("201", { peer: { peerId: "peerA", wallet: "0xAAA" } });
    return { jobId: "201", status: "Stalled" };
  };
  const res = await b.runJob("llm_chat", { messages: [] }, {
    retries: 3,
    backoffMs: 0,
    canRetry: () => false,
  });
  assert.equal(attempts, 1);
  assert.equal(res.status, "Stalled");
});

test("runJob preserves earlier funded failure info when requeue ends unfilled (Issue #9 #62)", async () => {
  const b = mkBuyer();
  let attempt = 0;
  b._runJobSpread = async () => {
    attempt++;
    if (attempt === 1) {
      b.jobs.set("301", { peer: { peerId: "peerA", wallet: "0xAAA" } });
      return { jobId: "301", status: "Funded", priceUsd: 0.002 };
    }
    return { status: "unfilled", lockedUsd: 0, reason: "no provider accepted; nothing was locked" };
  };
  const res = await b.runJob("run_cpu_task", { task: "wc", input: "hi" }, { retries: 2, backoffMs: 0 });
  assert.equal(res.status, "unfilled");
  assert.equal(res.retries.length, 1);
  assert.equal(res.lockedUsd, 0.002);
  assert.match(res.reason, /job #301/);
  assert.doesNotMatch(res.reason, /nothing was locked/i);
});

test("isEmptyResult accepts valid tool-only llm_chat result (Issue #9 8233568311)", () => {
  assert.equal(isEmptyResult({ type: "text", text: "" }), true);
  assert.equal(isEmptyResult({ type: "text", text: "", tool_calls: [{ id: "1", type: "function", function: { name: "get_weather", arguments: "{}" } }] }), false);
  assert.equal(isEmptyResult({ type: "text", text: null, tool_calls: [{ id: "1", type: "function", function: { name: "get_weather", arguments: "{}" } }] }), false);
});

test("worker SSE handles multi-line data events and throws on mid-stream error event (Issue #9 #41, 8232902116)", async () => {
  let mode = "multiline";
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (mode === "multiline") {
      res.write('data: {"choices":[{"delta":\n');
      res.write('data: {"content":"not "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"broken"},"finish_reason":"stop"}]}\n\n');
      res.write("data: [DONE]\n\n");
    } else {
      res.write('data: {"choices":[{"delta":{"content":"partial fragment"}}]}\n\n');
      res.write('event: error\ndata: {"error":{"message":"OOM during decode"}}\n\n');
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const ctx = {
    config: { backends: { lmstudio: { enabled: true, url: `http://127.0.0.1:${port}` } }, allowPrivateBackends: true },
    caps: { backends: { lmstudio: { models: ["m"] } } },
    policy: { allowedJobTypes: ["llm_chat"] },
    pricing: { maxLlmPromptBytes: 65536, maxLlmTokens: 4096 },
    onDelta: () => {},
  };
  try {
    mode = "multiline";
    const ok = await workerJobs.handlers.llm_chat({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 32 }, ctx);
    assert.equal(ok.text, "not broken");

    mode = "error";
    await assert.rejects(
      () => workerJobs.handlers.llm_chat({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 32 }, ctx),
      (e) => e && e.code === "backend_stream_error" && /OOM during decode/.test(e.message)
    );
  } finally {
    srv.close();
  }
});

test("ResultStore.listOpen(Infinity) returns all >50 open records for refundSweep (Issue #9 #40)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-results-"));
  try {
    const store = new ResultStore(dir);
    for (let i = 1; i <= 55; i++) store.put({ jobId: String(i), status: "Funded", deadline: 100 });
    assert.equal(store.listOpen(Infinity).length, 55);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("release-signing keygen refuses writing through a parent symlink into the repo (Issue #9 #86)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cod-kg-"));
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const linkDir = path.join(tmp, "link-to-repo");
  fs.symlinkSync(repoRoot, linkDir);
  try {
    assert.throws(
      () => execFileSync(process.execPath, [path.join(repoRoot, "scripts/security/release-signing.mjs"), "keygen", "--private-out", path.join(linkDir, "leaked.pem")], { stdio: "pipe" }),
      /inside the repository/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
