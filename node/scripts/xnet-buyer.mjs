// Buyer side of the cross-network test (Base Sepolia TESTNET). Drives `cod-node mcp` over stdio like LM Studio.
//   COD_NODE_HOME=<funded buyer home> COD_BOOTSTRAP=<wss relay multiaddr> node node/scripts/xnet-buyer.mjs [tool ...]
// Default: network_status, discover_providers /cod/llm, one llm_chat job (disputable:false unless XNET_DISPUTABLE=1),
// then a second, longer one (max_tokens 400) so the relayed connection carries more than a few bytes.
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
const env = { COD_CHAIN_FILE: path.resolve(path.dirname(CLI), "..", "..", "networks", "base-sepolia", "chain.json"), COD_LISTEN: "/ip4/127.0.0.1/tcp/0", ...process.env };
if (!env.COD_BOOTSTRAP && !env.COD_NODE_HOME) throw new Error("set COD_BOOTSTRAP (and COD_NODE_HOME)");
const p = spawn(process.execPath, [CLI, "mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
let id = 0; const wait = new Map();
readline.createInterface({ input: p.stdout }).on("line", (l) => { try { const m = JSON.parse(l); wait.get(m.id)?.(m); } catch {} });
const rpc = (method, params) => new Promise((res) => { const i = ++id; wait.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
const call = async (name, args, sleepMs = 0) => {
  if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
  const t0 = Date.now();
  const r = (await rpc("tools/call", { name, arguments: args })).result;
  const j = JSON.stringify(r.structuredContent ?? r.content, null, 1);
  console.log(`\n=== ${name} (${Date.now() - t0} ms) ${r.isError ? "ERROR" : ""}\n${j.length > 2500 ? j.slice(0, 2500) + "\n...[cut]" : j}`);
  return r.structuredContent;
};
const disputable = process.env.XNET_DISPUTABLE === "1";
await rpc("initialize", {});
await call("wallet_balance", {});
// wait for the relay connection and the DHT to find the provider (up to ~90 s)
let provs = [];
for (let i = 0; i < 18 && !provs.length; i++) {
  await call("network_status", {}, i ? 5000 : 3000);
  provs = (await call("discover_providers", { capability: "/cod/llm" })) || [];
  if (!Array.isArray(provs)) provs = [];
}
if (!provs.length) { console.log("\nNO PROVIDER FOUND. Is the PC window still running, and is COD_BOOTSTRAP exactly the line it printed?"); p.kill(); process.exit(2); }
console.log("\nprovider addrs seen by the buyer:", JSON.stringify(provs.map((x) => x.addrs)));
for (const [content, max_tokens] of [["Say hi in 3 words", 20], ["Write a 200 word story about two computers that meet across the internet.", 400]]) {
  await call("run_job", { tool: "llm_chat", args: { messages: [{ role: "user", content }], max_tokens }, disputable, max_price_usd: 0.01, wait_sec: 55 });
}
p.kill(); process.exit(0);
