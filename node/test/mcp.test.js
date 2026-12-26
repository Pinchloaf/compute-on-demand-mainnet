// CLI deploy (anvil) + the agent's local MCP server over stdio: wallet tools, owner gates, network.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tools } from "../src/mcp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "src", "cli.js");
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";


test("run_job and market_quote describe the exact llm_chat args.messages shape", () => {
  const list = tools({});
  for (const name of ["run_job", "market_quote"]) {
    const t = list.find((x) => x.name === name);
    assert.ok(t, name);
    const blob = `${t.description}\n${JSON.stringify(t.inputSchema)}`;
    assert.match(blob, /"messages"/, name + " mentions messages");
    assert.match(blob, /Write a haiku about autumn/, name + " includes the example");
    assert.match(blob, /role/, name + " mentions role");
    if (name === "run_job") {
      assert.match(blob, /max_tokens >= 1024/, "run_job tells models to set max_tokens >= 1024 for thinking models");
      assert.match(blob, /wait_sec/, "run_job documents wait_sec");
      assert.match(blob, /job_result/, "run_job tells models to call job_result after a running response or timeout");
      assert.match(blob, /pay twice|charged twice/, "run_job warns not to start a second job");
    }
  }
  const jr = list.find((x) => x.name === "job_result");
  assert.ok(jr, "job_result tool");
  assert.match(jr.description, /timed out|job_result|runId/);
});

test("cod-node deploy + MCP wallet tools", { timeout: 90000, skip: NEEDS_CHAIN }, async () => {
  const port = 21545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-mcp-"));
  const env = { ...process.env, COD_NODE_HOME: home, COD_LAN: "1", COD_LISTEN: "/ip4/127.0.0.1/tcp/0", COD_KEYSTORE_SCRYPT_N: "1024", COD_OWNER_PASSPHRASE: "" };
  try {
    for (let i = 0; i < 50; i++) {
      try {
        execFileSync("curl", ["-s", "-X", "POST", "-H", "content-type: application/json", "--data", '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', `http://127.0.0.1:${port}`]);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const out = JSON.parse(execFileSync(process.execPath, [CLI, "deploy", "--rpc", `http://127.0.0.1:${port}`], { env, encoding: "utf8" }));
    assert.equal(out.chainId, 31337);
    assert.equal(out.tipRecipient, "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3");
    const mcp = spawn(process.execPath, [CLI, "mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
    const rl = readline.createInterface({ input: mcp.stdout });
    const waiting = new Map();
    rl.on("line", (l) => {
      const m = JSON.parse(l);
      waiting.get(m.id)?.(m);
    });
    let id = 0;
    const rpc = (method, params) => new Promise((r) => {
      waiting.set(++id, r);
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
    assert.equal((await rpc("initialize", {})).result.serverInfo.name, "cod-node");
    const names = (await rpc("tools/list", {})).result.tools.map((t) => t.name);
    for (const t of ["wallet_create", "wallet_address", "wallet_balance", "withdraw", "set_payout_address", "discover_providers", "run_job", "job_result", "host_session_start", "enable_hosting", "market_quote", "market_stats", "challenge_job", "challenge_bond", "challenge_status", "verifier_timeout", "start_earning", "earnings_summary", "set_ask"]) assert.ok(names.includes(t), t);
    const runJob = (await rpc("tools/list", {})).result.tools.find((t) => t.name === "run_job");
    for (const k of ["model", "family", "min_params_b", "min_context", "quant", "max_price_usd", "trusted_only", "wait_sec"]) assert.ok(runJob.inputSchema.properties[k], "run_job." + k);
    // L-02: the owner passphrase never goes through the MCP tools; the owner sets it outside the chat (CLI env / setup app)
    const c = JSON.parse(execFileSync(process.execPath, [CLI, "wallet", "create"], { env: { ...env, COD_OWNER_PASSPHRASE: "owner-pass-123" }, encoding: "utf8" }));
    assert.ok(c.created && /^0x[0-9a-fA-F]{40}$/.test(c.address));
    assert.equal((await call("wallet_address")).structuredContent.address, c.address);
    const w = await call("withdraw", { amount_usd: 1 });
    assert.equal(w.structuredContent.status, "approval_pending", "withdraw waits for the owner's page");
    const bad = await call("set_payout_address", { address: "0x000000000000000000000000000000000000bEEF", owner_passphrase: "owner-pass-123" });
    assert.equal(bad.structuredContent.status, "approval_pending", "a passphrase from the agent is ignored");
    assert.match(bad.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/a\/[0-9a-f]{32}$/);
    const { approveOnPage } = await import("./approval-helpers.js");
    assert.equal((await approveOnPage(bad.structuredContent.url, "owner-pass-123")).ok, true);
    const good = (await call("approval_status", { approval_id: bad.structuredContent.approval_id, wait_sec: 2 })).structuredContent;
    assert.equal(good.status, "approved");
    assert.equal(good.result.payoutAddress, "0x000000000000000000000000000000000000bEEF");
    const bal = (await call("wallet_balance")).structuredContent;
    assert.equal(bal.usdc, 0);
    assert.equal(bal.payoutAddress, "0x000000000000000000000000000000000000bEEF");
    const raise = await call("set_spend_caps", { maxJobUsd: 100 });
    assert.equal(raise.structuredContent.status, "approval_pending", "raising caps needs the owner (local page)");
    const ns = (await call("network_status")).structuredContent;
    assert.match(ns.peerId, /^12D3KooW/);
    const eh = await call("enable_hosting", { hosting: { maxCpus: 2 } });
    assert.ok(eh.isError, "no consent / no autonomy -> refused");
    mcp.stdin.end();
    await new Promise((r) => mcp.on("exit", r));
  } finally {
    anvil.kill();
  }
});

test("job_result keeps status running through bidding/Funded updates, then returns the final result", async () => {
  const fs = await import("node:fs");
  const { runJobTracked, lookupJobResult } = await import("../src/mcp.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-mcp-"));
  let finish;
  const buyer = { runJob: async (tool, args, o) => { o.onUpdate({ bidId: "bX", status: "bidding" }); o.onUpdate({ jobId: "77", bidId: "bX", status: "Funded" }); await new Promise((r) => (finish = r)); const out = { jobId: "77", status: "Paid", result: { text: "done" } }; o.onUpdate(out); return out; } };
  const rt = { env: { COD_NODE_HOME: dir }, buyer: async () => buyer };
  const r = await runJobTracked(rt, { tool: "llm_chat", args: { messages: [{ role: "user", content: "x" }] }, wait_sec: 1 });
  assert.equal(r.status, "running");
  for (const id of [r.runId, "77", "bX"]) {
    const jr = lookupJobResult(rt, { id });
    assert.equal(jr.status, "running", id);
    assert.equal(jr.phase, "Funded");
  }
  finish();
  await new Promise((res) => setTimeout(res, 50));
  const done = lookupJobResult(rt, { id: "77" });
  assert.equal(done.status, "Paid");
  assert.equal(done.result.text, "done");
});
