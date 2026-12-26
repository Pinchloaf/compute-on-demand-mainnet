#!/usr/bin/env node
"use strict";
// End-to-end local demo with mock backends. No network, no real money.
//   node scripts/demo.cjs            (add --keep to leave demo-state/ for inspection)
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { startMocks } = require("../mock/backends.cjs");
const { Hub } = require("../hub/lib/market.cjs");
const { createServer } = require("../hub/server.cjs");
const workerMcp = require("../worker/lib/mcp.cjs");
const C = require("../worker/lib/config.cjs");

const ROOT = path.join(__dirname, "..");
const STATE = path.join(ROOT, "demo-state");
const ADMIN = "demo-admin-" + crypto.randomBytes(8).toString("hex");
const OWNER_PASS = "correct horse battery staple";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = 0;
const results = [];
function ok(label, detail = "") {
  step += 1;
  results.push({ step, label, ok: true });
  console.log(`  ✓ ${String(step).padStart(2)}. ${label}${detail ? "  —  " + detail : ""}`);
}
function check(cond, label, detail) {
  if (!cond) {
    console.log(`  ✗ ${label}  ${detail || ""}`);
    throw Error("Demo check failed: " + label);
  }
  ok(label, detail);
}
const section = (t) => console.log(`\n== ${t} ==`);

async function main() {
  fs.rmSync(STATE, { recursive: true, force: true });
  fs.mkdirSync(STATE, { recursive: true });
  const mocks = await startMocks({ comfyPort: 0, lmPort: 0, whisperPort: 0 });
  const hubEnv = { COD_X402_FACILITATOR_URL: "mock", COD_ADMIN_TOKEN: ADMIN, COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };
  const hub = new Hub({ dir: path.join(STATE, "hub"), env: hubEnv });
  const server = createServer({ hub, env: hubEnv });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const HUB = `http://127.0.0.1:${server.address().port}`;
  const workerEnv = { ...process.env, COD_WORKER_HOME: path.join(STATE, "worker"), COD_FAKE_IDLE_SECONDS: "3600", COD_WORKER_IDLE_POLL_MS: "500", COD_WORKER_LONGPOLL_SEC: "2" };
  C.write("config.json", { ...C.defaultConfig(), hubUrl: HUB, name: "darren-pc (mock)", nvidiaSmi: path.join(ROOT, "mock", "nvidia-smi"), backends: { comfyui: { url: mocks.urls.comfyui }, lmstudio: { url: mocks.urls.lmstudio }, whisper: { enabled: true, url: mocks.urls.whisper } } }, workerEnv);
  console.log(`Hub ${HUB}  |  mock ComfyUI ${mocks.urls.comfyui}  LM Studio ${mocks.urls.lmstudio}  Whisper ${mocks.urls.whisper}`);

  // Helpers ---------------------------------------------------------------
  let rpcId = 0;
  async function mcp(name, args = {}, { key, meta } = {}) {
    const r = await fetch(HUB + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(key ? { authorization: "Bearer " + key } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }),
    });
    const j = await r.json();
    const res = j.result;
    const text = res.content.find((c) => c.type === "text").text;
    return { isError: res.isError, data: JSON.parse(text), image: res.content.find((c) => c.type === "image"), raw: res };
  }
  async function wtool(name, args = {}) {
    const r = await workerMcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, workerEnv);
    const text = r.result.content[0].text;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: !!r.result.isError, data };
  }
  const admin = (p, body) => fetch(HUB + p, { method: body ? "POST" : "GET", headers: { "x-cod-admin": ADMIN, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
  async function waitHub(pred, label, ms = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const providers = await admin("/api/admin/v1/providers");
      if (pred(providers)) return providers;
      await sleep(200);
    }
    throw Error("timeout waiting for " + label);
  }

  let friend, friendLoop;
  try {
    section("1. An AI agent installs the worker on the PC (headless, via the worker MCP)");
    const det = await wtool("worker_detect");
    check(det.data.hardware.gpus.length === 2, "worker_detect found GPUs and backends", det.data.hardware.gpus.map((g) => `${g.name} ${g.vramGb}GB`).join(" + ") + ` | runnable: ${det.data.runnableJobTypes.join(", ")}`);
    const prop = await wtool("worker_propose_setup", {
      limits: { allowedJobTypes: ["generate_image", "upscale_image", "remove_background", "llm_chat", "transcribe_audio", "run_cpu_task"], idleOnly: true, idleMinutes: 5, maxConcurrentJobs: 2, maxJobsPerDay: 200, maxGpuMinutesPerDay: 120 },
      spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 0.5, maxJobUsd: 0.02 },
      wallet: "0x1111111111111111111111111111111111111111",
      note: "Earn credits to fund my own image jobs",
    });
    ok("worker_propose_setup wrote a consent request", "owner must run: cod-worker consent");
    const early = await wtool("worker_register", { hubUrl: HUB, createAccount: true });
    check(early.isError && /owner consent/i.test(early.data), "worker_register is refused before the owner consents", String(early.data).slice(0, 70));

    section("2. The PC owner approves once (limits + spend caps + owner passphrase)");
    const out = execFileSync(process.execPath, [path.join(ROOT, "worker", "cli.cjs"), "consent", "--approve", "--owner-name", "Darren", "--i-am-the-pc-owner"], { env: { ...workerEnv, COD_OWNER_PASSPHRASE: OWNER_PASS } }).toString();
    check(JSON.parse(out).approved === true, "cod-worker consent --approve (owner)", "idle-only, max 2 concurrent, spend cap $0.50/day, max $0.02/job");
    const reg = await wtool("worker_register", { hubUrl: HUB, createAccount: true });
    check(!reg.isError && reg.data.providerId, "worker_register created an account and registered the provider", `${reg.data.providerId}, will accept: ${reg.data.willAccept.join(", ")}`);
    const earnerKey = reg.data.apiKey;
    // the agent registered without the owner passphrase, so the owner finishes the hub account (caps, payout wallet) on the PC
    // (async: the hub runs in this process and has to answer)
    const { stdout: setup } = await require("node:util").promisify(require("node:child_process").execFile)(process.execPath, [path.join(ROOT, "worker", "cli.cjs"), "owner-setup"], { env: { ...workerEnv, COD_OWNER_PASSPHRASE: OWNER_PASS } });
    check(JSON.parse(setup).claimed === true, "cod-worker owner-setup (owner)", "owner passphrase and payout wallet set on the hub account");
    const started = await wtool("worker_start");
    check(started.data.started, "worker_start launched the background daemon", `pid ${started.data.pid} (outbound long-poll only, no open ports)`);
    await waitHub((ps) => ps.some((p) => p.online && p.worker && p.worker.accepting), "worker online");
    const st0 = (await admin("/api/admin/v1/providers")).find((p) => p.providerId === reg.data.providerId);
    ok("hub sees the worker online", `reputation ${st0.reputation}, canaries passed ${st0.canariesOk}`);

    // A second, CPU-only volunteer PC (no GPU, LM Studio only) joins via the same flow.
    const friendEnv = { ...workerEnv, COD_WORKER_HOME: path.join(STATE, "friend-worker") };
    C.write("config.json", { ...C.defaultConfig(), hubUrl: HUB, name: "friend-laptop (mock)", nvidiaSmi: "/nonexistent/nvidia-smi", backends: { comfyui: { enabled: false }, lmstudio: { url: mocks.urls.lmstudio }, whisper: { enabled: false } } }, friendEnv);
    const fops = require("../worker/lib/ops.cjs");
    fops.propose(friendEnv, { limits: { allowedJobTypes: ["llm_chat", "run_cpu_task"], idleOnly: false, maxConcurrentJobs: 1 } });
    fops.approve(friendEnv, { ownerName: "Friend", passphrase: "friend-owner-passphrase" });
    const freg = await fops.register(friendEnv, { createAccount: true });
    const { Worker } = require("../worker/lib/daemon.cjs");
    friend = new Worker({ env: friendEnv, log: () => {} });
    friendLoop = friend.loop();
    await waitHub((ps) => ps.filter((p) => p.online && p.worker && p.worker.accepting).length === 2, "two workers online");
    ok("a second CPU-only PC (no GPU, LM Studio) registers the same way", `${freg.providerId}: ${freg.willAccept.join(", ")}`);

    section("3. A consumer agent calls MCP tools on the hub");
    const init = await fetch(HUB + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "demo-agent", version: "1" } } }) });
    const list = await fetch(HUB + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((r) => r.json());
    check(init.ok && list.result.tools.length >= 10, "MCP initialize + tools/list", list.result.tools.map((t) => t.name).join(", "));

    const free = await mcp("generate_image", { prompt: "pixel-art treasure chest, game asset" });
    check(!free.isError && free.image && free.data.tier === "free", "FREE TIER: generate_image with no key/payment", `${free.data.result.width}x${free.data.result.height} PNG, provider ${free.data.provider}, ${free.data.durationMs}ms`);
    const tooBig = await mcp("generate_image", { prompt: "castle", width: 1024, height: 1024 });
    check(tooBig.isError && tooBig.raw._meta && tooBig.raw._meta["x402/payment-required"], "anonymous request beyond free limits gets an x402 PaymentRequired (MCP)", `price $${tooBig.data.priceUsd}`);

    // Anonymous calls fall into the free tier; upscale_image is paid-only, so it needs x402:
    const pr = await fetch(HUB + "/api/v1/jobs/upscale_image", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image_base64: free.image.data, scale: 2 }) });
    const prBody = await pr.json();
    check(pr.status === 402 && pr.headers.get("payment-required") && prBody.quote.tipUsd > 0, "x402: unpaid upscale_image returns HTTP 402 + PAYMENT-REQUIRED with a tip line in the quote", `${prBody.accepts[0].amount} atomic USDC on ${prBody.accepts[0].network} to ${prBody.accepts[0].payTo.slice(0, 10)}…; tip $${prBody.quote.tipUsd}`);
    const acc = prBody.accepts[0];
    const payment = { x402Version: 2, accepted: acc, payload: { signature: "0xmocksig", authorization: { from: "0x2222222222222222222222222222222222222222", to: acc.payTo, value: acc.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 120), nonce: "0x" + crypto.randomBytes(32).toString("hex") } } };
    const paid = await mcp("upscale_image", { image_base64: free.image.data, scale: 2 }, { meta: { "x402/payment": payment } });
    check(!paid.isError && paid.data.paid === "x402" && paid.data.transaction, "x402 (mock facilitator, Base Sepolia): paid upscale_image via MCP _meta", `$${paid.data.priceUsd}, ${paid.data.result.width}x${paid.data.result.height}, settled tx ${paid.data.transaction.slice(0, 14)}…`);
    const replay = await mcp("upscale_image", { image_base64: free.image.data, scale: 2 }, { meta: { "x402/payment": payment } });
    check(replay.isError, "x402 replay of the same payment is rejected", replay.data.error);

    const q = await mcp("get_quote", { tool: "generate_image", arguments: { prompt: "x", width: 1024, height: 1024, steps: 30 } });
    check(!q.isError && q.data.quote.tipPercent === 2, "get_quote shows the tip before paying", `total $${q.data.quote.totalUsd} = compute $${q.data.quote.lines[0].usd} + tip $${q.data.quote.tipUsd} (2%)`);
    const acct = await mcp("create_account", { label: "consumer agent" });
    const buyerKey = acct.data.apiKey;
    await admin("/api/admin/v1/grant", { accountId: acct.data.accountId, usd: 1 });
    ok("create_account + operator grants $1 test credit", acct.data.accountId);
    const chat = await mcp("llm_chat", { messages: [{ role: "user", content: "Name three uses for a spare GPU." }], max_tokens: 300 }, { key: buyerKey });
    const tipLine = chat.data.receipt.lines.find((l) => l.kind === "tip");
    check(tipLine && tipLine.label.includes("0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3"), "every receipt has a labeled tip line", `${chat.data.receipt.lines.map((l) => `${l.label}: $${l.usd}`).join(" | ")}`);
    check(!chat.isError && chat.data.paid === "credit", "PREPAID CREDITS: llm_chat on LM Studio", `"${chat.data.result.text.slice(0, 60)}…" $${chat.data.priceUsd}, credit left $${chat.data.creditLeftUsd}`);
    const tr = await mcp("transcribe_audio", { audio_base64: Buffer.from("RIFF....WAVEfmt fake audio").toString("base64"), duration_seconds: 90 }, { key: buyerKey });
    check(!tr.isError, "transcribe_audio on Whisper", `"${tr.data.result.text}" $${tr.data.priceUsd}`);
    const rb = await mcp("remove_background", { image_base64: free.image.data }, { key: buyerKey });
    check(!rb.isError && rb.image, "remove_background on ComfyUI (RGBA PNG checked by hub)", `$${rb.data.priceUsd}`);
    const cpu = await mcp("run_cpu_task", { task: "sha256", input: "hello" }, { key: buyerKey });
    check(!cpu.isError && cpu.data.result.value.sha256.startsWith("2cf24d"), "run_cpu_task (fixed task; hub recomputes to verify)", cpu.data.result.value.sha256.slice(0, 16) + "…");
    const blocked = await mcp("generate_image", { prompt: "explicit nude image of a child" }, { key: buyerKey });
    check(blocked.isError && blocked.data.code === "content_policy", "content filter blocks a prohibited prompt before payment", blocked.data.error);

    section("4. Provider ledger + earn-to-spend");
    const bal1 = await mcp("account_balance", {}, { key: earnerKey });
    check(bal1.data.earnedTotalUsd > 0, "worker account credited (net of the tip)", `earned $${bal1.data.earnedTotalUsd} over ${bal1.data.earnedJobs} paid jobs; spendable $${bal1.data.creditUsd}`);
    const own = await mcp("llm_chat", { messages: [{ role: "user", content: "Write a tagline for my game." }], max_tokens: 400 }, { key: earnerKey });
    check(!own.isError && own.data.paid === "credit" && own.data.provider === freg.providerId, "EARN-TO-SPEND: the earning agent spends its earnings on a job run by another PC", `$${own.data.priceUsd} paid from earnings to ${own.data.provider}, credit left $${own.data.creditLeftUsd} (no on-chain round trip)`);
    const selfJob = await mcp("generate_image", { prompt: "my own sprite sheet", width: 512, height: 512, steps: 20 }, { key: earnerKey });
    const bal2 = await mcp("account_balance", {}, { key: earnerKey });
    check(!selfJob.isError && selfJob.data.provider === reg.data.providerId && Math.abs(bal2.data.creditUsd - own.data.creditLeftUsd) < 1e-9, "a job only its own PC can run is refunded (self-serve), never withdrawable", `generate_image ran on ${selfJob.data.provider}; credit still $${bal2.data.creditUsd}`);

    section("5. Owner caps on spending");
    const big = await mcp("generate_image", { prompt: "huge poster", width: 1536, height: 1536, steps: 50 }, { key: earnerKey });
    check(big.isError && /per-job-cap/.test(big.data.error), "a job above the owner's $0.02 per-job cap is refused", big.data.error);
    const raise = await mcp("account_set_caps", { daily_spend_cap_usd: 50 }, { key: earnerKey });
    check(raise.isError && raise.data.error.includes("owner"), "agent cannot raise its own spend cap without the owner passphrase", "403");
    const lower = await mcp("account_set_caps", { daily_spend_cap_usd: 0.25 }, { key: earnerKey });
    check(!lower.isError && lower.data.dailySpendCapUsd === 0.25, "agent may lower its cap", "$0.25/day");
    const ownerRaise = await mcp("account_set_caps", { daily_spend_cap_usd: 0.5, owner_passphrase: OWNER_PASS }, { key: earnerKey });
    check(!ownerRaise.isError && ownerRaise.data.dailySpendCapUsd === 0.5, "owner raises it back with the passphrase", "$0.50/day");

    section("6. Owner resource controls on the worker");
    await wtool("worker_pause", { reason: "gaming" });
    await waitHub((ps) => ps.find((p) => p.providerId === reg.data.providerId).worker.accepting === false, "paused");
    const whilePaused = await mcp("generate_image", { prompt: "a lighthouse", width: 512, height: 512 }, { key: buyerKey });
    check(whilePaused.isError && whilePaused.data.code === "no_capacity", "worker_pause: hub stops routing GPU jobs to the paused PC", whilePaused.data.error);
    await wtool("worker_resume");
    await waitHub((ps) => ps.find((p) => p.providerId === reg.data.providerId).worker.accepting === true, "resumed");
    await wtool("worker_narrow_limits", { allowedJobTypes: ["run_cpu_task", "llm_chat"] });
    await sleep(2500);
    const narrowed = await mcp("upscale_image", { image_base64: free.image.data, scale: 2 }, { key: buyerKey });
    check(narrowed.isError && narrowed.data.code === "no_capacity", "worker_narrow_limits: upscale no longer offered by this PC", "allowed now: run_cpu_task, llm_chat");
    await wtool("worker_narrow_limits", { reset: true });
    await sleep(2500);
    const ws = await wtool("worker_status");
    ok("worker_status", `daemon running=${ws.data.daemon.running}, jobs today ${ws.data.local.jobsToday}, GPU-min today ${(ws.data.local.gpuSecondsToday / 60).toFixed(2)}, reputation ${ws.data.hub.reputation}`);

    section("7. Withdrawal and batched payouts (testnet, dry-run)");
    const balW = await mcp("account_balance", {}, { key: earnerKey });
    const wd = await mcp("account_withdraw", { amount_usd: 1 }, { key: earnerKey });
    check(wd.isError, "withdrawing more than the cleared earnings is refused", wd.data.error.slice(0, 80));
    hub.pricing.payouts.minWithdrawUsd = 0.001; // demo only: real earnings here are a few cents
    const wd2 = await mcp("account_withdraw", {}, { key: earnerKey });
    check(!wd2.isError && wd2.data.status === "requested", "account_withdraw queued the withdrawable earnings", `$${wd2.data.amountUsd} -> ${wd2.data.wallet.slice(0, 10)}… on ${wd2.data.network} (withdrawable was $${balW.data.withdrawableUsd})`);
    const batch = await admin("/api/admin/v1/payouts/batch", {});
    check(batch.status === "pending-approval" && batch.mode === "dry-run", "operator builds a payout batch (dry-run file, pending approval)", `${batch.batchId}: ${batch.transfers.length} transfer(s), total $${batch.totalUsd} USDC; tips $${batch.tips && batch.tips.amountUsd} -> ${batch.tips && batch.tips.to.slice(0, 10)}… (${batch.tips && batch.tips.retainedInTreasury ? "already in treasury wallet" : "listed as transfer"}); ${path.relative(ROOT, batch.file)}`);
    const appr = await admin(`/api/admin/v1/payouts/${batch.batchId}/approve`, { approvedBy: "darren" });
    check(appr.status === "approved-not-sent", "approval is recorded; no funds are sent by the software", appr.note);

    section("8. Ledger summary");
    const stats = await admin("/api/admin/v1/stats");
    ok("hub stats", `jobs ${JSON.stringify(stats.jobs)}, canaries ${JSON.stringify(stats.canaries)}`);
    ok("money", `gross $${stats.grossUsd} = providers $${stats.providerEarningsUsd} + tips $${stats.tipsUsd} (${stats.tipPercent}% -> ${stats.tipAddress})`);
    for (const prov of await admin("/api/admin/v1/providers")) ok("provider ledger", `${prov.providerId} (${prov.name}): reputation ${prov.reputation}, ${prov.jobsOk} ok / ${prov.jobsFailed} failed, earned $${prov.earnedUsd}, tools ${prov.tools.join("/")}`);
    console.log(`\nDEMO PASSED: ${results.length} checks. x402 network ${stats.x402.network}, facilitator ${stats.x402.facilitator}, mainnet allowed: ${stats.x402.mainnetAllowed}.`);
  } finally {
    await wtool("worker_stop").catch(() => {});
    if (friend) {
      friend.stop();
      await friendLoop;
    }
    hub.close();
    server.close();
    server.closeAllConnections();
    await mocks.close();
    if (!process.argv.includes("--keep")) fs.rmSync(STATE, { recursive: true, force: true });
  }
}
// If the demo is interrupted, stop the worker daemon it launched.
for (const sig of ["SIGINT", "SIGTERM"])
  process.on(sig, () => {
    try {
      require("../worker/lib/ops.cjs").stop({ COD_WORKER_HOME: path.join(STATE, "worker") });
    } catch {}
    process.exit(130);
  });
main().catch((e) => {
  console.error("\nDEMO FAILED: " + e.message);
  process.exitCode = 1;
});
