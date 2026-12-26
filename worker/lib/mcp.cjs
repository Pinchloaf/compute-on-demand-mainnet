"use strict";
// Stdio MCP server so an AI agent can set up and run the worker headlessly.
// The agent can do everything EXCEPT approve the owner consent: approval needs
// the PC owner (cod-worker consent), and widening limits needs the owner passphrase.
const ops = require("./ops.cjs");
const C = require("./config.cjs");
const { approvalServer, pendingResult } = require("./approval-server.cjs");

// L-02 / D3: owner approvals happen on a local page (approval-server.cjs), never with a passphrase sent by the agent.
async function ownerApproval(env, { action, title, details, why, passphrase = "required", exec }) {
  const consent = C.read("consent.json", null, env);
  const hasPass = !!(consent && consent.ownerSecretHash);
  if (passphrase === "required" && !hasPass) throw Object.assign(Error(title + " needs the PC owner's passphrase, and no owner consent exists on this PC yet (the owner runs 'cod-worker consent'). It is never typed into the chat."), { code: "owner_approval_required" });
  const srv = approvalServer(env);
  const info = await srv.request({
    action, title, details: [...details, ["Why approval is needed", why]], passphrase, hasPassphrase: () => hasPass,
    exec: async (pass) => {
      if (pass != null && !C.checkOwnerSecret(env, pass, C.read("consent.json", null, env).ownerSecretHash)) throw Object.assign(Error("wrong passphrase"), { code: "owner_approval_required" });
      return exec(pass);
    },
  });
  return pendingResult(info, { action, summary: title, why });
}

const limitsSchema = {
  type: "object",
  properties: {
    allowedJobTypes: { type: "array", items: { type: "string", enum: C.JOB_TYPES } },
    idleOnly: { type: "boolean" }, idleMinutes: { type: "number" }, maxGpuUtilPct: { type: "number" },
    maxConcurrentJobs: { type: "integer" }, activeHours: { type: "string", description: "HH:MM-HH:MM local time" },
    maxJobsPerDay: { type: "integer" }, maxGpuMinutesPerDay: { type: "number" },
  },
};
const TOOLS = [
  { name: "worker_detect", description: "Detect this PC's GPUs/VRAM, CPU, RAM and local AI backends (ComfyUI :8188, LM Studio :1234, Whisper) and list which job types it could run.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.detect(env) },
  {
    name: "worker_propose_setup",
    description: "Propose earning limits for this PC (job types, idle-only, hours, concurrency, daily caps) and spend caps for the account. Writes a request the PC owner must approve with 'cod-worker consent'. Grants nothing by itself.",
    inputSchema: { type: "object", properties: { limits: limitsSchema, spendCaps: { type: "object", properties: { allowAgentSpend: { type: "boolean" }, dailySpendCapUsd: { type: "number" }, maxJobUsd: { type: "number" } } }, wallet: { type: "string" }, note: { type: "string" } } },
    run: (env, a) => ops.propose(env, { ...a, proposedBy: "agent" }),
  },
  { name: "worker_setup_status", description: "Whether owner consent exists, a proposal is pending, the worker is registered and the daemon is running, plus effective limits.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.status(env, { remote: false }) },
  {
    name: "worker_register",
    description: "Register this PC with the hub (after owner consent). Pass an existing cod_ak_ apiKey or createAccount=true. Earnings go to that account and can be spent on hub tools directly. A hubUrl other than the current hub is only accepted after the PC owner approves it on a page on this PC (approval_pending).",
    inputSchema: { type: "object", properties: { hubUrl: { type: "string" }, apiKey: { type: "string" }, createAccount: { type: "boolean" }, wallet: { type: "string" }, name: { type: "string" } } },
    // Audit t346 #2: an agent cannot move the worker (and its credentials) to another server; the owner approves the address.
    run: async (env, a) => {
      const args = { hubUrl: a.hubUrl, apiKey: a.apiKey, createAccount: a.createAccount, wallet: a.wallet, name: a.name };
      try {
        return await ops.register(env, args);
      } catch (e) {
        if (e.code !== "owner_approval_required") throw e;
        const target = C.checkHubUrl(args.hubUrl || C.loadConfig(env).hubUrl);
        return ownerApproval(env, { action: "change_hub", title: "Connect this PC to a different hub", details: [["New hub", target], ["Current hub", (C.read("credentials.json", null, env) || {}).hubUrl || C.loadConfig(env).hubUrl], ["Payout wallet", args.wallet || (C.read("consent.json", null, env) || {}).wallet || "none"]], why: "the hub receives this PC's account key and sends it jobs; only approve a hub you trust", exec: (pass) => ops.register(env, { ...args, ownerPassphrase: pass }) });
      }
    },
  },
  { name: "worker_start", description: "Start earning: launch the background worker daemon.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.startDetached(env) },
  { name: "worker_stop", description: "Stop the background worker daemon.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.stop(env) },
  { name: "worker_pause", description: "Pause taking jobs (daemon keeps running).", inputSchema: { type: "object", properties: { reason: { type: "string" } } }, run: (env, a) => ops.setPaused(env, true, a.reason) },
  { name: "worker_resume", description: "Resume taking jobs within the owner's limits.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.setPaused(env, false) },
  { name: "worker_narrow_limits", description: "Tighten limits below the owner's consent (never widens). Pass reset=true to clear narrowing.", inputSchema: { ...limitsSchema, properties: { ...limitsSchema.properties, reset: { type: "boolean" } } }, run: (env, a) => ops.narrow(env, a) },
  { name: "worker_status", description: "Live status: daemon, limits, why it is or isn't taking jobs, hub reputation, earnings, spendable and withdrawable balance.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.status(env) },
  { name: "account_balance", description: "Account balance at the hub: credit you can spend on jobs (earned + granted), withdrawable earnings, today's spend vs owner caps.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.balance(env) },
  { name: "account_withdraw", description: "Request a testnet USDC withdrawal of cleared earnings to the owner's payout wallet on file at the hub, the only allowed destination (queued for operator-approved batch payout).", inputSchema: { type: "object", properties: { amount_usd: { type: "number" } } }, run: (env, a) => ownerApproval(env, { action: "account_withdraw", title: "Request a withdrawal of cleared earnings to the payout wallet", details: [["Amount", a.amount_usd != null ? "$" + a.amount_usd : "all cleared earnings"]], why: "moving money is an owner action", passphrase: "if_set", exec: () => ops.withdraw(env, { amount_usd: a.amount_usd }) }) },
  {
    name: "enable_hosting",
    description: "Turn on agent hosting (rent sandboxed containers on this PC to other agents). Allowed if the PC owner granted you autonomy with the 'hosting' scope (limits are clamped to the owner's ceiling); otherwise it returns approval_pending with a link to a page on this PC where the owner approves (the passphrase is typed only there, never in the chat). Then call approval_status.",
    inputSchema: { type: "object", properties: { hosting: { type: "object", properties: { maxSessions: { type: "integer" }, maxCpus: { type: "number" }, maxRamGb: { type: "number" }, maxGpus: { type: "integer" }, maxDiskGb: { type: "number" }, allowedHours: { type: "string" }, networkPolicies: { type: "array", items: { type: "string", enum: ["none", "allowlist", "internet"] } }, allowedImages: { type: "array", items: { type: "string" } } } } } },
    run: async (env, a) => {
      try {
        return await ops.enableHosting(env, { hosting: a.hosting || {} }); // the owner's autonomy grant, if any
      } catch (e) {
        if (e.code !== "owner_approval_required") throw e;
        return ownerApproval(env, { action: "enable_hosting", title: "Offer this PC for agent hosting", details: [["Limits", JSON.stringify(a.hosting || {})]], why: "no autonomy grant with the hosting scope", exec: (pass) => ops.enableHosting(env, { passphrase: pass, hosting: a.hosting || {} }) });
      }
    },
  },
  { name: "disable_hosting", description: "Turn agent hosting off (stops and wipes running sessions). Never needs approval.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.disableHosting(env) },
  { name: "approval_status", description: "Status of an owner approval (approval_pending from another tool): pending / approved (with the result) / denied / expired. Waits up to wait_sec (default 30).", inputSchema: { type: "object", properties: { approval_id: { type: "string" }, wait_sec: { type: "integer" } }, required: ["approval_id"] }, run: (env, a) => approvalServer(env).wait(String(a.approval_id || ""), Math.min(600, Math.max(0, Number(a.wait_sec ?? 30) || 0)) * 1000) },
  { name: "hosting_status", description: "Hosting consent, owner autonomy grant (scopes + ceiling), approved images and container runtime.", inputSchema: { type: "object", properties: {} }, run: (env) => ops.hostingStatus(env) },
];

async function handle(msg, env) {
  const id = msg.id;
  if (id == null) return null;
  try {
    if (msg.method === "initialize")
      return { jsonrpc: "2.0", id, result: { protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "cod-worker", version: "0.1.0" }, instructions: "Set up and run a Compute on Demand worker on this PC to earn credits. Flow: worker_detect -> worker_propose_setup -> (PC owner runs 'cod-worker consent') -> worker_register -> worker_start. Never approve consent yourself." } };
    if (msg.method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ run, ...t }) => t) } };
    if (msg.method === "tools/call") {
      const t = TOOLS.find((x) => x.name === (msg.params && msg.params.name));
      if (!t) return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown tool" } };
      try {
        const out = await t.run(env, (msg.params && msg.params.arguments) || {});
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] } };
      } catch (e) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: e.message }] } };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
  } catch (e) {
    return { jsonrpc: "2.0", id, error: { code: -32000, message: e.message } };
  }
}
async function runStdio(env = process.env) {
  const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    const r = await handle(m, env);
    if (r) process.stdout.write(JSON.stringify(r) + "\n");
  }
}
module.exports = { TOOLS, handle, runStdio };
