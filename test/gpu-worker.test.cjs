"use strict";
// GPU-3/4/5 (Z640 GTX 1070 run): max_tokens must fit the job's time limit at the backend's measured decode rate, otherwise a
// slow GPU model (12B ~25 tok/s) runs past the 120 s limit, the job is aborted and refunded and the GPU time is lost.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const BK = require("../worker/lib/backends.cjs");
const JOBS = require("../worker/lib/jobs.cjs");

async function fakeLlama(tps, { owner = "llamacpp", bodies = [] } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "slow-12b.gguf", owned_by: owner }] }));
      if (req.url === "/props" && owner === "llamacpp") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 }, total_slots: 1 }));
      if (req.url === "/v1/chat/completions") { const j = JSON.parse(b); seen.push(j.max_tokens); bodies.push(j); return res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 39, completion_tokens: 1, total_tokens: 40, prompt_tokens_details: { cached_tokens: 33 } }, timings: { predicted_per_second: tps, cache_n: 33 } })); }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const config = { backends: { lmstudio: { enabled: true, url } } };
  const lms = await BK.probeLmStudio(config.backends.lmstudio, config);
  return { srv, seen, bodies, config, caps: { backends: { lmstudio: lms } } };
}
const job = (max) => ({ id: "j", tool: "llm_chat", args: { messages: [{ role: "user", content: "write a lot" }], max_tokens: max } });
const policy = { allowedJobTypes: ["llm_chat"] };

test("GPU-3: with a measured 25 tok/s, max_tokens 4096 is capped to what fits in 120 s and the result says so", async () => {
  const f = await fakeLlama(25);
  try {
    const r = await JOBS.runJob(job(4096), { config: f.config, caps: f.caps, policy, perf: { "slow-12b.gguf": 25 } });
    assert.ok(f.seen[0] <= 25 * 110, `backend was asked for ${f.seen[0]} tokens: cannot finish inside 120 s at 25 tok/s`);
    assert.equal(r.max_tokens_capped, f.seen[0]);
    assert.equal(r.decodeTps, 25, "decode rate handed back to the provider");
    assert.ok(!JSON.stringify(r).includes("decodeTps"), "decode rate is never serialized into the buyer's result");
  } finally { f.srv.close(); }
});
test("GPU-3: unknown rate or a request that already fits is not changed", async () => {
  const f = await fakeLlama(60);
  try {
    let r = await JOBS.runJob(job(4096), { config: f.config, caps: f.caps, policy });
    assert.equal(f.seen.at(-1), 4096); assert.equal(r.max_tokens_capped, undefined);
    r = await JOBS.runJob(job(256), { config: f.config, caps: f.caps, policy, perf: { "slow-12b.gguf": 25 } });
    assert.equal(f.seen.at(-1), 256); assert.equal(r.max_tokens_capped, undefined);
  } finally { f.srv.close(); }
});
test("GPU-3: timeBudgetTokens", () => {
  assert.equal(JOBS.timeBudgetTokens(null, 120), null);
  assert.equal(JOBS.timeBudgetTokens(0, 120), null);
  assert.equal(JOBS.timeBudgetTokens(25, 120), 2000);
  assert.ok(JOBS.timeBudgetTokens(0.1, 120) >= 64);
});

test("GPU-4/5: llama.cpp backends get cache_prompt:false per request; the buyer's usage carries token counts only (no cached_tokens prefix oracle)", async () => {
  const bodies = [];
  const f = await fakeLlama(50, { bodies });
  try {
    const r = await JOBS.runJob(job(8), { config: f.config, caps: f.caps, policy });
    assert.equal(bodies[0].cache_prompt, false, "prompt-cache reuse must be refused per request");
    assert.deepEqual(r.usage, { prompt_tokens: 39, completion_tokens: 1, total_tokens: 40 });
    assert.ok(!/cached_tokens|cache_n|timings/.test(JSON.stringify(r)), "EXPLOIT: cache-hit counts reach the buyer: " + JSON.stringify(r));
  } finally { f.srv.close(); }
});
test("GPU-4: non-llama.cpp OpenAI-compatible servers do not get the llama.cpp-only field", async () => {
  const bodies = [];
  const f = await fakeLlama(50, { owner: "organization_owner", bodies });
  try {
    await JOBS.runJob(job(8), { config: f.config, caps: f.caps, policy });
    assert.equal(bodies[0].cache_prompt, undefined);
  } finally { f.srv.close(); }
});
test("GPU-5: publicUsage", () => {
  assert.equal(JOBS.publicUsage(null), null);
  assert.deepEqual(JOBS.publicUsage({ prompt_tokens: "5", completion_tokens: 2, extra: { a: 1 } }), { prompt_tokens: 5, completion_tokens: 2 });
});
