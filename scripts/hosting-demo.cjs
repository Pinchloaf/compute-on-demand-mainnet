#!/usr/bin/env node
"use strict";
// Agent-hosting demo over real HTTP + MCP against a local hub, with the worker daemon using the
// MOCK container runtime (no Docker needed; nothing executes on this machine).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Hub } = require("../hub/lib/market.cjs");
const { createServer } = require("../hub/server.cjs");
const { Worker } = require("../worker/lib/daemon.cjs");
const ops = require("../worker/lib/ops.cjs");
const C = require("../worker/lib/config.cjs");

const PASS = "darren-owner-pass";
let n = 0;
const ok = (c, msg) => {
  if (!c) throw Error("FAILED: " + msg);
  console.log(`  ok ${++n} - ${msg}`);
};
(async () => {
  let offset = 0;
  const hub = new Hub({ dir: fs.mkdtempSync(path.join(os.tmpdir(), "cod-hd-")), env: { COD_X402_FACILITATOR_URL: "mock", COD_SPOT_CHECK_RATE: "0", COD_EARNINGS_HOLD_HOURS: "0" }, clock: () => Date.now() + offset });
  const server = createServer({ hub, env: {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, key, headers = {}) => {
    const r = await fetch(url + p, { method, headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
  let rid = 0;
  const mcp = async (name, args, key) => (await call("POST", "/mcp", { jsonrpc: "2.0", id: ++rid, method: "tools/call", params: { name, arguments: args } }, key)).body.result;
  let worker;
  try {
    console.log("Agent hosting demo (mock container runtime)");
    const wenv = { ...process.env, COD_WORKER_HOME: fs.mkdtempSync(path.join(os.tmpdir(), "cod-hdw-")), COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1", COD_WORKER_LONGPOLL_SEC: "1", COD_WORKER_IDLE_POLL_MS: "200" };
    C.write("config.json", { ...C.defaultConfig(), hubUrl: url, name: "darren-pc" }, wenv);
    ops.approve(wenv, { ownerName: "Darren", passphrase: PASS, limits: { allowedJobTypes: ["run_cpu_task"] } });
    const reg = await ops.register(wenv, { createAccount: true });
    ok(reg.providerId, "worker registered (owner job consent only; hosting is off by default)");
    let r = await ops.enableHosting(wenv, { hosting: { maxCpus: 4 } }).catch((e) => e);
    ok(r.code === "owner_approval_required", "agent without autonomy grant is refused: " + r.message.slice(0, 60) + "...");
    r = await ops.grantAutonomy(wenv, { passphrase: PASS, scopes: ["hosting"], hostingCeiling: { maxSessions: 2, maxCpus: 4, maxRamGb: 8, networkPolicies: ["none", "allowlist"] } });
    ok(r.pushed && r.autonomy.enabled, "owner grants autonomy once with passphrase (scope hosting, ceiling 4 CPU / 8 GB, net none|allowlist)");
    r = await ops.enableHosting(wenv, { hosting: { maxSessions: 4, maxCpus: 8, maxRamGb: 8, networkPolicies: ["none", "allowlist", "internet"] } });
    ok(r.enabledBy === "agent-autonomy" && r.hosting.maxCpus === 4 && !r.hosting.networkPolicies.includes("internet") && r.pushed, `agent enables hosting itself; clamped to ceiling (${r.clampedToOwnerCeiling.join(", ")})`);
    worker = new Worker({ env: wenv, log: process.env.DEMO_DEBUG ? console.log : () => {} });
    const loop = worker.loop();
    const renter = (await call("POST", "/api/v1/accounts", { label: "renter-agent" })).body.apiKey;
    hub.ledger.grant(hub.ledger.findKey(renter).id, 0.5);
    await new Promise((x) => setTimeout(x, 800));
    const offers = await mcp("host_list_offers", { image: "python:3.12-slim", cpus: 2, ram_gb: 4, minutes: 60 });
    const o = offers.structuredContent || JSON.parse(offers.content[0].text);
    ok(o.offers.length === 1 && o.offers[0].available, `host_list_offers: 1 offer, $${o.price.usdPerHour}/h ($${o.price.usdPerMinute}/min), tip line: ${o.price.quote.lines.find((l) => /tip/i.test(l.label)).label}`);
    const st = await mcp("host_session_start", { image: "python:3.12-slim", cpus: 2, ram_gb: 4, minutes: 60, network: "allowlist", allowlist: ["pypi.org", "*.pythonhosted.org"] }, renter);
    const s = st.structuredContent || JSON.parse(st.content[0].text);
    ok(s.status === "running", `host_session_start -> ${s.sessionId} running, hold $${s.holdUsd} (60 min)`);
    const ex = await mcp("host_session_exec", { session_id: s.sessionId, command: "id -u" }, renter);
    const e = ex.structuredContent || JSON.parse(ex.content[0].text);
    ok(e.stdout.trim() === "10001", "host_session_exec relayed through the hub: runs as uid 10001");
    const ab = await mcp("host_session_exec", { session_id: s.sessionId, command: "nmap -sS 10.0.0.0/8" }, renter);
    ok(ab.isError && /scanning/.test(JSON.stringify(ab)), "abuse filter blocks scanning (strike recorded)");
    // Simulated time: 7.2 minutes pass at 60x speed (heartbeats every ~1 s real = 60 s simulated,
    // under the 90 s heartbeat timeout).
    for (let i = 0; i < 72; i++) {
      offset += 6000;
      await new Promise((x) => setTimeout(x, 100));
    }
    const stp = await mcp("host_session_stop", { session_id: s.sessionId }, renter);
    const v = stp.structuredContent || JSON.parse(stp.content[0].text);
    if (v.receipt.minutesBilled !== 8) console.log(JSON.stringify(v));
    ok(v.status === "ended" && v.receipt.minutesBilled === 8, `host_session_stop: billed ${v.receipt.minutesBilled} started minutes = $${v.receipt.chargedUsd}, refunded $${v.receipt.refundedUsd}, tip ${v.receipt.tipPercent}% = $${v.receipt.tipUsd} -> ${v.receipt.tipTo}`);
    ok(worker.hosting.runtime.wiped.includes(s.sessionId), "worker wiped container + scratch volume + network");
    const bal = (await call("GET", "/api/v1/account", null, C.read("credentials.json", {}, wenv).apiKey)).body;
    ok(bal.earnedTotalUsd > 0, `provider earned $${bal.earnedTotalUsd} (spendable on its own jobs/sessions)`);
    r = await ops.revokeAutonomy(wenv);
    ok(!require("../worker/lib/hosting.cjs").localHosting(wenv) && r.pushed, "owner revokes autonomy -> agent-enabled hosting switched off locally and at the hub");
    worker.stop();
    await loop;
    console.log(`HOSTING DEMO PASSED (${n} checks)`);
  } finally {
    if (worker) worker.stop();
    server.close();
    hub.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
