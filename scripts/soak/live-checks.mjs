// Live checks for the soak-fix batch (#20-#24). LOCAL anvil only. Never prints keys/tokens.
// env: REPO COD_NODE_HOME COD_CHAIN_FILE COD_BOOTSTRAP MODE=t0|burst|emoji|dry|plain MODEL=<remote model id> [N=3]
// Each check prints one JSON line {check, ...}. The MCP server is started right before the first call: NO warm-up, no discovery wait.
import { spawn } from "node:child_process"; import readline from "node:readline"; import path from "node:path"; import fs from "node:fs";
const E = process.env;
const env = { COD_LAN: "1", COD_LISTEN: "/ip4/0.0.0.0/tcp/0", COD_KEYSTORE_SCRYPT_N: "1024", COD_SKIP_ACL: "1", ...E };
delete env.COD_ALLOW_MAINNET;
const chain = JSON.parse(fs.readFileSync(E.COD_CHAIN_FILE, "utf8"));
if (chain.chainId !== 31337) throw new Error("local chain only");
const T0 = Date.now();
const p = spawn(process.execPath, [path.join(E.REPO, "node", "src", "cli.js"), "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
const errLines = []; p.stderr.on("data", (d) => errLines.push(String(d)));
let id = 0; const wait = new Map();
readline.createInterface({ input: p.stdout }).on("line", (l) => { try { const m = JSON.parse(l); wait.get(m.id)?.(m); } catch {} });
const rpc = (method, params, ms = 300000) => new Promise((res) => { const i = ++id; const t = setTimeout(() => { wait.delete(i); res({ result: { isError: true, structuredContent: { error: "driver timeout" } } }); }, ms); wait.set(i, (m) => { clearTimeout(t); res(m); }); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
const tool = async (name, args) => { const r = (await rpc("tools/call", { name, arguments: args })).result || {}; let sc = r.structuredContent; if (Array.isArray(sc)) sc = { list: sc }; if (!sc) { try { sc = JSON.parse(r.content?.[0]?.text); } catch { sc = { text: String(r.content?.[0]?.text ?? "").slice(0, 300) }; } } return { ...sc, _err: !!r.isError }; };
await rpc("initialize", {});
const MODEL = E.MODEL, MODE = E.MODE || "t0";
const bal = async () => (await tool("wallet_balance", {})).usdc;
const slim = (r, t0) => ({ status: r.status, code: r.code, jobId: r.jobId, busy: r.busy, lockedUsd: r.lockedUsd, price: r.receipt?.priceUsd, tokens: r.result?.usage?.prompt_tokens, ms: Date.now() - t0, err: String(r.error || r.reason || "").slice(0, 200), busySkipped: r.market?.busySkipped?.length, text: String(r.result?.text ?? "").slice(0, 40) });
const job = async (content, max_tokens, extra = {}) => { const t0 = Date.now(); const r = await tool("run_job", { tool: "llm_chat", args: { model: MODEL, messages: [{ role: "user", content }], max_tokens }, disputable: false, max_price_usd: 0.01, wait_sec: 120, ...extra }); return slim(r, t0); };
const out = (o) => console.log(JSON.stringify(o));
if (E.WARM) await new Promise((r) => setTimeout(r, Number(E.WARM) * 1000)); // only for OLD code that cannot bid at t=0
if (E.PRE) for (let i = 0; i < 12; i++) { const d = await tool("discover_providers", { capability: "/cod/llm" }); out({ check: "pre-discover", try: i + 1, providers: (d.list || []).length }); if ((d.list || []).length >= 2) break; await new Promise((r) => setTimeout(r, 3000)); } // what the old soak driver did: OLD code cannot bid at t=0
const b0 = await bal();
if (MODE === "t0") {
  const a = await job("What is the capital of Canada? One sentence.", 32); // first call, as early as possible
  out({ check: "t0-first-call", sinceSpawnMs: Date.now() - T0, ...a, balBefore: b0, balAfter: await bal() });
  const b = await job("How many legs does a spider have? One sentence.", 32);
  out({ check: "t0-second-call", ...b, balAfter: await bal() });
} else if (MODE === "burst") {
  const n = Number(E.N || 3);
  const warm = await job("Say hi.", 8); out({ check: "burst-warm", ...warm });
  const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: n }, (_, i) => job(`Name one animal starting with the letter ${"ABCDEFG"[i]}. One word.`, 16)));
  out({ check: "burst", n, wallMs: Date.now() - t0, results: rs, paid: rs.filter((r) => r.status === "Paid").length, busyBeforeLock: rs.filter((r) => r.busy).length, fundedStuck: rs.filter((r) => r.status === "Funded").length, balBefore: b0, balAfter: await bal() });
} else if (MODE === "stagger") {
  // A keeps the (cap-1) provider busy ~10 s; B arrives 3 s later, after A is running: the provider must answer B's bid with a busy decline, B waits and re-bids
  await job("Say hi.", 8); // warm: discovery + first bid out of the way so A is really running when B arrives
  const A = job("Write a ~200 word story about a lighthouse keeper.", 300);
  await new Promise((r) => setTimeout(r, 3000));
  const t0 = Date.now();
  const B = await job("Name the largest planet. One word.", 16);
  out({ check: "stagger-B", expectation: "Paid after A finished (waited, not unfilled)", ...B, startedAfterAms: 3000, balBefore: b0 });
  out({ check: "stagger-A", ...(await A), balAfter: await bal() });
} else if (MODE === "emoji") {
  const big = "🧨🫠".repeat(1500); // 3000 emoji: the old chars/4 estimate said ~750-1500 tokens, a real tokenizer says ~6000
  const r1 = await job("Count the emoji: " + big, 30); out({ check: "emoji-3000", expectation: "refused before the lock (nothing locked, no jobId)", ...r1, balBefore: b0, balAfter: await bal() });
  const small = "🧨🫠".repeat(300);
  const r2 = await job("Count the emoji: " + small, 30); out({ check: "emoji-600-fits", expectation: "Paid", ...r2, balAfter: await bal() });
  const r3 = await job("What is 2+2? One sentence.", 20); out({ check: "emoji-control-short", ...r3, balAfter: await bal() });
} else if (MODE === "dry") {
  const r = await job("Say hi.", 16);
  out({ check: "dry-wallet", expectation: "insufficient_usdc, nothing bid or locked", ...r, balBefore: b0, balAfter: await bal() });
} else if (MODE === "plain") {
  out({ check: "plain", ...(await job(E.PROMPT || "What is 17 times 23? One sentence.", Number(E.MAXTOK || 32))), balBefore: b0, balAfter: await bal() });
}
if (E.ERRFILE) fs.writeFileSync(E.ERRFILE, errLines.join(""));
p.kill(); process.exit(0);
