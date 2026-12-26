// Launch L-7 (fuzz findings): malformed MCP JSON-RPC (params null / a string as arguments / non-object messages) reached tool
// code as TypeErrors, and a null host spec from a peer threw a TypeError in normalizeHostSpec. Now clean -32602 / validation errors.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeHostSpec } from "../src/shared.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

test("MCP server: junk messages, null params and non-object arguments get -32602, server keeps answering", { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-l7-"));
  fs.writeFileSync(path.join(home, "node.json"), JSON.stringify({ mdns: false, lan: true, bootstrap: [], listen: ["/ip4/127.0.0.1/tcp/0"] }));
  const mcp = spawn(process.execPath, [CLI, "mcp"], { env: { ...process.env, COD_NODE_HOME: home, COD_CHAIN_FILE: path.join(home, "none.json") }, stdio: ["pipe", "pipe", "pipe"] });
  const stderr = [];
  mcp.stderr.on("data", (d) => stderr.push(String(d)));
  try {
    const waiting = new Map();
    readline.createInterface({ input: mcp.stdout }).on("line", (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch {} });
    const raw = (obj) => new Promise((r) => { waiting.set(obj.id, r); mcp.stdin.write(JSON.stringify(obj) + "\n"); setTimeout(() => r({ timeout: true }), 15000); });
    for (const junk of ["null", "[]", "42", '"x"', "{", '{"id":null}']) mcp.stdin.write(junk + "\n");
    assert.equal((await raw({ jsonrpc: "2.0", id: 1, method: "initialize", params: null })).result.serverInfo.name, "cod-node");
    assert.equal((await raw({ jsonrpc: "2.0", id: 2, method: "tools/call", params: null })).error.code, -32602);
    assert.equal((await raw({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: { x: 1 } } })).error.code, -32602);
    for (const [i, a] of [" ", 5, ["job_id", "1"], true].entries()) {
      const r = await raw({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name: "job_status", arguments: a } });
      assert.equal(r.error && r.error.code, -32602, JSON.stringify(r));
      assert.match(r.error.message, /arguments must be a JSON object/);
    }
    // L-16 (10-min fuzz): required arguments enforced before the tool runs (was "Cannot read properties of undefined (reading 'then')")
    for (const [i, [name, a, re]] of [["job_status", {}, /missing required argument: job_id/], ["job_refund", { job_id: null }, /missing required argument: job_id/], ["challenge_bond", { extra: 1 }, /missing required argument: job_id/], ["job_status", { job_id: { x: 1 } }, /job_id must be a string/]].entries()) {
      const r = await raw({ jsonrpc: "2.0", id: 30 + i, method: "tools/call", params: { name, arguments: a } });
      assert.equal(r.error && r.error.code, -32602, JSON.stringify(r));
      assert.match(r.error.message, re);
    }
    assert.ok((await raw({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} })).result.tools.length > 10, "still serving");
    assert.ok(!/TypeError|Unhandled/i.test(stderr.join("")), stderr.join(""));
  } finally {
    mcp.kill("SIGKILL");
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("normalizeHostSpec: null / string / array spec from a peer is a validation error, not a TypeError", () => {
  const P = { images: { "python:3.12-slim": {} }, limits: { maxCpus: 2, maxMemMb: 2048, maxMinutes: 60, maxDiskMb: 1024 } };
  for (const bad of [null, "python", ["python:3.12-slim"], 7]) assert.throws(() => normalizeHostSpec(bad, P), (e) => !(e instanceof TypeError) && /image must be one of/.test(e.message));
});
