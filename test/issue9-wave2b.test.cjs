"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Ledger } = require("../hub/lib/billing.cjs");
const H = require("../worker/lib/hosting.cjs");
const { Comfy } = require("../worker/lib/backends.cjs");
const C = require("../worker/lib/config.cjs");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("self-serve refunds count toward daily spending like normal refunds", () => {
  const dir = tmp("cod-w2b-led-");
  const ledger = new Ledger(dir);
  const { loadPricing } = require("../hub/lib/billing.cjs");
  const key = ledger.issueKey({ label: "t", pricing: loadPricing() });
  ledger.grant(key.id, 2);
  assert.equal(ledger.charge(key.id, 1, { tool: "run_cpu_task" }).ok, true);
  assert.equal(ledger.spentToday(key.id), 1_000_000);
  ledger.credit(key.id, 1_000_000, { unit: "self-serve-refund" });
  assert.equal(ledger.spentToday(key.id), 0);
});

test("hosting reconcile rejects a lease without a finite deadline", async () => {
  const home = tmp("cod-w2b-host-");
  const env = { COD_WORKER_HOME: home, COD_ALLOW_UNLOCKED_HOME: "1" };
  C.write("hosting.json", { enabled: true }, env);
  C.write("hosting-leases.json", { demo: { spec: {}, startedAt: Date.now() } }, env);
  const runtime = { kind: "mock", list: async () => [{ id: "demo" }], stop: async () => ({ wiped: true }) };
  const mgr = new H.HostingManager({ env, runtime, log() {} });
  const out = await mgr.reconcile();
  clearInterval(mgr.watchdog);
  assert.deepEqual(out.wiped, ["demo"]);
  assert.equal(mgr.sessions.size, 0);
});

test("ComfyUI history read failure still checks whether our prompt is running", async () => {
  let interrupts = 0, history = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === "/prompt") return res.end(JSON.stringify({ prompt_id: "P" }));
    if (req.url.startsWith("/history/")) { history++; res.writeHead(500); return res.end("no"); }
    if (req.url === "/queue" && req.method === "GET") return res.end(JSON.stringify({ queue_running: [[0, "P"]], queue_pending: [] }));
    if (req.url === "/interrupt") { interrupts++; return res.end("{}"); }
    res.end("{}");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const c = new Comfy({ url: `http://127.0.0.1:${srv.address().port}` }, { allowRemoteBackends: false });
    await assert.rejects(() => c.run({}, null), /HTTP 500|ComfyUI/);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(history >= 3, "transient history reads are retried");
    assert.equal(interrupts, 1);
  } finally { srv.close(); }
});
