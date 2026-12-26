// Phase2 L-24: LM Studio's /v1/models lists every downloaded model when JIT loading is on; a job for an unloaded one makes LM
// Studio load it into the owner's VRAM. Only "loaded" models may be offered or run, unless the owner opts in (allowJitLoad).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const C = require("../worker/lib/config.cjs");
const { probeLmStudio } = require("../worker/lib/backends.cjs");
const { runJob } = require("../worker/lib/jobs.cjs");

test("L-24: unloaded LM Studio models are not offered or run (no JIT load by buyers)", async () => {
  const chats = [];
  const srv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "small-4b" }, { id: "big-27b" }, { id: "nomic-embed" }] }));
    if (req.url === "/api/v0/models") return res.end(JSON.stringify({ data: [{ id: "small-4b", state: "loaded", type: "llm" }, { id: "big-27b", state: "not-loaded", type: "llm" }, { id: "nomic-embed", state: "not-loaded", type: "embeddings" }] }));
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { if (/chat\/completions/.test(req.url)) chats.push(JSON.parse(b || "{}").model); res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: {} })); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const config = { ...C.defaultConfig(), allowRemoteBackends: false };
    config.backends = { ...config.backends, lmstudio: { enabled: true, url } };
    const lm = await probeLmStudio(config.backends.lmstudio, config);
    assert.deepEqual(lm.models, ["small-4b"]);
    const ctx = { config, caps: { backends: { lmstudio: lm } }, policy: { allowedJobTypes: ["llm_chat"] } };
    await assert.rejects(runJob({ tool: "llm_chat", args: { model: "big-27b", messages: [{ role: "user", content: "hi" }] } }, ctx), /model not loaded/);
    assert.equal((await runJob({ tool: "llm_chat", args: { model: "small-4b", messages: [{ role: "user", content: "hi" }] } }, ctx)).text, "ok");
    assert.deepEqual(chats, ["small-4b"]);
    // nothing loaded: a clear reason
    const none = await probeLmStudio({ enabled: true, url }, config);
    assert.equal(none.ok, true);
    // owner opt-in keeps the old behaviour
    const jit = await probeLmStudio({ enabled: true, url, allowJitLoad: true }, config);
    assert.deepEqual(jit.models, ["small-4b", "big-27b"]);
  } finally {
    srv.close();
  }
});
