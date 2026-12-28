"use strict";
// Regression tests for Issue #9 worker / backend / CPU / GPU / resource bugs.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { probeComfy, probeWhisper, probeLmStudio, runnableTypes, backendModelId, suggestConcurrency } = require("../worker/lib/backends.cjs");
const { cpuTask, readChatChoice } = require("../worker/lib/jobs.cjs");
const GPU = require("../worker/lib/gpu.cjs");
const R = require("../worker/lib/resources.cjs");
const S = require("../hub/lib/safety.cjs");

function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

test("BUG-036/037/080 and queued CPU stats / canonicalize / chat parts", () => {
  for (const sep of ["\n", "\r\n", "\r"]) assert.equal(cpuTask("text_stats", "alpha" + sep + "beta").lines, 2);
  assert.equal(cpuTask("text_stats", "A🌍").chars, 2);
  assert.equal(cpuTask("json_canonicalize", '{"id":9007199254740993}').json, '{"id":9007199254740993}');
  assert.equal(cpuTask("json_canonicalize", '{"10":"a","2":"b","x":"c"}').json, '{"10":"a","2":"b","x":"c"}');
  assert.equal(S.cpuTask("text_stats", "A🌍").chars, 2);
  assert.equal(S.cpuTask("json_canonicalize", '{"id":9007199254740993}').json, '{"id":9007199254740993}');
  const content = [{ type: "text", text: "hello" }, { type: "text", text: " world" }];
  assert.equal(readChatChoice({ choices: [{ message: { content } }] }).text, "hello world");
});

test("BUG-016/102-109: backend discovery, Ollama loaded-only, aliases, slots, quant", async () => {
  const srv = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/system_stats") return res.end("{}");
    if (req.url === "/object_info") return res.end(JSON.stringify({ RMBG: {} }));
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "chat.gguf" }, { id: "/models/chat.gguf" }, { id: "/embedded/chat-7b.gguf" }, { id: "sample:latest" }] }));
    if (req.url === "/api/v0/models") { res.statusCode = 404; return res.end("{}"); }
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "sample:latest", details: { quantization_level: "Q8_0" } }] }));
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: "sample:latest" }] }));
    if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 2048 }, total_slots: 4 }));
    res.statusCode = 404; res.end("{}");
  });
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const comfy = await probeComfy({ enabled: true, url }, {});
    assert.equal(comfy.ok, true);
    assert.ok(comfy.features.includes("rembg"));
    assert.ok(runnableTypes({ comfyui: comfy }).includes("remove_background"));

    const htmlSrv = await listen((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>Welcome</html>"); });
    try {
      const wh = await probeWhisper({ enabled: true, url: `http://127.0.0.1:${htmlSrv.address().port}` }, {});
      assert.equal(wh.ok, false);
    } finally { htmlSrv.close(); }

    const aliasSrv = await listen((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "chat.gguf" }, { id: "/models/chat.gguf" }, { id: "/models/chat-7b.gguf" }, { id: "/embedded/chat-7b.gguf" }] }));
      if (req.url === "/api/v0/models") return res.end(JSON.stringify({ data: [{ id: "/embedded/chat-7b.gguf", state: "loaded", type: "llm", loaded_context_length: 2048 }] }));
      if (req.url === "/props") return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 2048 }, total_slots: 4 }));
      res.statusCode = 404; res.end("{}");
    });
    try {
      const lm = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${aliasSrv.address().port}` }, {});
      assert.ok(lm.models.includes("chat.gguf"));
      assert.equal(backendModelId(lm, "chat.gguf"), "chat.gguf");
      assert.ok(lm.models.includes("chat-7b.gguf"));
      assert.equal(lm.slots, 4);
      assert.equal(suggestConcurrency({ lmstudio: { ...lm, slots: 1, ok: true } }).why.includes("does not report"), false);
    } finally { aliasSrv.close(); }

    const ollamaMeta = await listen((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "sample:latest", owned_by: "ollama" }] }));
      if (req.url === "/api/v0/models") { res.statusCode = 404; return res.end("{}"); }
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "sample:latest", details: { quantization_level: "Q8_0" } }] }));
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [{ name: "sample:latest" }] }));
      res.statusCode = 404; res.end("{}");
    });
    try {
      const oll = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${ollamaMeta.address().port}` }, {});
      assert.equal(oll.details["sample:latest"].quant, "Q8_0");
    } finally { ollamaMeta.close(); }

    const missing = await listen((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{}] }));
      res.statusCode = 404; res.end("{}");
    });
    try {
      const bad = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${missing.address().port}` }, {});
      assert.equal(bad.ok, false);
      assert.deepEqual(bad.models, []);
    } finally { missing.close(); }

    const ollama = await listen((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "llama3.2:1b", owned_by: "ollama" }, { id: "qwen2.5:0.5b", owned_by: "ollama" }] }));
      if (req.url === "/api/v0/models") { res.statusCode = 404; return res.end("{}"); }
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "llama3.2:1b", details: { parameter_size: "1B" } }, { name: "qwen2.5:0.5b", details: { parameter_size: "0.5B" } }] }));
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: [] }));
      res.statusCode = 404; res.end("{}");
    });
    try {
      const offered = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${ollama.address().port}` }, {});
      assert.deepEqual(offered.models, []);
      const jit = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${ollama.address().port}`, allowJitLoad: true }, {});
      assert.deepEqual(jit.models.sort(), ["llama3.2:1b", "qwen2.5:0.5b"]);
    } finally { ollama.close(); }
  } finally { srv.close(); }
});

test("queued GPU inventory and resource fit calculations", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cod-smi-")), "nvidia-smi");
  fs.writeFileSync(fake, "#!/bin/sh\necho '0, Test, 8192, 1024, 7168, N/A, 560'\n", { mode: 0o755 });
  const gpus = await GPU.nvidiaGpus(fake);
  assert.equal(gpus[0].utilPct, null);

  const sys = fs.mkdtempSync(path.join(os.tmpdir(), "cod-sys-"));
  const card = (n) => {
    const dev = path.join(sys, "class/drm", n, "device");
    fs.mkdirSync(dev, { recursive: true });
    fs.writeFileSync(path.join(dev, "vendor"), "0x1002\n");
    fs.writeFileSync(path.join(dev, "mem_info_vram_total"), String(8 * 1024 ** 3));
    return dev;
  };
  card("card0");
  const amd = GPU.amdGpusSysfs(sys);
  assert.equal(amd[0].vramFreeGb, null);
  fs.writeFileSync(path.join(sys, "class/drm/card0/device/mem_info_vram_used"), String(9 * 1024 ** 3));
  assert.equal(GPU.amdGpusSysfs(sys)[0].vramFreeGb, null);

  const four = [0, 1, 2, 3].map((i) => ({ vramMiB: 8160, vramGb: 8 }));
  const total = Math.round(four.reduce((a, x) => a + x.vramMiB / 1024, 0) * 10) / 10;
  assert.equal(total, 31.9);

  const set = R.settings({});
  const snap = { freeRamGb: 8, gpus: [{ name: "test", vramFreeGb: 3 }] };
  const pending = [{ ramGb: 0.5, vramGb: 2 }];
  assert.equal(R.fitJob("upscale_image", snap, set, pending) === null, R.fitSession({ gpus: 1, ram_gb: 1 }, snap, set, { pending }) === null);
  const decimal = R.settings({}, { resources: { needs: { llm_chat: { vramGb: 0.4 } } } });
  assert.equal(R.fitJob("llm_chat", { freeRamGb: 8, gpus: [{ vramFreeGb: 0.7 }] }, decimal), null);
  const mem = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cod-mem-")), "meminfo");
  fs.writeFileSync(mem, "MemAvailable: 1020000 kB\n");
  const free = R.freeRamGb({ COD_MEMINFO_PATH: mem });
  assert.ok(free < 1);
  assert.match(R.fitJob("llm_chat", { freeRamGb: free, gpus: [{ vramFreeGb: 8 }] }, set) || "", /insufficient free RAM/);
});
