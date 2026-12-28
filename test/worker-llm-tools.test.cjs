"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const JOBS = require("../worker/lib/jobs.cjs");
const BK = require("../worker/lib/backends.cjs");
const S = require("../hub/lib/safety.cjs");
const pricing = require("../hub/pricing.json");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      await handler(req, res, body);
    });
    srv.listen(0, "127.0.0.1", () => resolve({ server: srv, url: "http://127.0.0.1:" + srv.address().port }));
  });
}

test("safety.normalizeArgs: v1.0 llm_chat stays byte-identical, v1.1 preserves tools and tool_calls deterministically", () => {
  const v10 = S.normalizeArgs("llm_chat", { messages: [{ role: "user", content: "hello" }], max_tokens: 128, temperature: 0.2 }, pricing);
  assert.deepEqual(Object.keys(v10).sort(), ["max_tokens", "messages", "model", "temperature"]);
  assert.equal(S.isLlmV11(v10), false);

  const tools = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
  const v11a = S.normalizeArgs("llm_chat", {
    messages: [
      { role: "developer", content: "Be concise." },
      { role: "user", content: [{ type: "text", text: "Read README.md" }] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: { path: "README.md" } } }] },
      { role: "tool", tool_call_id: "call_1", name: "read_file", content: "# Hello" },
    ],
    tools,
    tool_choice: "auto",
    response_format: { type: "json_object" },
    max_tokens: 256,
    temperature: 0,
  }, pricing);
  assert.equal(v11a.llm_proto, "1.1");
  assert.equal(v11a.messages[0].role, "system");
  assert.equal(v11a.messages[1].content, "Read README.md");
  assert.equal(v11a.messages[2].content, "");
  assert.equal(v11a.messages[2].tool_calls[0].function.arguments, '{"path":"README.md"}');
  assert.equal(v11a.messages[3].role, "tool");
  assert.equal(v11a.messages[3].tool_call_id, "call_1");
  assert.deepEqual(v11a.tools, tools);

  // Re-normalizing normalized v1.1 args produces identical output (specHash determinism)
  const v11b = S.normalizeArgs("llm_chat", v11a, pricing);
  assert.deepEqual(v11b, v11a);
});

test("worker llm_chat: LM Studio & Ollama /v1/chat/completions tool_calls with empty text succeed, empty text without tool_calls fails", async () => {
  let lastReq = null;
  let mode = "lmstudio_tool";
  const { server, url } = await startMockServer((req, res, body) => {
    lastReq = body;
    res.setHeader("content-type", "application/json");
    if (mode === "lmstudio_tool") {
      res.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_lms_1", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }],
          },
        }],
        usage: { prompt_tokens: 42, completion_tokens: 12, total_tokens: 54 },
      }));
      return;
    }
    if (mode === "ollama_tool_obj_args") {
      // Defensive check: backend returns object arguments and finish_reason "stop"
      res.end(JSON.stringify({
        choices: [{
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ type: "function", function: { name: "get_weather", arguments: { city: "Ironwood" } } }],
          },
        }],
        usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
      }));
      return;
    }
    if (mode === "empty_no_tools") {
      res.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "" } }],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "README says Hello." } }],
      usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 },
    }));
  });

  try {
    const config = { backends: { lmstudio: { enabled: true, url, defaultModel: "qwen2.5-7b-instruct" } } };
    const caps = { backends: { lmstudio: { ok: true, models: ["qwen2.5-7b-instruct"], details: { "qwen2.5-7b-instruct": { loadedContext: 32768 } }, server: "LM Studio" } } };
    const policy = { allowedJobTypes: ["llm_chat"] };
    const tools = [{ type: "function", function: { name: "list_dir", description: "List directory", parameters: { type: "object", properties: { path: { type: "string" } } } } }];

    // 1. LM Studio tool call with null content
    const r1 = await JOBS.runJob({
      id: "1",
      tool: "llm_chat",
      args: { llm_proto: "1.1", model: "qwen2.5-7b-instruct", messages: [{ role: "user", content: "List files" }], tools, tool_choice: "auto", max_tokens: 128, temperature: 0 },
    }, { config, caps, policy });
    assert.equal(r1.type, "text");
    assert.equal(r1.text, "");
    assert.equal(r1.finish_reason, "tool_calls");
    assert.equal(r1.llm_proto, "1.1");
    assert.equal(r1.tool_calls.length, 1);
    assert.equal(r1.tool_calls[0].id, "call_lms_1");
    assert.equal(r1.tool_calls[0].function.name, "list_dir");
    assert.equal(r1.tool_calls[0].function.arguments, '{"path":"."}');
    assert.deepEqual(lastReq.tools, tools);
    assert.equal(lastReq.tool_choice, "auto");
    assert.equal(S.validateResult("llm_chat", {}, r1, pricing).ok, true);

    // 2. Ollama tool call with object arguments + missing id + finish_reason "stop" normalized to "tool_calls"
    mode = "ollama_tool_obj_args";
    caps.backends.lmstudio.server = "Ollama";
    const r2 = await JOBS.runJob({
      id: "2",
      tool: "llm_chat",
      args: { llm_proto: "1.1", model: "qwen2.5-7b-instruct", messages: [{ role: "user", content: "Weather?" }], tools, max_tokens: 128, temperature: 0 },
    }, { config, caps, policy });
    assert.equal(r2.finish_reason, "tool_calls");
    assert.equal(typeof r2.tool_calls[0].id, "string");
    assert.equal(r2.tool_calls[0].function.arguments, '{"city":"Ironwood"}');

    // 3. Follow-up tool-result turn
    mode = "final_answer";
    const r3 = await JOBS.runJob({
      id: "3",
      tool: "llm_chat",
      args: {
        llm_proto: "1.1",
        model: "qwen2.5-7b-instruct",
        messages: [
          { role: "user", content: "List files" },
          { role: "assistant", content: "", tool_calls: r1.tool_calls },
          { role: "tool", tool_call_id: "call_lms_1", content: "README.md" },
        ],
        max_tokens: 128,
        temperature: 0,
      },
    }, { config, caps, policy });
    assert.equal(r3.text, "README says Hello.");
    assert.equal(lastReq.messages[2].role, "tool");
    assert.equal(lastReq.messages[2].tool_call_id, "call_lms_1");

    // 4. Empty text WITHOUT tool_calls MUST still fail!
    mode = "empty_no_tools";
    await assert.rejects(
      () => JOBS.runJob({
        id: "4",
        tool: "llm_chat",
        args: { llm_proto: "1.1", model: "qwen2.5-7b-instruct", messages: [{ role: "user", content: "hi" }], max_tokens: 128, temperature: 0 },
      }, { config, caps, policy }),
      /empty text/i
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("worker llm_chat streaming: onDelta streams live content & tool_calls deltas", async () => {
  const { server, url } = await startMockServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frames = [
      { choices: [{ delta: { content: "Hel" }, finish_reason: null }] },
      { choices: [{ delta: { content: "lo!" }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_s1", type: "function", function: { name: "ping", arguments: '{"x":' } }] }, finish_reason: null }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } },
    ];
    for (const f of frames) res.write("data: " + JSON.stringify(f) + "\n\n");
    res.write("data: [DONE]\n\n");
    res.end();
  });

  try {
    const deltas = [];
    const config = { backends: { lmstudio: { enabled: true, url, defaultModel: "qwen2.5-7b-instruct" } } };
    const caps = { backends: { lmstudio: { ok: true, models: ["qwen2.5-7b-instruct"], details: {}, server: "LM Studio" } } };
    const out = await JOBS.runJob({
      id: "s1",
      tool: "llm_chat",
      args: { llm_proto: "1.1", model: "qwen2.5-7b-instruct", messages: [{ role: "user", content: "hi" }], max_tokens: 64, temperature: 0 },
    }, { config, caps, policy: { allowedJobTypes: ["llm_chat"] }, onDelta: (d) => deltas.push(d) });
    assert.equal(out.text, "Hello!");
    assert.equal(out.tool_calls.length, 1);
    assert.equal(out.tool_calls[0].function.name, "ping");
    assert.equal(out.tool_calls[0].function.arguments, '{"x":1}');
    assert.ok(deltas.length >= 3);
    assert.equal(deltas.filter((d) => d.content).map((d) => d.content).join(""), "Hello!");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("backends.probeToolSupport: detects supported vs unsupported and respects owner override", async () => {
  const { server, url } = await startMockServer((req, res, body) => {
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ data: [{ id: "qwen2.5-7b-instruct" }, { id: "tiny-base-1b" }] }));
    }
    if (req.url === "/v1/chat/completions") {
      if (body.model === "tiny-base-1b") {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "model does not support tools" } }));
      }
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const r = await BK.probeLmStudio({ enabled: true, url, probeTools: true }, { backends: { lmstudio: { enabled: true, url } } });
    assert.equal(r.ok, true);
    assert.equal(r.details["qwen2.5-7b-instruct"].supportsTools, true);
    assert.equal(r.details["tiny-base-1b"].supportsTools, false);

    // Owner override wins
    const r2 = await BK.probeLmStudio({ enabled: true, url, toolModels: { "tiny-base-1b": true } }, { backends: { lmstudio: { enabled: true, url } } });
    assert.equal(r2.details["tiny-base-1b"].supportsTools, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
