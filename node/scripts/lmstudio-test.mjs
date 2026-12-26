// LM Studio buy test on one PC (Base Sepolia TESTNET): a provider node serves your LM Studio model, and
// LM Studio's chat uses `cod-node mcp` (the buyer) to buy a job from it through the real escrow contracts.
//   (LM Studio on another port / with "require authentication": COD_LMS_URL=http://127.0.0.1:1235 COD_LMS_API_KEY=<key> node ... setup)
//   node node/scripts/lmstudio-test.mjs setup      write configs, propose limits, create the provider's p2p key
//   node node/scripts/lmstudio-test.mjs consent    PC OWNER: approve limits + choose the owner passphrase; creates both wallets
//   node node/scripts/lmstudio-test.mjs provider   run the provider (keep this window open)
//   node node/scripts/lmstudio-test.mjs mcp-entry  print the LM Studio mcp.json entry for the buyer
//   node node/scripts/lmstudio-test.mjs status     wallet addresses + test ETH/USDC balances
// Homes: %USERPROFILE%\.cod-provider (provider) and %USERPROFILE%\.cod-buyer (LM Studio's buyer agent).
// Wallets are new, local and encrypted; their keys never leave this PC. Fund them with TESTNET ETH/USDC only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { privateKeyFromProtobuf, generateKeyPair, privateKeyToProtobuf } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { AgentWallet } from "../src/wallet.js";
import { C } from "../src/shared.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..");
const CLI = path.join(REPO, "node", "src", "cli.js");
const WORKER_CLI = path.join(REPO, "worker", "cli.cjs");
const CHAIN = path.join(REPO, "networks", "base-sepolia", "chain.json");
const PROV = process.env.COD_LMS_PROVIDER_HOME || path.join(os.homedir(), ".cod-provider");
const BUY = process.env.COD_LMS_BUYER_HOME || path.join(os.homedir(), ".cod-buyer");
const PORT = Number(process.env.COD_LMS_PORT || 4011);
const LMSTUDIO = process.env.COD_LMS_URL || "http://127.0.0.1:1234";
const PAYOUT = process.env.COD_LMS_PAYOUT || null; // YOUR withdrawal address (required before the wallets are created; no default)
const provEnv = () => ({ ...process.env, COD_NODE_HOME: PROV, COD_WORKER_HOME: path.join(PROV, "worker"), COD_CHAIN_FILE: CHAIN, COD_LAN: "1", COD_LISTEN: `/ip4/127.0.0.1/tcp/${PORT}` });
const out = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

async function peerId(home) {
  fs.mkdirSync(home, { recursive: true });
  const f = path.join(home, "peer-key.pb");
  if (!fs.existsSync(f)) fs.writeFileSync(f, privateKeyToProtobuf(await generateKeyPair("Ed25519")), { mode: 0o600 });
  return peerIdFromPrivateKey(privateKeyFromProtobuf(fs.readFileSync(f))).toString();
}
async function mcpEntry() {
  return {
    "compute-on-demand": {
      command: process.execPath,
      args: [CLI, "mcp"],
      env: { COD_NODE_HOME: BUY, COD_CHAIN_FILE: CHAIN, COD_LAN: "1", COD_LISTEN: "/ip4/127.0.0.1/tcp/0", COD_BOOTSTRAP: `/ip4/127.0.0.1/tcp/${PORT}/p2p/${await peerId(PROV)}` },
    },
  };
}
const wallet = (home) => new AgentWallet({ home: path.join(home, "wallet"), env: process.env });
const addr = async (home) => (wallet(home).exists() ? await wallet(home).address() : null);

const cmd = process.argv[2];
if (!fs.existsSync(CHAIN)) throw new Error(`missing ${CHAIN}`);
if (cmd === "setup") {
  const env = provEnv();
  fs.mkdirSync(env.COD_WORKER_HOME, { recursive: true });
  fs.mkdirSync(BUY, { recursive: true });
  // Offer only LM Studio (and CPU tasks); ComfyUI/Whisper off for this test.
  const cfg = C.read("config.json", null, env) || C.defaultConfig();
  cfg.name = cfg.name || os.hostname();
  cfg.backends = { ...cfg.backends, comfyui: { ...(cfg.backends?.comfyui || {}), enabled: false }, whisper: { ...(cfg.backends?.whisper || {}), enabled: false }, lmstudio: { ...(cfg.backends?.lmstudio || {}), enabled: true, url: LMSTUDIO, ...(process.env.COD_LMS_API_KEY ? { apiKey: process.env.COD_LMS_API_KEY } : {}) } };
  C.write("config.json", cfg, env);
  if (!C.read("consent.json", null, env)) {
    const r = spawnSync(process.execPath, [WORKER_CLI, "propose", "--by", "lmstudio-test", "--allow", "llm_chat,run_cpu_task", "--idle-only", "false", "--max-concurrent", "1"], { env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  }
  const { probeLmStudio } = createRequire(import.meta.url)(path.join(REPO, "worker", "lib", "backends.cjs"));
  const probe = await probeLmStudio(cfg.backends.lmstudio, cfg);
  out({ lmStudioProbe: probe.ok ? { ok: true, models: probe.models } : { ok: false, reason: probe.reason, fix: "start the LM Studio server, load a chat model, and set COD_LMS_URL (Developer tab shows the port) and COD_LMS_API_KEY if it requires auth, then run setup again" } });
  out({ providerHome: PROV, buyerHome: BUY, providerPeerId: await peerId(PROV), chain: CHAIN, lmStudio: LMSTUDIO, consent: C.read("consent.json", null, env) ? "approved" : "waiting for the PC owner: node node/scripts/lmstudio-test.mjs consent" });
} else if (cmd === "consent") {
  const env = provEnv();
  if (!C.read("consent.json", null, env)) {
    const r = spawnSync(process.execPath, [WORKER_CLI, "consent"], { env, stdio: "inherit" });
    if (r.status !== 0 || !C.read("consent.json", null, env)) process.exit(1);
  }
  const ownerSecretHash = C.read("consent.json", null, env).ownerSecretHash;
  if ((!wallet(PROV).exists() || !wallet(BUY).exists()) && !(PAYOUT && ethers.isAddress(PAYOUT))) {
    console.error('Set your own withdrawal address first (it is fixed when the wallets are created), e.g. PowerShell:  $env:COD_LMS_PAYOUT = "0xYourBaseAddress"  then run consent again. (Easier: the easy installer, docs/easy-install.md.)');
    process.exit(1);
  }
  const p = await wallet(PROV).create({ ownerSecretHash, payoutAddress: PAYOUT });
  const b = await wallet(BUY).create({ ownerSecretHash, payoutAddress: PAYOUT, caps: { dailySpendCapUsd: 1, maxJobUsd: 0.05, allowanceCapUsd: 1 } });
  out({ providerWallet: p.address, buyerWallet: b.address, payoutAddress: PAYOUT, note: "Both wallets use your owner passphrase for withdrawals/export. Send these two addresses to fund them with TESTNET ETH (gas) and test USDC (buyer)." });
} else if (cmd === "provider") {
  const p = spawn(process.execPath, [CLI, "start-earning"], { env: provEnv(), stdio: "inherit" });
  p.on("exit", (c) => process.exit(c ?? 0));
} else if (cmd === "mcp-entry") {
  out({ mcpServers: await mcpEntry() });
} else if (cmd === "status") {
  const chainCfg = JSON.parse(fs.readFileSync(CHAIN, "utf8"));
  const rpc = new ethers.JsonRpcProvider(chainCfg.rpcUrl, 84532, { staticNetwork: true });
  const usdc = new ethers.Contract(chainCfg.usdc, ["function balanceOf(address) view returns (uint256)"], rpc);
  const row = async (label, a) => (a ? { [label]: a, eth: ethers.formatEther(await rpc.getBalance(a)), usdc: ethers.formatUnits(await usdc.balanceOf(a), 6) } : { [label]: "no wallet yet (run consent)" });
  out([await row("provider", await addr(PROV)), await row("buyer", await addr(BUY))]);
} else {
  out(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(0, 8).join("\n"));
  process.exit(1);
}
