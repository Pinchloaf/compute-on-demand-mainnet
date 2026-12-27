// Cluster provider (llama-server --rpc front): health check, dropout watch, probe/catalog wiring, retry cap.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { modelCatalog } from "../src/models.js";
const require = createRequire(import.meta.url);
const CL = require("../../worker/lib/cluster.cjs");
const BK = require("../../worker/lib/backends.cjs");
const JOBS = require("../../worker/lib/jobs.cjs");
const CFG = require("../../worker/lib/config.cjs");
// full default config with the lmstudio backend replaced
const mkConfig = (lm) => { const c = CFG.defaultConfig(); c.backends.lmstudio = { ...c.backends.lmstudio, enabled: true, ...lm }; return c; };

// a fake llama-server front: mode "ok" | "hung" (accepts, never answers) | "healthy-no-decode" | "busy"
async function front(state = { mode: "ok" }) {
  state.canaries = 0;
  const srv = http.createServer((req, res) => {
    const u = req.url;
    if (state.mode === "hung") return; // a front stuck after a lost shard
    if (u === "/health") return res.end(JSON.stringify({ status: "ok" }));
    if (u === "/slots") return res.end(JSON.stringify([{ id: 0, is_processing: state.mode === "busy" }]));
    if (u === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "cluster-model" }] }));
    if (u === "/api/v0/models") { res.statusCode = 404; return res.end("{}"); }
    if (u === "/props") return res.end(JSON.stringify({ total_slots: 1, default_generation_settings: { n_ctx: 8192 }, model_path: "C:\\models\\Qwen3.8-27B-Q4_K_M.gguf" }));
    if (u === "/v1/chat/completions") {
      state.canaries++;
      if (state.mode === "no-decode") return; // /health ok but decoding is stuck
      return res.end(JSON.stringify({ choices: [{ message: { content: "x" }, finish_reason: "length" }], usage: { completion_tokens: 1 } }));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, state, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.closeAllConnections?.() || srv.close() };
}
const cfgOf = (extra = {}) => CL.clusterConfig({ cluster: { workers: ["10.0.0.2:50052"], healthTimeoutMs: 300, canaryTimeoutMs: 1000, cacheMs: 0, ...extra } });

test("clusterConfig: only when enabled, clamps values", () => {
  assert.equal(CL.clusterConfig({}), null);
  assert.equal(CL.clusterConfig({ cluster: { enabled: false } }), null);
  const c = CL.clusterConfig({ cluster: { workers: ["a:1", "", 5], healthTimeoutMs: 1, watchFailures: 99 } });
  assert.deepEqual(c.workers, ["a:1", "5"]);
  assert.equal(c.healthTimeoutMs, 200);
  assert.equal(c.watchFailures, 10);
});

test("check: healthy front passes, canary result is cached", async () => {
  CL.reset();
  const f = await front();
  try {
    const cfg = cfgOf({ canaryMaxAgeMs: 60000 });
    const a = await CL.check({ base: f.base, cfg, model: "cluster-model" });
    assert.equal(a.ok, true);
    assert.equal(a.nodes, 2);
    const b = await CL.check({ base: f.base, cfg, model: "cluster-model" });
    assert.equal(b.ok, true);
    assert.equal(f.state.canaries, 1, "second check reuses the fresh canary");
  } finally { f.close(); }
});

test("check: a hung front (lost shard) fails fast with a clear reason", async () => {
  CL.reset();
  const f = await front({ mode: "hung" });
  try {
    const t0 = Date.now();
    const r = await CL.check({ base: f.base, cfg: cfgOf(), model: "m" });
    assert.equal(r.ok, false);
    assert.match(r.reason, /did not answer/);
    assert.ok(Date.now() - t0 < 2000);
  } finally { f.close(); }
});

test("check: /health ok but decoding stuck is caught by the canary", async () => {
  CL.reset();
  const f = await front({ mode: "no-decode" });
  try {
    const r = await CL.check({ base: f.base, cfg: cfgOf(), model: "m" });
    assert.equal(r.ok, false);
    assert.match(r.reason, /canary did not finish/);
  } finally { f.close(); }
});

test("check: a busy front (all slots processing) is healthy without a new canary once one succeeded", async () => {
  CL.reset();
  const f = await front();
  try {
    const cfg = cfgOf({ canaryMaxAgeMs: 0 });
    assert.equal((await CL.check({ base: f.base, cfg, model: "m" })).ok, true);
    f.state.mode = "busy";
    const r = await CL.check({ base: f.base, cfg, model: "m" });
    assert.equal(r.ok, true);
    assert.equal(r.busy, true);
    assert.equal(f.state.canaries, 1);
  } finally { f.close(); }
});

test("check: front down -> not ok", async () => {
  CL.reset();
  const r = await CL.check({ base: "http://127.0.0.1:1", cfg: cfgOf(), model: "m" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /unreachable/);
});

test("watch: calls onLost once after N failed health checks, stop() silences it", async () => {
  CL.reset();
  const f = await front();
  const cfg = cfgOf({ watchEveryMs: 200, watchFailures: 2 });
  let lost = [];
  const stop = CL.watch({ base: f.base, cfg, onLost: (w) => lost.push(w) });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(lost.length, 0, "healthy front never reports lost");
  f.state.mode = "hung";
  const t0 = Date.now();
  while (!lost.length && Date.now() - t0 < 6000) await new Promise((r) => setTimeout(r, 50));
  assert.equal(lost.length, 1);
  assert.match(lost[0], /shard was probably lost/);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(lost.length, 1, "reported once");
  stop();
  f.close();
  const g = await front();
  let n = 0;
  const stop2 = CL.watch({ base: g.base, cfg, onLost: () => n++ });
  stop2();
  g.state.mode = "hung";
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(n, 0);
  g.close();
});

test("probeLmStudio on a cluster front: ok + cluster info + gguf file; unhealthy -> not ok with reason", async () => {
  CL.reset();
  const f = await front();
  try {
    const config = mkConfig({ url: f.base, defaultModel: "cluster-model", cluster: { workers: ["w:50052"], expectedTokensPerSec: 7, healthTimeoutMs: 300, canaryTimeoutMs: 1000, cacheMs: 0 } });
    const all = await BK.probeAll(config);
    assert.equal(all.lmstudio.ok, true);
    assert.equal(all.lmstudio.cluster.nodes, 2);
    assert.equal(all.lmstudio.details["cluster-model"].file, "Qwen3.8-27B-Q4_K_M.gguf");
    const cat = modelCatalog(all, config);
    assert.equal(cat.llm[0].paramsB, 27);
    assert.equal(cat.llm[0].quant, "Q4_K_M");
    assert.equal(cat.llm[0].tokensPerSec, 7);
    assert.equal(cat.llm[0].contextLength, 8192);
    assert.equal(cat.llm[0].cluster.nodes, 2);
    f.state.mode = "hung";
    const bad = await BK.probeAll(config);
    assert.equal(bad.lmstudio.ok, false);
    assert.match(bad.lmstudio.reason, /cluster unhealthy/);
    assert.deepEqual(BK.runnableTypes(bad).includes("llm_chat"), false);
    assert.equal((await BK.clusterHealth(config)).ok, false);
  } finally { f.close(); }
});

test("a non-cluster config is untouched (no canary, clusterHealth null)", async () => {
  CL.reset();
  const f = await front();
  try {
    const config = mkConfig({ url: f.base });
    const all = await BK.probeAll(config);
    assert.equal(all.lmstudio.ok, true);
    assert.equal(all.lmstudio.cluster, undefined);
    assert.equal(await BK.clusterHealth(config), null);
    assert.equal(f.state.canaries, 0);
  } finally { f.close(); }
});

test("runJob aborts an llm_chat fast when the cluster front hangs mid-job", async () => {
  CL.reset();
  const state = { mode: "ok" };
  // front whose completion hangs forever and whose /health starts failing after the job starts
  const f = await front(state);
  const orig = f.srv.listeners("request")[0];
  f.srv.removeAllListeners("request");
  f.srv.on("request", (req, res) => {
    if (req.url === "/v1/chat/completions" && req.method === "POST") { state.mode = "hung"; return; }
    orig(req, res);
  });
  try {
    const config = mkConfig({ url: f.base, cluster: { workers: ["w:1"], healthTimeoutMs: 300, watchEveryMs: 250, watchFailures: 2 } });
    const t0 = Date.now();
    await assert.rejects(
      JOBS.runJob({ tool: "llm_chat", timeLimitSec: 60, args: { model: "cluster-model", messages: [{ role: "user", content: "hi" }], max_tokens: 20 } }, { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["cluster-model"] } } } }),
      /shard was probably lost|cluster/,
    );
    assert.ok(Date.now() - t0 < 5000, `aborted in ${Date.now() - t0} ms, not the 60 s limit`);
  } finally { f.close(); }
});

test("empty-content retry (thinking model) is skipped when it cannot finish before the time limit", async () => {
  CL.reset();
  let posts = 0;
  const srv = http.createServer((req, res) => {
    if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return res.end("{}"); }
    posts++;
    req.resume();
    setTimeout(() => res.end(JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "thinking..." }, finish_reason: "length" }], usage: { completion_tokens: 50 } })), 600);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const config = mkConfig({ url: `http://127.0.0.1:${srv.address().port}` });
    await assert.rejects(
      JOBS.runJob({ tool: "llm_chat", timeLimitSec: 1, args: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 50 } }, { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"] } } } }),
      /not attempted/,
    );
    assert.equal(posts, 1, "no doomed second generation");
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test("when thinking cannot finish in time the retry switches thinking off and the buyer still gets an answer", async () => {
  CL.reset();
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return res.end("{}"); }
      const j = JSON.parse(b);
      bodies.push(j);
      const off = j.chat_template_kwargs && j.chat_template_kwargs.enable_thinking === false;
      setTimeout(() => res.end(JSON.stringify({ choices: [{ message: off ? { content: "answer" } : { content: "", reasoning_content: "hmm" }, finish_reason: off ? "stop" : "length" }], usage: { completion_tokens: off ? 3 : 50 } })), off ? 10 : 700);
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const config = mkConfig({ url: `http://127.0.0.1:${srv.address().port}` });
    const out = await JOBS.runJob({ tool: "llm_chat", timeLimitSec: 3, args: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 50 } }, { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"] } } } });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].chat_template_kwargs, undefined, "first attempt is the buyer's request unchanged");
    assert.equal(bodies[1].chat_template_kwargs.enable_thinking, false);
    assert.match(JSON.stringify(out), /answer/);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test("a front that drops the connection mid-job gives the buyer a readable error, not 'fetch failed'", async () => {
  CL.reset();
  const srv = http.createServer((req, res) => { req.resume(); setTimeout(() => req.socket.destroy(), 100); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const config = mkConfig({ url: `http://127.0.0.1:${srv.address().port}` });
    await assert.rejects(
      JOBS.runJob({ tool: "llm_chat", timeLimitSec: 20, args: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 50 } }, { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"] } } } }),
      /became unavailable mid-job/,
    );
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

// a FROZEN shard: /health stays 200, the busy slot stops producing tokens
async function frozenFront(progress) {
  const state = { n: 5, progress };
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end("{}");
    if (req.url === "/slots") { if (state.progress) state.n++; return res.end(JSON.stringify([{ id: 0, is_processing: true, next_token: [{ n_decoded: state.n }] }])); }
    if (req.url === "/v1/chat/completions") return; // never answers
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, state, base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.closeAllConnections?.() || srv.close() };
}

test("watch: a frozen shard (health 200, no new token) is reported lost after stallSec; a moving slot is not", async () => {
  CL.reset();
  const cfg = cfgOf({ watchEveryMs: 200, stallSec: 1 });
  const moving = await frozenFront(true);
  let n = 0;
  const stopA = CL.watch({ base: moving.base, cfg, onLost: () => n++ });
  await new Promise((r) => setTimeout(r, 2200));
  stopA();
  assert.equal(n, 0, "token progress means healthy");
  moving.close();
  const frozen = await frozenFront(false);
  const lost = [];
  const stopB = CL.watch({ base: frozen.base, cfg, onLost: (w) => lost.push(w) });
  const t0 = Date.now();
  while (!lost.length && Date.now() - t0 < 6000) await new Promise((r) => setTimeout(r, 50));
  stopB();
  assert.equal(lost.length, 1);
  assert.match(lost[0], /stalled.*frozen/);
  assert.ok(Date.now() - t0 < 4000);
  frozen.close();
});

test("check: a slot that stops producing tokens flips the cluster to unhealthy (no offers) until tokens move again", async () => {
  CL.reset();
  const state = { n: 5, move: false };
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end("{}");
    if (req.url === "/slots") { if (state.move) state.n++; return res.end(JSON.stringify([{ id: 0, is_processing: true, next_token: [{ n_decoded: state.n }] }])); }
    if (req.url === "/v1/chat/completions") { req.resume(); return res.end(JSON.stringify({ choices: [{ message: { content: "x" }, finish_reason: "length" }] })); }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const cfg = cfgOf({ stallSec: 1, cacheMs: 0, failCacheMs: 0, canaryMaxAgeMs: 600000 });
    assert.equal((await CL.check({ base, cfg, model: "m" })).ok, true, "busy but just seen: healthy");
    await new Promise((r) => setTimeout(r, 1200));
    const bad = await CL.check({ base, cfg, model: "m" });
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /no progress for \d+ s/);
    state.move = true; // the shard came back
    assert.equal((await CL.check({ base, cfg, model: "m" })).ok, true);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

// ---------------------------------------------------------------- streaming, partial commit, time-based admission
// a cluster front whose completion STREAMS `total` chunks, one per `everyMs` (a slow cluster); stream:false gets one JSON answer
async function slowFront({ total = 1000, everyMs = 50, reasoningOnly = false, dropAfter = 0, thinkTokens = 0, honorSwitch = true } = {}) {
  const state = { mode: "ok" };
  const f = await front(state);
  const orig = f.srv.listeners("request")[0];
  f.srv.removeAllListeners("request");
  f.srv.on("request", (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") return orig(req, res);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const q = JSON.parse(body);
      f.lastBody = q;
      (f.bodies ||= []).push(q);
      const last = q.messages[q.messages.length - 1];
      const prefilled = last.role === "assistant" && /<\/think>/.test(last.content);
      const switchedOff = honorSwitch && q.chat_template_kwargs && q.chat_template_kwargs.enable_thinking === false;
      const thinks = thinkTokens > 0 && !prefilled && !switchedOff;
      if (!q.stream) return res.end(JSON.stringify({ choices: [{ message: { content: "one shot" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      let i = 0;
      const t = setInterval(() => {
        if (dropAfter && i >= dropAfter) { clearInterval(t); return res.destroy(); }
        if (i >= Math.min(total + (thinks ? thinkTokens : 0), q.max_tokens)) {
          clearInterval(t);
          const last = { choices: [{ delta: {}, finish_reason: i >= q.max_tokens ? "length" : "stop" }] };
          res.write(`data: ${JSON.stringify(last)}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: i } })}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
        const delta = reasoningOnly || (thinks && i < thinkTokens) ? { reasoning_content: "hmm " } : { content: "w" + i + " " };
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
        i++;
      }, everyMs);
      res.on("close", () => clearInterval(t));
    });
  });
  return f;
}
const chatJob = (maxTokens, timeLimitSec) => ({ tool: "llm_chat", timeLimitSec, args: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: maxTokens } });
const jobCtx = (f, extra = {}) => ({ config: mkConfig({ url: f.base, cluster: { workers: ["w:1"], healthTimeoutMs: 300, watchEveryMs: 5000, ...extra } }), policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"] } } } });

test("cluster llm_chat streams and returns the full answer in the normal shape (not truncated)", async () => {
  CL.reset();
  const f = await slowFront({ total: 10, everyMs: 5 });
  try {
    const r = await JOBS.runJob(chatJob(50, 30), jobCtx(f));
    assert.equal(f.lastBody.stream, true, "cluster jobs stream");
    assert.equal(r.type, "text");
    assert.match(r.text, /^w0 w1 /);
    assert.equal(r.usage.completion_tokens, 10);
    assert.equal(r.finish_reason, "stop");
    assert.equal(r.truncated, undefined);
  } finally { f.close(); }
});

test("a non-cluster front is not streamed (unchanged path)", async () => {
  CL.reset();
  const f = await slowFront();
  try {
    const config = mkConfig({ url: f.base });
    const r = await JOBS.runJob(chatJob(50, 30), { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"] } } } });
    assert.equal(r.text, "one shot");
    assert.equal(f.lastBody.stream, false);
  } finally { f.close(); }
});

test("slow cluster hits the time limit with >= 25% of max_tokens: the partial answer is committed and marked truncated", async () => {
  CL.reset();
  const f = await slowFront({ everyMs: 50 }); // ~20 tokens/s
  try {
    const t0 = Date.now();
    const r = await JOBS.runJob(chatJob(60, 4), jobCtx(f)); // soft stop 3 s before the 4 s limit -> ~1 s of tokens (~20)
    assert.ok(Date.now() - t0 < 4000, "returned before the hard limit");
    assert.equal(r.truncated, true);
    assert.equal(r.finish_reason, "time_limit");
    assert.ok(r.usage.completion_tokens >= 15 && r.usage.completion_tokens < 60, "usage " + r.usage.completion_tokens);
    assert.ok(r.text.length > 20);
    assert.ok(CL.speedOf(f.base).tg > 5, "the measured decode speed is remembered for the admission check");
  } finally { f.close(); }
});

test("time limit with < 25% of max_tokens (or only reasoning): nothing is committed, the escrow stays refundable", async () => {
  CL.reset();
  let f = await slowFront({ everyMs: 50 });
  try {
    await assert.rejects(JOBS.runJob(chatJob(400, 4), jobCtx(f)), /time limit reached after \d+ of the 400 requested tokens.*refusing to commit less than 100 tokens.*refund/s);
  } finally { f.close(); }
  CL.reset();
  f = await slowFront({ everyMs: 20, reasoningOnly: true });
  try {
    await assert.rejects(JOBS.runJob(chatJob(60, 4), jobCtx(f)), /only reasoning/);
  } finally { f.close(); }
});

test("a streaming connection that drops mid-answer gives a readable error and commits nothing", async () => {
  CL.reset();
  const f = await slowFront({ everyMs: 5, dropAfter: 30 });
  try {
    await assert.rejects(JOBS.runJob(chatJob(100, 30), jobCtx(f)), /became unavailable mid-job/);
  } finally { f.close(); }
});

test("estimate: admits when the window fits, refuses when it cannot, uses measured speed over the configured one", () => {
  CL.reset();
  const cfg = cfgOf({ expectedTokensPerSec: 10, jobTimeLimitSec: 100, expectedPromptTokensPerSec: 100 });
  assert.equal(CL.estimate({ base: "http://x", cfg: cfgOf({}), promptTokens: 10, maxTokens: 1000 }), null, "no speed at all: nothing to judge");
  let e = CL.estimate({ base: "http://x", cfg, promptTokens: 1000, maxTokens: 400 }); // reads 10 s, decodes (90-10)*10 = 800 tokens
  assert.equal(e.ok, true);
  assert.equal(e.capacity, 800);
  e = CL.estimate({ base: "http://x", cfg, promptTokens: 1000, maxTokens: 4000 }); // needs 50% = 2000, has 800
  assert.equal(e.ok, false);
  assert.match(e.message, /room for ~800 of 4000 tokens.*max_tokens <= 800/);
  assert.ok(e.message.length <= 160, "fits the buyer's 160-char refusal view");
  CL.recordSpeed("http://x", { tg: 40, pp: 1000 });
  e = CL.estimate({ base: "http://x", cfg, promptTokens: 1000, maxTokens: 4000 });
  assert.equal(e.ok, true, "measured 40 tok/s beats the configured 10");
  assert.equal(e.tg, 40);
  CL.reset();
  assert.deepEqual(CL.speedOf("http://x"), {});
});

test("preflightLlm refuses up front when the cluster is too slow for max_tokens, nothing else is affected", async () => {
  CL.reset();
  const f = await slowFront();
  try {
    const ctx = jobCtx(f, { expectedTokensPerSec: 5, jobTimeLimitSec: 100 });
    const call = (max) => JOBS.preflightLlm({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: max }, ctx);
    assert.equal((await call(200)).ok, true); // 90 s * 5 = 450 tokens of room
    const no = await call(4000);
    assert.equal(no.ok, false);
    assert.match(no.message, /cluster too slow.*max_tokens <= /);
    CL.recordSpeed(f.base, { tg: 100, pp: 2000 });
    assert.equal((await call(4000)).ok, true, "measured speed lifts the refusal");
    // a cluster without any speed information never refuses on time
    CL.reset();
    const ctx2 = jobCtx(f, {});
    assert.equal((await JOBS.preflightLlm({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 8000 }, ctx2)).ok, true);
  } finally { f.close(); }
});

test("clusterJobLimitSec: longer window for a cluster, capped by the escrow deadline room; undefined for a plain backend", () => {
  const cl = mkConfig({ url: "http://127.0.0.1:1", cluster: { workers: ["w:1"], jobTimeLimitSec: 200 } });
  assert.equal(BK.clusterJobLimitSec(cl, 1000), 200);
  assert.equal(BK.clusterJobLimitSec(cl, 90), 90);
  assert.equal(BK.clusterJobLimitSec(cl, 5), 20, "never below 20 s");
  assert.equal(BK.clusterJobLimitSec(cl, undefined), 200);
  assert.equal(BK.clusterJobLimitSec(mkConfig({ url: "http://127.0.0.1:1" }), 1000), undefined);
  assert.equal(CL.clusterConfig({ cluster: { workers: ["w:1"], jobTimeLimitSec: 9999 } }).jobTimeLimitSec, 420);
});

// ---------------------------------------------------------------- no-thinking mode
const nothinkJob = (maxTokens, timeLimitSec, thinking) => ({ tool: "llm_chat", timeLimitSec, args: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: maxTokens, ...(thinking === undefined ? {} : { thinking }) } });

test("thinkingMode: buyer arg wins over the provider setting", () => {
  assert.equal(CL.thinkingMode({}, {}), "auto");
  assert.equal(CL.thinkingMode({ thinking: false }, {}), "off");
  assert.equal(CL.thinkingMode({ thinking: "off" }, {}), "off");
  assert.equal(CL.thinkingMode({ thinking: "No" }, {}), "off");
  assert.equal(CL.thinkingMode({ thinking: true }, { cluster: { thinking: "off" } }), "on");
  assert.equal(CL.thinkingMode({}, { cluster: { thinking: "off" } }), "off");
  assert.equal(CL.thinkingMode({}, { thinking: "off" }), "off");
  assert.equal(CL.thinkingMode({ thinking: "weird" }, {}), "auto");
});

test("thinking:false sends enable_thinking:false, no prefill, and the answer is committed in full", async () => {
  CL.reset();
  const f = await slowFront({ total: 20, everyMs: 2, thinkTokens: 500 });
  try {
    const r = await JOBS.runJob(nothinkJob(100, 30, false), jobCtx(f));
    assert.equal(f.bodies.length, 1);
    assert.deepEqual(f.bodies[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(f.bodies[0].messages.at(-1).role, "user", "no prefill when the switch works");
    assert.equal(r.reasoning, undefined);
    assert.equal(r.usage.completion_tokens, 20);
  } finally { f.close(); }
});

test("a template that ignores enable_thinking is caught at the first reasoning token and re-run with an empty think prefill", async () => {
  CL.reset();
  const f = await slowFront({ total: 20, everyMs: 2, thinkTokens: 500, honorSwitch: false });
  try {
    const r = await JOBS.runJob(nothinkJob(100, 30, "off"), jobCtx(f));
    assert.equal(f.bodies.length, 2, "first call aborted, second call with prefill");
    assert.equal(f.bodies[1].messages.at(-1).role, "assistant");
    assert.match(f.bodies[1].messages.at(-1).content, /<think>\s*<\/think>/);
    assert.equal(r.usage.completion_tokens, 20);
    assert.match(r.text, /^w0 /);
  } finally { f.close(); }
});

test("provider setting cluster.thinking:off applies without a buyer option; buyer thinking:true overrides it", async () => {
  CL.reset();
  const f = await slowFront({ total: 10, everyMs: 2, thinkTokens: 5 });
  try {
    await JOBS.runJob(nothinkJob(100, 30), jobCtx(f, { thinking: "off" }));
    assert.deepEqual(f.bodies[0].chat_template_kwargs, { enable_thinking: false });
    await JOBS.runJob(nothinkJob(100, 30, true), jobCtx(f, { thinking: "off" }));
    assert.equal(f.bodies[1].chat_template_kwargs, undefined, "thinking:true forces it on");
    await JOBS.runJob(nothinkJob(100, 30), jobCtx(f));
    assert.equal(f.bodies[2].chat_template_kwargs, undefined, "auto = untouched");
  } finally { f.close(); }
});

test("admission accounts for measured reasoning: thinking jobs that cannot fit are refused with the thinking:false hint, thinking:false is admitted", async () => {
  CL.reset();
  const f = await slowFront({ total: 10, everyMs: 2, thinkTokens: 300 });
  try {
    // one thinking job teaches the provider how many reasoning tokens this model burns (300)
    await JOBS.runJob(nothinkJob(1000, 30), jobCtx(f));
    assert.ok(CL.speedOf(f.base).think >= 250, "reasoning tokens measured: " + CL.speedOf(f.base).think);
    const ctx = jobCtx(f, { expectedTokensPerSec: 10, jobTimeLimitSec: 100 }); // capacity ~900
    const call = (thinking) => JOBS.preflightLlm({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 1500, ...(thinking === undefined ? {} : { thinking }) }, ctx);
    CL.reset(); // fresh numbers: 10 tok/s, reads 1000 tok/s, reasons ~1000 tokens before answering
    CL.recordSpeed(f.base, { tg: 10, pp: 1000, think: 1000 });
    const think = await call();
    assert.equal(think.ok, false);
    assert.match(think.message, /thinking:false/);
    assert.equal((await call(false)).ok, true, "no reserve when reasoning is off");
    assert.equal((await JOBS.preflightLlm({ model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 400 }, ctx)).ok, true, "a job that fits is never blocked by the reserve");
  } finally { f.close(); }
});

test("a long job with reasoning off commits a real answer where the same job with thinking on commits nothing", async () => {
  CL.reset();
  const f = await slowFront({ everyMs: 40, thinkTokens: 400 }); // ~25 tok/s: 400 reasoning tokens = 16 s
  try {
    await assert.rejects(JOBS.runJob(nothinkJob(500, 10), jobCtx(f)), /only reasoning; resend with thinking:false/);
    const r = await JOBS.runJob(nothinkJob(500, 10, false), jobCtx(f));
    assert.equal(r.truncated, true);
    assert.ok(r.usage.completion_tokens >= 125 && r.text.length > 100);
  } finally { f.close(); }
});

test("malformed llm_chat args on the cluster path are refused cleanly (never a crash or hang); odd-but-harmless knobs still run", async () => {
  const srv = http.createServer((req, res) => { if (req.url === "/v1/chat/completions") { req.resume(); let b = ""; req.on("data", (d) => (b += d)); return req.on("end", () => { if (/"stream":\s*true/.test(b)) { res.setHeader("content-type", "text/event-stream"); return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`); } res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { completion_tokens: 1 } })); }); } if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "cluster-model" }] })); res.statusCode = 404; res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const f = { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.closeAllConnections?.() || srv.close() };
  try {
    const config = mkConfig({ url: f.base, cluster: { workers: ["w:1"], healthTimeoutMs: 300, cacheMs: 0 } });
    const run = (a) => JOBS.runJob({ tool: "llm_chat", timeLimitSec: 5, args: a }, { config, policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["cluster-model"] } } } });
    const u = (content) => ({ role: "user", content });
    for (const a of [null, 5, "s", {}, { messages: "hi" }, { messages: 5 }, { messages: [null] }, { messages: [{}] }, { messages: [{ role: 5, content: {} }] }, { messages: Array.from({ length: 100000 }, () => u("a")) }, { messages: [u("hi")], model: { x: 1 } }, { messages: [u("hi")], model: "m".repeat(1e5) }])
      await assert.rejects(run(a), /rejected/, JSON.stringify(a).slice(0, 60));
    for (const x of [{ max_tokens: Infinity }, { max_tokens: "9e99" }, { max_tokens: -1 }, { max_tokens: {} }, { thinking: { a: 1 } }, { temperature: "hot", top_p: [] }])
      assert.ok(await run({ model: "cluster-model", messages: [u("hi")], ...x }), JSON.stringify(x));
  } finally { f.close(); }
});

test("watch: with /slots switched off (hardened front) the streamed-token clock still catches a frozen shard", async () => {
  CL.reset();
  const f = await front({ mode: "ok" });
  const noSlots = http.createServer((req, res) => { if (req.url === "/health") return res.end("{}"); res.statusCode = 501; res.end("{}"); });
  await new Promise((r) => noSlots.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${noSlots.address().port}`;
  const cfg = cfgOf({ watchEveryMs: 200, stallSec: 1 });
  // tokens keep arriving: healthy
  const moving = { at: Date.now() }; let n = 0;
  const tick = setInterval(() => { moving.at = Date.now(); }, 100);
  const stopA = CL.watch({ base, cfg, progress: moving, onLost: () => n++ });
  await new Promise((r) => setTimeout(r, 1800));
  stopA(); clearInterval(tick);
  assert.equal(n, 0);
  // first token seen, then silence: lost after ~stallSec
  const frozen = { at: Date.now() }; const lost = [];
  const stopB = CL.watch({ base, cfg, progress: frozen, onLost: (w) => lost.push(w) });
  const t0 = Date.now();
  while (!lost.length && Date.now() - t0 < 6000) await new Promise((r) => setTimeout(r, 50));
  stopB();
  assert.equal(lost.length, 1);
  assert.match(lost[0], /no token for .*frozen/);
  // no token yet (prompt processing): never judged
  const reading = { at: 0 }; let m = 0;
  const stopC = CL.watch({ base, cfg, progress: reading, onLost: () => m++ });
  await new Promise((r) => setTimeout(r, 1800));
  stopC();
  assert.equal(m, 0);
  noSlots.closeAllConnections?.(); noSlots.close(); f.close();
});

// ---------------------------------------------------------------- mainnet hand-merge regressions & offer privacy
import { cleanOffer } from "../src/offer-shape.js";

test("offer privacy: modelCatalog and cleanOffer never leak cluster worker IPs", () => {
  const backends = {
    lmstudio: {
      ok: true,
      models: ["cluster-model"],
      details: { "cluster-model": { file: "Qwen3.8-27B-Q4_K_M.gguf" } },
      loadedContext: 8192,
      cluster: { nodes: 2, workers: 1, label: "PC + Z640", expectedTokensPerSec: 12, healthy: true },
    },
  };
  const cat = modelCatalog(backends, { backends: { lmstudio: { cluster: { enabled: true, workers: ["100.118.105.53:50052", "192.168.137.248:50052"] } } } });
  const json = JSON.stringify(cat);
  assert.ok(!json.includes("100.118.105.53") && !json.includes("192.168.137.248"), "catalog must not contain worker IPs");
  assert.deepEqual(cat.llm[0].cluster, { nodes: 2, label: "PC + Z640" });

  // Defense in depth: even a crafted gossip offer with workers/ips inside cluster is stripped by cleanOffer
  const cleaned = cleanOffer({
    kind: "offer",
    peerId: "12D3KooWtest",
    wallet: "0x1111111111111111111111111111111111111111",
    ts: Date.now(),
    models: { llm: [{ id: "cluster-model", cluster: { nodes: 2, label: "Home", workers: ["100.118.105.53:50052"], ip: "192.168.1.5" } }] },
  });
  assert.deepEqual(cleaned.models.llm[0].cluster, { nodes: 2, label: "Home" });
  assert.ok(!JSON.stringify(cleaned).includes("100.118.105.53"));
});

test("cluster streaming preserves cache_prompt:false, publicUsage (no cached_tokens), and secret redaction on errors", async () => {
  CL.reset();
  let lastReq = null;
  let mode = "ok";
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (req.url === "/health") return res.end("{}");
    if (req.url === "/v1/chat/completions") {
      lastReq = body;
      if (mode === "err") {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ error: { message: "backend echoed Bearer super-secret-token-999 and apiKey=MY-CLUSTER-KEY-123" } }));
      }
      res.setHeader("content-type", "text/event-stream");
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 7 } } }) + '\n\n');
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const config = {
    backends: {
      lmstudio: {
        enabled: true,
        url: `http://127.0.0.1:${port}`,
        apiKey: "MY-CLUSTER-KEY-123",
        defaultModel: "m.gguf",
        cluster: { enabled: true, workers: ["100.118.105.53:50052"], stream: true },
      },
    },
  };
  const caps = {
    backends: {
      lmstudio: {
        ok: true,
        server: "llama.cpp",
        models: ["m.gguf"],
        aliases: { "m.gguf": "/home/secretuser/models/m.gguf" },
      },
    },
  };
  try {
    const out = await JOBS.runJob(
      { id: "j1", tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 32 } },
      { config, caps, policy: { allowedJobTypes: ["llm_chat"] } }
    );
    assert.equal(out.text, "hello");
    assert.equal(out.model, "m.gguf", "public model id kept");
    assert.equal(lastReq.model, "/home/secretuser/models/m.gguf", "real aliased backendModelId sent to backend");
    assert.equal(lastReq.cache_prompt, false, "GPU-4 cache_prompt:false sent on streaming path");
    assert.equal(out.usage.prompt_tokens_details, undefined, "GPU-5 cached_tokens stripped from streaming usage");

    mode = "err";
    await assert.rejects(
      () => JOBS.runJob(
        { id: "j2", tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 32 } },
        { config, caps, policy: { allowedJobTypes: ["llm_chat"] } }
      ),
      (e) => {
        assert.ok(!e.message.includes("MY-CLUSTER-KEY-123"), "apiKey redacted");
        assert.ok(!e.message.includes("super-secret-token-999"), "Bearer redacted");
        assert.match(e.message, /<redacted>/);
        return true;
      }
    );
  } finally {
    srv.close();
  }
});

// ---------------------------------------------------------------- security audit regressions (cluster provider)
test("audit: cluster health reasons sent to buyers never carry worker IPs, model paths or hostnames", async () => {
  CL.reset();
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end("{}");
    if (req.url === "/slots") { res.statusCode = 404; return res.end(); }
    if (req.url === "/v1/chat/completions") { res.statusCode = 500; return res.end(JSON.stringify({ error: { message: "failed to connect to RPC server 192.168.137.248:50052 / 100.118.105.53:50052 model C:\\models\\secret.gguf /home/ailin/models/secret.gguf z640.local" } })); }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const config = mkConfig({ url: base, cluster: { workers: ["192.168.137.248:50052"], cacheMs: 0 } });
    const pf = await JOBS.preflightLlm({ messages: [{ role: "user", content: "hi" }] }, { config, caps: { backends: { lmstudio: {} } } });
    assert.equal(pf.ok, false);
    for (const leak of ["192.168.137.248", "100.118.105.53", "secret.gguf", "ailin", "z640.local"]) assert.ok(!pf.message.includes(leak), `leaked ${leak}: ${pf.message}`);
    assert.match(pf.message, /unhealthy/);
    const h = await BK.clusterHealth(config);
    assert.ok(!/192\.168\.137\.248|secret\.gguf/.test(String(h.reason)), h.reason);
  } finally { srv.closeAllConnections?.(); srv.close(); }
  for (const t of ["front /health HTTP 503", "decoding made no progress for 20 s (a shard is frozen or unreachable)"]) assert.equal(CL.redactClusterDetail(t), t);
});

test("audit: a cluster label containing an address or path is cleaned before it reaches offers", () => {
  const backends = { lmstudio: { ok: true, models: ["cluster-model"], cluster: { nodes: 2, label: CL.clusterConfig({ cluster: { label: "Home 192.168.1.5 and 100.118.105.53" } }).label } } };
  const cat = modelCatalog(backends, {});
  assert.ok(!/192\.168\.1\.5|100\.118\.105\.53/.test(JSON.stringify(cat)), JSON.stringify(cat));
  const cleaned = cleanOffer({ kind: "offer", peerId: "p", wallet: "0x1", ts: 1, models: { llm: [{ id: "m", cluster: { nodes: 2, label: "Lab 10.0.0.7 /srv/models/x.gguf box.ts.net" } }] } });
  assert.ok(!/10\.0\.0\.7|\/srv\/models|box\.ts\.net/.test(cleaned.models.llm[0].cluster.label), cleaned.models.llm[0].cluster.label);
  assert.equal(CL.publicClusterLabel("PC + Z640"), "PC + Z640");
});

function auditStreamFront(gen) {
  const srv = http.createServer((req, res) => {
    if (req.url === "/health") return res.end("{}");
    if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return res.end(); }
    req.resume();
    req.on("end", () => { res.setHeader("content-type", "text/event-stream"); gen(res); });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections?.(); srv.close(); } })));
}
const auditRun = (f, maxTokens, limit) => JOBS.runJob({ tool: "llm_chat", timeLimitSec: limit, args: { messages: [{ role: "user", content: "hi" }], max_tokens: maxTokens } }, { config: mkConfig({ url: f.base, cluster: { enabled: true, workers: ["10.0.0.2:50052"] } }), policy: { allowedJobTypes: ["llm_chat"] }, caps: { backends: { lmstudio: { models: ["m"], server: "llama.cpp" } } } });

test("audit: reasoning deltas do not count toward the 25% partial-answer threshold", async () => {
  CL.reset();
  const f = await auditStreamFront((res) => {
    let n = 0;
    const t = setInterval(() => { n++; res.write("data: " + JSON.stringify({ choices: [{ delta: n <= 28 ? { reasoning_content: "r" } : { content: "x" } }] }) + "\n\n"); }, 30);
    res.on("close", () => clearInterval(t));
  });
  try {
    await assert.rejects(auditRun(f, 60, 4), /time limit reached after \d+ of the 60 requested tokens.*refusing to commit less than 15/s);
  } finally { f.close(); }
});

test("audit: a substantial partial answer with no reasoning is still committed", async () => {
  CL.reset();
  const f = await auditStreamFront((res) => {
    const t = setInterval(() => res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "word " } }] }) + "\n\n"), 30);
    res.on("close", () => clearInterval(t));
  });
  try {
    const r = await auditRun(f, 40, 4);
    assert.equal(r.truncated, true);
    assert.ok(r.usage.completion_tokens >= 10, "usage " + r.usage.completion_tokens);
  } finally { f.close(); }
});

test("audit: an SSE stream without newlines is bounded and never committed", async () => {
  CL.reset();
  const f = await auditStreamFront((res) => {
    const chunk = "x".repeat(1 << 20);
    const t = setInterval(() => { if (!res.destroyed) res.write(chunk); }, 1);
    res.on("close", () => clearInterval(t));
  });
  try {
    await assert.rejects(auditRun(f, 60, 6), /oversized stream event/);
  } finally { f.close(); }
});
