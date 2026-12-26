"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const C = require("../worker/lib/config.cjs");
const ops = require("../worker/lib/ops.cjs");
const { fill, loadWorkflow, checkUrl, probeLmStudio } = require("../worker/lib/backends.cjs");
const { runJob, redactBackendDetail } = require("../worker/lib/jobs.cjs");
const { inHours } = require("../worker/lib/daemon.cjs");

const envFor = () => ({ COD_WORKER_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "cod-w-")) });

test("workflow placeholders are typed values, never string interpolation", () => {
  const wf = fill(loadWorkflow("generate_image", C.defaultConfig()), { prompt: '"}, "99": {"class_type": "Exec"} {{checkpoint}}', negative_prompt: "", width: 512, height: 512, steps: 10, seed: 1, checkpoint: "a.safetensors" });
  assert.equal(Object.keys(wf).length, 7);
  assert.equal(wf["6"].inputs.text, '"}, "99": {"class_type": "Exec"} {{checkpoint}}');
  assert.equal(wf["5"].inputs.width, 512);
});

test("worker only runs predefined, owner-allowed job types", async () => {
  const ctx = { config: C.defaultConfig(), caps: { backends: {} }, policy: { allowedJobTypes: ["run_cpu_task"] } };
  await assert.rejects(runJob({ tool: "shell", args: {} }, ctx), /not supported/);
  await assert.rejects(runJob({ tool: "constructor", args: {} }, ctx), /not supported/);
  await assert.rejects(runJob({ tool: "llm_chat", args: {} }, ctx), /not allowed/);
  await assert.rejects(runJob({ tool: "run_cpu_task", args: { task: "eval", input: "1" } }, ctx), /task/);
  const ok = await runJob({ tool: "run_cpu_task", args: { task: "sha256", input: "hello" } }, ctx);
  assert.ok(ok.value.sha256.startsWith("2cf24d"));
});

test("backends must be on this PC unless the owner allows remote", () => {
  assert.throws(() => checkUrl("http://10.0.0.5:8188", {}), /loopback/);
  assert.equal(checkUrl("http://127.0.0.1:8188/x", {}), "http://127.0.0.1:8188");
});

test("consent flow: propose grants nothing; approve sets limits; changing needs the passphrase; narrowing never widens", () => {
  const env = envFor();
  ops.propose(env, { limits: { allowedJobTypes: ["llm_chat", "run_cpu_task", "bogus"], maxConcurrentJobs: 50 } });
  assert.equal(C.effectivePolicy(env), null);
  const c = ops.approve(env, { ownerName: "Darren", passphrase: "long-owner-pass" });
  assert.deepEqual(c.limits.allowedJobTypes, ["llm_chat", "run_cpu_task"]);
  assert.equal(c.limits.maxConcurrentJobs, 8);
  assert.throws(() => ops.approve(env, { ownerName: "Agent", passphrase: "wrong-passphrase" }), /existing owner passphrase/);
  ops.narrow(env, { allowedJobTypes: ["run_cpu_task", "generate_image"], maxConcurrentJobs: 99 });
  const p = C.effectivePolicy(env);
  assert.deepEqual(p.allowedJobTypes, ["run_cpu_task"]);
  assert.equal(p.maxConcurrentJobs, 8);
  const raw = JSON.parse(fs.readFileSync(C.file("consent.json", env), "utf8"));
  assert.match(raw.ownerSecretHash, /^scrypt2?\$/);
  assert.ok(!JSON.stringify(raw).includes("long-owner-pass"));
});

test("active hours handle overnight windows", () => {
  const at = (h, m) => new Date(2026, 0, 1, h, m);
  assert.equal(inHours("22:00-06:00", at(23, 0)), true);
  assert.equal(inHours("22:00-06:00", at(12, 0)), false);
  assert.equal(inHours("09:00-17:00", at(9, 0)), true);
  assert.equal(inHours("00:00-24:00", at(23, 59)), true);
});

test("LM Studio with API-key auth: probe and chat send the key; without it the reason names the key", async () => {
  const http = require("node:http");
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer sekret") { res.writeHead(401); return res.end("{}"); }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "prism-ml/bonsai-27b" }] }));
    if (req.url === "/api/v0/models") return res.end(JSON.stringify({ data: [{ id: "prism-ml/bonsai-27b", quantization: "Q4_K_M", max_context_length: 32768 }] }));
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: {} }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const config = { allowRemoteBackends: false };
    const bad = await probeLmStudio({ enabled: true, url }, config);
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /requires an API key/);
    const good = await probeLmStudio({ enabled: true, url, apiKey: "sekret" }, config);
    assert.deepEqual(good.models, ["prism-ml/bonsai-27b"]);
    assert.equal(good.details["prism-ml/bonsai-27b"].quant, "Q4_K_M");
    const ctx = { config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url, apiKey: "sekret" } } }, caps: { backends: { lmstudio: good } }, policy: { allowedJobTypes: ["llm_chat"] } };
    const out = await runJob({ tool: "llm_chat", args: { model: "prism-ml/bonsai-27b", messages: [{ role: "user", content: "hi" }] } }, ctx);
    assert.equal(out.text, "ok");
  } finally {
    srv.close();
  }
});

test("llm_chat refuses empty messages and never calls LM Studio", async () => {
  const http = require("node:http");
  let chatHits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions") chatHits += 1;
    res.writeHead(500);
    res.end(JSON.stringify({ error: "No messages provided" }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ctx = {
      config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url } } },
      caps: { backends: { lmstudio: { ok: true, models: ["m"] } } },
      policy: { allowedJobTypes: ["llm_chat"] },
    };
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "m", messages: [] } }, ctx), /refusing to call the LLM backend with empty messages/);
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "m" } }, ctx), /refusing to call the LLM backend with empty messages/);
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "m", messages: [{ role: "user", content: "" }] } }, ctx), /refusing to call the LLM backend with empty messages/);
    assert.equal(chatHits, 0);
  } finally {
    srv.close();
  }
});

test("llm_chat: default max_tokens is 2048; empty reasoning-only + length retries then succeeds or fails closed", async () => {
  const http = require("node:http");
  const { defaultLlmMaxTokens, llmRetryBudget } = require("../worker/lib/jobs.cjs");
  assert.equal(defaultLlmMaxTokens({}), 2048);
  assert.equal(defaultLlmMaxTokens({ backends: { lmstudio: { defaultMaxTokens: 1024 } } }), 1024);
  assert.equal(llmRetryBudget(256), 2048);
  assert.equal(llmRetryBudget(2048), 4096);

  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const j = JSON.parse(body || "{}");
      seen.push(j.max_tokens);
      res.setHeader("content-type", "application/json");
      if (j.max_tokens < 1000) {
        return res.end(JSON.stringify({
          choices: [{ message: { content: "", reasoning_content: "planning a haiku..." }, finish_reason: "length" }],
          usage: { completion_tokens: 247, completion_tokens_details: { reasoning_tokens: 247 } },
        }));
      }
      res.end(JSON.stringify({
        choices: [{ message: { content: "autumn leaves fall\nquietly on the still pond\nrings of gold spread out" }, finish_reason: "stop" }],
        usage: { completion_tokens: 40 },
      }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const ctx = {
    config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url } } },
    caps: { backends: { lmstudio: { ok: true, models: ["prism-ml/bonsai-27b"] } } },
    policy: { allowedJobTypes: ["llm_chat"] },
  };
  try {
    const def = await runJob({ tool: "llm_chat", args: { model: "prism-ml/bonsai-27b", messages: [{ role: "user", content: "hi" }] } }, ctx);
    assert.equal(def.text, "autumn leaves fall\nquietly on the still pond\nrings of gold spread out");
    assert.equal(seen[0], 2048, "buyer omitted max_tokens -> default 2048, no retry needed");

    seen.length = 0;
    const retried = await runJob({ tool: "llm_chat", args: { model: "prism-ml/bonsai-27b", max_tokens: 256, messages: [{ role: "user", content: "haiku" }] } }, ctx);
    assert.deepEqual(seen, [256, 2048]);
    assert.match(retried.text, /autumn leaves/);
    assert.equal(retried.reasoning, "planning a haiku...");
    assert.equal(retried.finish_reason, "stop");
  } finally {
    srv.close();
  }

  // Always-empty + length: retry once, then throw (no success result to commit).
  const hits = [];
  const fail = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      hits.push(JSON.parse(body || "{}").max_tokens);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { content: "", reasoning_content: "still thinking" }, finish_reason: "length" }],
        usage: { completion_tokens: 247, completion_tokens_details: { reasoning_tokens: 247 } },
      }));
    });
  });
  await new Promise((r) => fail.listen(0, "127.0.0.1", r));
  try {
    const fctx = {
      config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url: `http://127.0.0.1:${fail.address().port}` } } },
      caps: { backends: { lmstudio: { ok: true, models: ["prism-ml/bonsai-27b"] } } },
      policy: { allowedJobTypes: ["llm_chat"] },
    };
    await assert.rejects(
      runJob({ tool: "llm_chat", args: { model: "prism-ml/bonsai-27b", max_tokens: 256, messages: [{ role: "user", content: "haiku" }] } }, fctx),
      /empty text.*refusing to commit an empty result.*Funded/,
    );
    assert.deepEqual(hits, [256, 2048]);
  } finally {
    fail.close();
  }
});

// ---- soak-test fixes #15 / #16 -------------------------------------------------------------------------
async function fakeBackend(handler) {
  const http = require("node:http");
  const hits = { chat: 0 };
  const srv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/chat/completions") { hits.chat += 1; let b = ""; req.on("data", (c) => (b += c)); return req.on("end", () => handler(req, res, JSON.parse(b || "{}"))); }
    handler(req, res, null);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, hits, url: `http://127.0.0.1:${srv.address().port}` };
}
const llmCtx = (url, lms) => ({ config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url } } }, caps: { backends: { lmstudio: lms } }, policy: { allowedJobTypes: ["llm_chat"] } });
const msgs = (n) => [{ role: "user", content: "word ".repeat(n / 5) }];

test("#16 a llama.cpp backend error is labelled llama.cpp (not LM Studio) and carries the server's message", async () => {
  const b = await fakeBackend((req, res) => {
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "q", owned_by: "llamacpp" }] }));
    if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }));
    if (req.url === "/v1/chat/completions") { res.writeHead(400); return res.end(JSON.stringify({ error: { code: 400, type: "exceed_context_size_error", message: "the request exceeds the available context size", n_prompt_tokens: 9000, n_ctx: 4096 } })); }
    res.writeHead(404); res.end("{}");
  });
  try {
    const probe = await probeLmStudio({ enabled: true, url: b.url }, { allowRemoteBackends: false });
    assert.equal(probe.server, "llama.cpp");
    assert.equal(probe.loadedContext, 4096);
    // context pre-check off (ctx unknown in this ctx) -> the 400 itself is labelled and explained
    const ctx = llmCtx(b.url, { ok: true, models: ["q"], server: "llama.cpp" });
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(100) } }, ctx), (e) => /^llama\.cpp HTTP 400: prompt too long for the context window \(9000 prompt tokens > 4096 ctx\)/.test(e.message) && !/LM Studio/.test(e.message));
  } finally { b.srv.close(); }
  const b2 = await fakeBackend((req, res) => { res.writeHead(500); res.end("not json"); });
  try {
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(100) } }, llmCtx(b2.url, { ok: true, models: ["q"], server: "LM Studio" })), (e) => e.message === "LM Studio HTTP 500");
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(100) } }, llmCtx(b2.url, { ok: true, models: ["q"] })), (e) => e.message === "LLM server HTTP 500");
  } finally { b2.srv.close(); }
});

test("#15 an oversized prompt is refused before the backend runs, and a truncated one is not committed as Paid work", async () => {
  const b = await fakeBackend((req, res, body) => res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: b.reportTokens, completion_tokens: 1 } })));
  try {
    const lms = { ok: true, models: ["q"], server: "LM Studio", details: { q: { contextLength: 32768, loadedContext: 4096 } } };
    const ctx = llmCtx(b.url, lms);
    // 40k chars ~ 10k tokens in a 4096-token window: refused, backend never called
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(40000) } }, ctx), /prompt too long for q on LM Studio: about 10\d{3} tokens do not fit its 4096-token context window.*escrow stays Funded/);
    assert.equal(b.hits.chat, 0);
    // a prompt that fits runs normally
    b.reportTokens = 400;
    assert.equal((await runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(2000) } }, ctx)).text, "ok");
    // context unknown (older server) but the backend reports far fewer prompt tokens than the text needs: it was truncated
    b.reportTokens = 4000;
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(240000) } }, llmCtx(b.url, { ok: true, models: ["q"], server: "LM Studio" })), /prompt was truncated by LM Studio \(4000 prompt tokens reported, the text needs at least 40000\).*escrow stays Funded/);
    // honest usage is accepted
    b.reportTokens = 41000;
    assert.equal((await runJob({ tool: "llm_chat", args: { model: "q", messages: msgs(240000) } }, llmCtx(b.url, { ok: true, models: ["q"], server: "LM Studio" }))).text, "ok");
  } finally { b.srv.close(); }
});

test("redteam rt8: a backend that echoes the provider's key / env secrets in its error never reaches the buyer", async () => {
  const KEY = "lm-studio-CANARYAPIKEY1234567890";
  const OAI = "sk-proj-CANARYOPENAI0987654321";
  const b = await fakeBackend((req, res) => {
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "q", owned_by: "llamacpp" }] }));
    if (req.url === "/v1/chat/completions") {
      if (req.headers.authorization === `Bearer ${KEY}`) { res.writeHead(401); return res.end(JSON.stringify({ error: { message: `Unauthorized: header received was "Authorization: ${req.headers.authorization}"` } })); }
      res.writeHead(500); return res.end(JSON.stringify({ error: { message: `TypeError at /home/victim/app.js:22:9 ENV: OPENAI_API_KEY=${OAI} WALLET_PASSWORD=hunter2hunter2 key ${OAI}` } }));
    }
    res.writeHead(404); res.end("{}");
  });
  try {
    const mk = (apiKey) => ({ config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url: b.url, apiKey } } }, caps: { backends: { lmstudio: { ok: true, models: ["q"], server: "llama.cpp" } } }, policy: { allowedJobTypes: ["llm_chat"] } });
    const job = { tool: "llm_chat", args: { model: "q", messages: [{ role: "user", content: "hi" }] } };
    await assert.rejects(runJob(job, mk(KEY)), (e) => /HTTP 401/.test(e.message) && !e.message.includes(KEY) && !/CANARYAPIKEY/.test(e.message) && /redacted/.test(e.message));
    process.env.OPENAI_API_KEY = OAI; process.env.WALLET_PASSWORD = "hunter2hunter2";
    try {
      await assert.rejects(runJob(job, mk("other")), (e) => /HTTP 500/.test(e.message) && !/CANARYOPENAI|hunter2/.test(e.message));
    } finally { delete process.env.OPENAI_API_KEY; delete process.env.WALLET_PASSWORD; }
    // pattern-only redaction (no env/apiKey knowledge): key formats and secret-named pairs
    const r = redactBackendDetail('Bearer abcdef123456 password="p4ss w0rd" sk-abcdefghijkl 0x' + "a".repeat(64) + " AKIAABCDEFGHIJKLMNOP", {}, {});
    assert.ok(!/abcdef123456|p4ss|abcdefghijkl|a{64}|AKIAABCDEFGHIJKLMNOP/.test(r), r);
    // legitimate diagnostics survive
    assert.equal(redactBackendDetail("prompt too long for the context window (9000 prompt tokens > 4096 ctx)", {}, {}), "prompt too long for the context window (9000 prompt tokens > 4096 ctx)");
  } finally { b.srv.close(); }
});
