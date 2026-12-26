"use strict";
// L-02 / D3 for the cod-worker MCP: enable_hosting and account_withdraw never take the owner passphrase from the agent;
// without an autonomy grant they return approval_pending with a 127.0.0.1 page where the owner approves.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Mcp = require("../worker/lib/mcp.cjs");
const ops = require("../worker/lib/ops.cjs");
const C = require("../worker/lib/config.cjs");

async function call(env, name, args) {
  const r = await Mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, env);
  return r.result.isError ? { error: r.result.content[0].text } : JSON.parse(r.result.content[0].text);
}
async function approve(url, pass) {
  const page = await (await fetch(url)).text();
  const form = /name="form" value="([0-9a-f]+)"/.exec(page)[1];
  const res = await fetch(url, { method: "POST", body: new URLSearchParams({ form, decision: "approve", passphrase: pass }), headers: { origin: new URL(url).origin } });
  return /Approved and done/.test(await res.text());
}

test("L-02 worker MCP: no owner_passphrase in schemas; enable_hosting is approved on the local page", { timeout: 30000 }, async () => {
  const env = { ...process.env, COD_WORKER_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "cod-wmcp-")), COD_HUB: "http://127.0.0.1:9" };
  const list = (await Mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }, env)).result.tools;
  assert.deepEqual(list.filter((t) => JSON.stringify(t.inputSchema).includes("owner_passphrase")).map((t) => t.name), []);
  assert.ok(list.some((t) => t.name === "approval_status"));
  ops.approve(env, { ownerName: "owner", passphrase: "owner-pass-123" });
  const r = await call(env, "enable_hosting", { hosting: { maxCpus: 1 }, owner_passphrase: "owner-pass-123" });
  assert.equal(r.status, "approval_pending", "a passphrase from the agent is ignored");
  assert.ok(!(C.read("hosting.json", null, env) || {}).enabled);
  assert.ok(await approve(r.url, "owner-pass-123"));
  assert.equal((await call(env, "approval_status", { approval_id: r.approval_id, wait_sec: 0 })).status, "approved");
  assert.equal(C.read("hosting.json", null, env).enabledBy, "owner-passphrase");
  const w = await call(env, "account_withdraw", { amount_usd: 1 });
  assert.equal(w.status, "approval_pending");
});
