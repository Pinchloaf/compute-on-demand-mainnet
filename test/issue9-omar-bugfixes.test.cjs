"use strict";
// Issue #9 (OmarElsiry): cod-worker init flags, LLM catalog probing, blank CPU input, free-tier quotes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawnSync } = require("node:child_process");
const { probeLmStudio } = require("../worker/lib/backends.cjs");
const jobs = require("../worker/lib/jobs.cjs");
const S = require("../hub/lib/safety.cjs");
const { Hub } = require("../hub/lib/market.cjs");
const { handleMessage } = require("../hub/lib/mcp.cjs");

const CLI = path.join(__dirname, "..", "worker", "cli.cjs");

function worker(home, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, COD_WORKER_HOME: home },
  });
}

function listen(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv)));
}

test("cod-worker init --help prints help and does not write config.json", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-init-help-"));
  const r = worker(home, ["init", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cod-worker <command>/);
  assert.equal(fs.existsSync(path.join(home, "config.json")), false);
});

test("cod-worker init --name without a value leaves the saved display name", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-init-name-"));
  const saved = worker(home, ["init", "--name", "QA Worker"]);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).name, "QA Worker");
  const missing = worker(home, ["init", "--name"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--name needs a value/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")).name, "QA Worker");
});

test("probeLmStudio accepts a 2xx OpenAI catalog, including an empty list, and rejects 404/HTML/unrelated JSON", async () => {
  const cases = [
    { name: "empty", handler: (_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [] })); }, compatible: true },
    { name: "chat", handler: (_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "chat" }] })); }, compatible: true, ok: true },
    { name: "404", handler: (_req, res) => { res.statusCode = 404; res.end("missing"); }, compatible: false },
    { name: "html", handler: (_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>Service</html>"); }, compatible: false },
    { name: "other", handler: (_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ items: [] })); }, compatible: false },
  ];
  for (const c of cases) {
    const srv = await listen(c.handler);
    try {
      const r = await probeLmStudio({ enabled: true, url: `http://127.0.0.1:${srv.address().port}` }, {});
      assert.equal(!!r.compatible, c.compatible, c.name);
      if (c.ok) assert.equal(r.ok, true, c.name);
      else assert.equal(r.ok, false, c.name);
    } finally {
      srv.close();
    }
  }
});

test("hub and worker both accept a blank text_stats input", async () => {
  const blank = { task: "text_stats", input: "" };
  assert.deepEqual(S.normalizeArgs("run_cpu_task", blank, { limits: {} }), blank);
  assert.deepEqual(await jobs.handlers.run_cpu_task(blank), { type: "json", value: { chars: 0, words: 0, lines: 1 } });
  assert.throws(() => S.normalizeArgs("run_cpu_task", { task: "text_stats" }, { limits: {} }), /input is required/);
});

test("hub get_quote with tier free shows $0 when the job is free-tier eligible", async () => {
  const hub = new Hub({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "cod-quote-")), env: { COD_X402_FACILITATOR_URL: "mock" } });
  try {
    const paid = hub.quoteFor("run_cpu_task", { task: "text_stats", input: "Invoice paid" });
    assert.equal(paid.quote.totalUsd, 0.0005);
    const free = hub.quoteFor("run_cpu_task", { task: "text_stats", input: "Invoice paid", tier: "free" });
    assert.equal(free.freeTierEligible, true);
    assert.equal(free.quote.totalUsd, 0);
    assert.equal(free.quote.tipUsd, 0);
    const blankQuote = hub.quoteFor("run_cpu_task", { task: "text_stats", input: "", tier: "free" });
    assert.equal(blankQuote.quote.totalUsd, 0);
    const blank = await handleMessage(hub, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_cpu_task", arguments: { task: "text_stats", input: "", tier: "free", wait_seconds: 0 } } });
    const body = JSON.parse(blank.result.content[0].text);
    assert.notEqual(body.error, "input is required");
  } finally {
    hub.close();
  }
});
