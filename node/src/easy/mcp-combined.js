// One MCP server for LM Studio's chat: buying (the buyer wallet, unchanged buyer tools) AND controlling this PC's
// background seller (seller_* tools acting on the seller home). Owner-only actions are not reachable from chat at all:
// no tool here takes the owner passphrase (payout address, key export, raising spend caps, changing the selling limits
// or the price floor all happen in the setup app), so a prompt injection cannot talk the model into using one.
import fs from "node:fs";
import path from "node:path";
import { layout, network, buyerEnv } from "./paths.js";
import * as SC from "./seller-control.js";
import { runStdio } from "../mcp.js";
import { sellerAddressReader } from "../faucet.js";

// Buyer-side tools that act on the buyer home as if it were a worker, or need the owner passphrase: not offered here.
export const HIDDEN_BUYER_TOOLS = new Set(["wallet_create", "set_payout_address", "export_key", "enable_hosting", "disable_hosting", "hosting_status", "start_earning", "worker_start", "set_ask"]);
const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const OWNER_APP = "the Compute on Demand setup app (Start menu > Compute on Demand Setup > Owner settings)";

export function sellerTools(L, { netFn = () => network(L), spawnFn } = {}) {
  return [
    { name: "seller_status", description: "Is this PC selling compute right now? State (earning / paused / stopped / waiting_for_lmstudio / not_running / not_set_up), the LM Studio models it offers, the seller wallet, current price asks and the owner's limits.", inputSchema: obj(), run: async () => SC.status(L) },
    { name: "seller_start", description: "Start selling this PC's LM Studio model on the network (starts the background seller if needed, clears pause/stop). Only works inside the limits the PC owner approved in the setup app.", inputSchema: obj(), run: async () => SC.start(L, spawnFn ? { spawnFn } : {}) },
    { name: "seller_stop", description: "Stop selling: the background seller shuts down and stays off (also after a restart) until seller_start.", inputSchema: obj(), run: async () => SC.stop(L) },
    { name: "seller_pause", description: "Pause selling: keep the seller online but accept no new jobs (a running job finishes).", inputSchema: obj({ reason: { type: "string" } }), run: async (a) => SC.pause(L, a.reason ? String(a.reason).slice(0, 200) : undefined) },
    { name: "seller_resume", description: "Resume taking jobs after seller_pause.", inputSchema: obj(), run: async () => SC.resume(L) },
    { name: "seller_set_price", description: "Set this PC's minimum price as a ratio of the list price (1.0 = list, 0.8 = 20% cheaper, 1.5 = premium). tool = '*' (all), a job type ('llm_chat', 'run_cpu_task') or 'llm_chat@<model id>'. Cannot go below the owner's floor or above 10x.", inputSchema: obj({ tool: { type: "string" }, ratio: { type: "number" } }, ["tool", "ratio"]), run: async (a) => SC.setPrice(L, a.tool, a.ratio) },
    { name: "seller_earnings", description: "What this PC's seller wallet has earned (jobs, verifier fees), tips withheld, balance and reputation, from on-chain events.", inputSchema: obj(), run: async () => SC.earnings(L, netFn()) },
    { name: "seller_withdraw", description: "Send USDC from the seller wallet to the owner's payout address (the only allowed destination). amount_usd omitted = everything.", inputSchema: obj({ amount_usd: { type: "number" } }), run: async (a) => sellerWithdraw(L, netFn(), a.amount_usd) },
  ];
}
async function sellerWithdraw(L, net, amount) {
  const { AgentWallet } = await import("../wallet.js");
  const { chainProvider } = await import("../context.js");
  const w = new AgentWallet({ home: path.join(L.seller, "wallet"), env: process.env });
  if (!w.exists()) throw Object.assign(new Error("No seller wallet yet"), { code: "no_wallet" });
  return w.withdraw(await chainProvider(net.chain), net.chain, amount);
}

/** Buyer tools (minus HIDDEN_BUYER_TOOLS, set_spend_caps lower-only) + seller tools. */
export function combinedTools(rt, buyerList, L, opts = {}) {
  const out = [];
  for (const t of buyerList) {
    if (HIDDEN_BUYER_TOOLS.has(t.name)) continue;
    if (t.name === "set_spend_caps") {
      out.push({
        name: "set_spend_caps",
        description: "Lower the buyer wallet's dailySpendCapUsd / maxJobUsd / allowanceCapUsd. Raising a cap is an owner action done in " + OWNER_APP + ", not from chat.",
        inputSchema: obj({ dailySpendCapUsd: { type: "number" }, maxJobUsd: { type: "number" }, allowanceCapUsd: { type: "number" } }),
        run: async (a) => {
          try {
            return rt.wallet.setCaps({ dailySpendCapUsd: a.dailySpendCapUsd, maxJobUsd: a.maxJobUsd, allowanceCapUsd: a.allowanceCapUsd }, undefined);
          } catch (e) {
            if (e.code === "owner_approval_required" || e.code === "owner_locked") throw Object.assign(new Error("Raising spend caps needs the PC owner: use " + OWNER_APP + "."), { code: "owner_app_required" });
            throw e;
          }
        },
      });
      continue;
    }
    if (t.name === "earnings_summary") {
      out.push({ ...t, description: "BUYER wallet: what it spent on jobs (and anything it earned), balance - from on-chain events. For what this PC earned by selling, use seller_earnings." });
      continue;
    }
    out.push(t);
  }
  // before the setup created the buyer wallet, say what to do instead of "ENOENT ... wallet.json"
  const guarded = out.map((t) => ({ ...t, run: async (a) => { if (rt.wallet && typeof rt.wallet.exists === "function" && !rt.wallet.exists()) throw Object.assign(new Error("Buying is not set up on this PC yet. The owner opens the Compute on Demand setup app (Start menu > Compute on Demand Setup) and chooses Buy."), { code: "not_set_up" }); return t.run(a); } }));
  return [...guarded, ...sellerTools(L, opts), ...setupTools(L, opts)];
}

// ---- agent-driven setup: the agent can open the local setup page, never see its link/token, and never set the address
export const SETUP_TOOLS = new Set(["setup_status", "setup_begin", "setup_wait"]);
let sharedWizard = null;
const OPENED = "Opened the local setup page in the user's browser. Ask the user to enter their withdraw address and click Confirm there.";
const FALLBACK = "Could not open the browser automatically. Ask the user to open Start menu > Compute on Demand Setup, enter their withdraw address and click Confirm there.";

export async function ensureSetupServer(L, opts = {}) {
  if (sharedWizard && sharedWizard.L.data === L.data && sharedWizard.server.listening) return sharedWizard;
  const { createWizard } = await import("./wizard.js");
  const w = createWizard({ deps: { layout: L, ...(opts.wizardDeps || {}) } });
  await w.listen();
  w.server.unref?.();
  sharedWizard = w;
  w.untilDone().then(() => w.close()).catch(() => {});
  return w;
}

export function setupTools(L, opts = {}) {
  const status = () => SU_STATUS(L, opts);
  return [
    { name: "setup_status", description: "Is Compute on Demand set up on this PC? Returns configured, lmStudioDetected, mode, hasWallets, payoutSet, mcpConnected, funded, ownerPassphraseSet and missing steps. Call this first when a tool says setup is not done.", inputSchema: obj(), run: async () => status() },
    {
      name: "setup_begin",
      description: "Start setup: opens the local Compute on Demand setup page in the user's browser on this PC. The user enters their withdraw address and clicks Confirm there. Takes no arguments: the address and all settings are entered only by the user on that page. The page link is never returned.",
      inputSchema: obj(),
      run: async () => {
        const st = await status();
        const w = await ensureSetupServer(L, opts);
        const { openBrowser } = await import("./wizard.js");
        let opened = false;
        if (opts.openBrowser !== null) {
          try {
            opened = (await (opts.openBrowser || openBrowser)(w.url)) !== false;
          } catch {
            opened = false;
          }
        }
        return { status: opened ? "setup_page_opened" : "setup_page_not_opened", message: opened ? OPENED : FALLBACK, configured: st.configured, next: "Call setup_wait to wait until the user confirms, then setup_status." };
      },
    },
    {
      name: "setup_wait",
      description: "Wait until the user finishes setup on the local page, up to wait_sec seconds (default 60, max 120). Returns the current setup_status and whether it completed.",
      inputSchema: obj({ wait_sec: { type: "integer" } }),
      run: async (a = {}) => {
        const secs = Math.min(120, Math.max(0, Number(a.wait_sec ?? 60) || 0));
        const end = Date.now() + secs * 1000;
        let st = await status();
        while (!st.configured && Date.now() < end) {
          await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(50, end - Date.now()))));
          st = await status();
        }
        return { completed: st.configured, timedOut: !st.configured, setup: st };
      },
    },
  ];
}
async function SU_STATUS(L, opts) {
  const SU = await import("./setup.js");
  return SU.agentSetupStatus(L, { probeFn: opts.probeFn, ports: opts.ports, rpcBalance: opts.rpcBalance });
}

export const COMBINED_INSTRUCTIONS = "Setup: if this PC is not set up yet (a tool says so, or setup_status shows configured: false), call setup_begin. It opens a local setup page in the user's browser; ask the user to enter their withdraw address and click Confirm there, then call setup_wait. Never ask the user to type a withdraw address or passphrase into the chat. This server both BUYS compute (run_job, market_quote, ...) with the buyer wallet and CONTROLS this PC's seller (seller_status, seller_start, seller_stop, seller_pause, seller_resume, seller_set_price, seller_earnings, seller_withdraw). Owner settings (payout address, limits, raising spend caps, key export) are not available in chat; tell the user to open " + OWNER_APP + ". ";

export async function runCombined(env = process.env) {
  const L = layout(env);
  const net = network(L);
  const benv = await buyerEnv(L, net, env);
  if (!fs.existsSync(path.join(L.buyer, "wallet", "wallet.json"))) benv.COD_EASY_NO_WARMUP = "1";
  return runStdio(benv, { toolList: (rt, list) => combinedTools(rt, list, L, { netFn: () => net }), extraInstructions: COMBINED_INSTRUCTIONS, serverName: "compute-on-demand", faucetOpts: { sellerAddressFn: sellerAddressReader(L) } });
}
