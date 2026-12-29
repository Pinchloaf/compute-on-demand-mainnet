"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const S = require("../hub/lib/safety.cjs");
const BK = require("../worker/lib/backends.cjs");
const JOBS = require("../worker/lib/jobs.cjs");

const pricing = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hub", "pricing.json"), "utf8"));

test("A1: jobTimeLimitSec ties worker execution limit to escrow deadline with safety margin and overrides", () => {
  const cfg = { backends: { lmstudio: { enabled: true } } };
  // 600s deadline -> 10% margin (60s) -> 540s
  assert.equal(BK.jobTimeLimitSec(cfg, 600, { tool: "llm_chat" }), 540);
  // 180s deadline -> max(30s, 18s) = 30s margin -> 150s
  assert.equal(BK.jobTimeLimitSec(cfg, 180, { tool: "llm_chat" }), 150);
  // Very tight deadline -> floor 20s
  assert.equal(BK.jobTimeLimitSec(cfg, 25, { tool: "llm_chat" }), 20);
  // Very long deadline -> default hard cap 1800s
  assert.equal(BK.jobTimeLimitSec(cfg, 3600, { tool: "llm_chat" }), 1800);
  // No deadline -> legacy 120s default
  assert.equal(BK.jobTimeLimitSec(cfg, null, { tool: "llm_chat" }), 120);
  // Configurable override in config
  assert.equal(BK.jobTimeLimitSec({ ...cfg, jobTimeLimitSec: 900 }, 2400, { tool: "llm_chat" }), 900);
  assert.equal(BK.jobTimeLimitSec({ backends: { lmstudio: { jobTimeLimitSec: 300 } } }, 600, { tool: "llm_chat" }), 300);
});

test("A2: estimateLlmFit declines jobs that cannot finish before deadline and caps output when partially feasible", () => {
  // Slow host (like 26 pp tok/s, 2.6 tg tok/s) with 10K-token prompt (~35K chars) and 600s deadline (540s usable):
  // prefill = 10000 / 26 = 385s, genBudget = 155s, maxGen = floor(155 * 2.6 * 0.85) = 342 tokens.
  // For max_tokens 2048, minViable = 512 -> 342 < 512 -> does NOT fit!
  const slowLong = JOBS.estimateLlmFit({ inputChars: 35000, maxTokens: 2048, deadlineSec: 600, decodeTps: 2.6, promptTps: 26 });
  assert.equal(slowLong.ok, false);
  assert.ok(slowLong.estTotalSec > slowLong.usableSec);

  // Same slow host with a short prompt (200 chars) and max_tokens 2048 -> prefill ~2s, genBudget ~538s, maxGen ~1188 >= 512 -> fits, capped at ~1188
  const slowShort = JOBS.estimateLlmFit({ inputChars: 200, maxTokens: 2048, deadlineSec: 600, decodeTps: 2.6, promptTps: 26 });
  assert.equal(slowShort.ok, true);
  assert.ok(slowShort.cappedMaxTokens < 2048 && slowShort.cappedMaxTokens >= 512);

  // Fast host (60 tg, 400 pp) fits 10K-token prompt + 2048 output easily with no cap
  const fast = JOBS.estimateLlmFit({ inputChars: 35000, maxTokens: 2048, deadlineSec: 600, decodeTps: 60, promptTps: 400 });
  assert.equal(fast.ok, true);
  assert.equal(fast.cappedMaxTokens, 2048);

  // Unmeasured host uses conservative defaults: normal job fits, extreme 300K-char prompt with 120s deadline does not
  const unmeasuredOk = JOBS.estimateLlmFit({ inputChars: 4000, maxTokens: 1024, deadlineSec: 600 });
  assert.equal(unmeasuredOk.ok, true);
  assert.equal(unmeasuredOk.measured, false);
  const unmeasuredTooBig = JOBS.estimateLlmFit({ inputChars: 300000, maxTokens: 4096, deadlineSec: 120 });
  assert.equal(unmeasuredTooBig.ok, false);
});

test("A4: llm_chat reference price counts input tokens, matches messages and input_chars, and stays backward-compatible", () => {
  const shortMsgs = [{ role: "user", content: "Hi" }];
  const longMsgs = [{ role: "user", content: "x".repeat(40000) }]; // ~10k tokens
  const pShort = S.priceUsd(pricing, "llm_chat", { messages: shortMsgs, max_tokens: 1000 });
  const pLong = S.priceUsd(pricing, "llm_chat", { messages: longMsgs, max_tokens: 1000 });
  const pLongPub = S.priceUsd(pricing, "llm_chat", { input_chars: 40000, max_tokens: 1000 });
  // Base 0.0005 + output 0.0004 + input (10k * 0.0001 = 0.001) = 0.0019
  assert.ok(Math.abs(pLong - 0.0019) < 1e-9, `expected 0.0019, got ${pLong}`);
  assert.equal(pLong, pLongPub);
  assert.ok(pLong > pShort + 0.0009);

  // Cap at usdMax (0.02) still holds
  const pHuge = S.priceUsd(pricing, "llm_chat", { input_chars: 400000, max_tokens: 4096 });
  assert.ok(pHuge <= 0.02);

  // Backward compatibility: older pricing without usdPer1kInputTokens or args without input_chars
  const legacyPricing = { tools: { llm_chat: { usd: 0.0005, usdPer1kTokens: 0.0004, usdMax: 0.02 } } };
  assert.equal(S.priceUsd(legacyPricing, "llm_chat", { input_chars: 40000, max_tokens: 1000 }), 0.0009);
  assert.equal(S.priceUsd(pricing, "llm_chat", { max_tokens: 1000 }), 0.0009);
});

test("A3: worker llm_chat emits periodic progress heartbeats during prompt prefill and generation", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // Simulate 180ms prompt prefill before first token
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" }, finish_reason: null }] })}\n\n`);
          // Simulate 180ms generation before second token + finish
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " world" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 }, timings: { prompt_per_second: 120, prompt_n: 100, predicted_per_second: 25 } })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }, 180);
        }, 180);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const events = [];
    const config = {
      backends: { lmstudio: { enabled: true, url: `http://127.0.0.1:${port}`, defaultModel: "demo-model" } },
      allowRemoteBackends: false,
    };
    const caps = { backends: { lmstudio: { ok: true, models: ["demo-model"], server: "LM Studio" } } };
    const out = await JOBS.runJob(
      { id: "hb1", tool: "llm_chat", timeLimitSec: 30, args: { messages: [{ role: "user", content: "Say hi" }], max_tokens: 64 } },
      { config, caps, policy: { allowedJobTypes: ["llm_chat"] }, perf: {}, promptPerf: { "demo-model": 120 }, heartbeatMs: 60, onDelta: (d) => events.push(d) }
    );
    assert.equal(out.text, "Hello world");
    assert.equal(out.decodeTps, 25);
    assert.equal(out.promptTps, 120);
    const promptHb = events.filter((e) => e.type === "progress" && e.phase === "prompt");
    const genHb = events.filter((e) => e.type === "progress" && e.phase === "generating");
    assert.ok(promptHb.length >= 1, "expected at least one prompt-phase heartbeat");
    assert.ok(genHb.length >= 1, "expected at least one generating-phase heartbeat");
    assert.ok(typeof genHb[0].tokens === "number" && genHb[0].tokens >= 1);
  } finally {
    server.close();
  }
});
