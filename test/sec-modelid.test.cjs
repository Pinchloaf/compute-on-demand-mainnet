"use strict";
// LR-1 (live regression 2026-12-06): llama-server names models by file path, and that id was advertised in offers and DHT
// keys: "/home/<os user>/..." and "G:\models\..." reached every peer. Offers must carry the file name only; the backend
// still receives its own id.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const BK = require("../worker/lib/backends.cjs");
const JOBS = require("../worker/lib/jobs.cjs");

test("LR-1 path-shaped backend model ids are advertised by file name and mapped back when the backend is called", async () => {
  const REAL = "/home/victimuser/.local/share/models/qwen2.5-1.5b-instruct-q4_k_m.gguf";
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: REAL, owned_by: "llamacpp" }, { id: "C:\\Users\\victimuser\\m\\other.gguf", owned_by: "llamacpp" }] }));
      if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 4096 }, total_slots: 2 }));
      if (req.url === "/v1/chat/completions") { const j = JSON.parse(b); seen.push(j.model); return res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 1 } })); }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const config = { backends: { lmstudio: { enabled: true, url, defaultModel: REAL } } };
    const lms = await BK.probeLmStudio(config.backends.lmstudio, config);
    assert.ok(lms.ok, JSON.stringify(lms));
    for (const id of lms.models) assert.ok(!/victimuser|[\\/]/.test(id), `EXPLOIT: advertised model id discloses a host path: ${id}`);
    assert.deepEqual(lms.models, ["qwen2.5-1.5b-instruct-q4_k_m.gguf", "other.gguf"]);
    const caps = { backends: { lmstudio: lms } };
    const r = await JOBS.runJob({ id: "1", tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 4 } }, { config, caps, policy: { allowedJobTypes: ["llm_chat"] } });
    assert.equal(r.model, "qwen2.5-1.5b-instruct-q4_k_m.gguf", "the result names the public id");
    assert.equal(seen.at(-1), REAL, "the backend still receives its own id");
    const r2 = await JOBS.runJob({ id: "2", tool: "llm_chat", args: { model: "other.gguf", messages: [{ role: "user", content: "hi" }], max_tokens: 4 } }, { config, caps, policy: { allowedJobTypes: ["llm_chat"] } });
    assert.equal(seen.at(-1), "C:\\Users\\victimuser\\m\\other.gguf");
    assert.equal(r2.model, "other.gguf");
  } finally {
    srv.close();
  }
});
