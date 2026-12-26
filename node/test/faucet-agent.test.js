// COD-85: agent self-funding on Base Sepolia. testnet_faucet asks the free public agent faucet for test ETH / test USDC,
// only on chain 84532, only for this PC's own wallets. The faucet is mocked here (no network).
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { requestDrip, faucetTool, withFaucetTool, withFundingHint, fundingErrorHint, FAUCET_INSTRUCTIONS, AGENT_FAUCET_URL } from "../src/faucet.js";
import { AgentWallet } from "../src/wallet.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const A = "0x8397CF7a53cAC1196658b4A67892c2472a4fE91E";

function mockFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    const r = typeof reply === "function" ? reply(body) : reply;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.json) };
  };
  fn.calls = calls;
  return fn;
}
const okEth = { status: 200, json: { output: { tx_hash: "0x" + "11".repeat(32), asset: "eth", amount_wei: "500000000000000" } } };
const okUsdc = { status: 200, json: { output: { tx_hash: "0x" + "22".repeat(32), asset: "usdc", amount_usdc: "0.05" } } };

function home(chainId) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cod-faucet-"));
  fs.writeFileSync(path.join(d, "chain.json"), JSON.stringify({ chainId, rpcUrl: "http://127.0.0.1:1", usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }));
  return d;
}
async function rtFor(chainId, { wallet = true } = {}) {
  const d = home(chainId);
  const env = { ...process.env, COD_NODE_HOME: d, COD_HOME: d };
  const w = new AgentWallet({ home: path.join(d, "wallet"), env });
  if (wallet) await w.create({});
  return { env, wallet: w, dir: d };
}

test("USDC drip sends asset:'usdc' (without it the faucet sends ETH); ETH drip uses request_testnet_eth", async () => {
  const f = mockFetch((b) => (b.input.asset === "usdc" ? okUsdc : okEth));
  const u = await requestDrip(A, "usdc", { fetchFn: f });
  const e = await requestDrip(A, "eth", { fetchFn: f });
  assert.equal(f.calls[0].url, AGENT_FAUCET_URL);
  assert.deepEqual(f.calls[0].body, { task: "request_testnet_usdc", input: { address: A, asset: "usdc" } });
  assert.deepEqual(f.calls[1].body, { task: "request_testnet_eth", input: { address: A } });
  assert.equal(u.ok, true); assert.equal(u.amount, "0.05 USDC");
  assert.equal(e.ok, true); assert.equal(e.amount, "0.0005 ETH");
});

test("rate limit, failure, wrong asset and network errors are reported, not thrown", async () => {
  assert.equal((await requestDrip(A, "eth", { fetchFn: mockFetch({ status: 429, json: { error: "rate_limited", message: "one drip per address per 24h" } }) })).status, "rate_limited");
  assert.equal((await requestDrip(A, "usdc", { fetchFn: mockFetch({ status: 503, json: { error: "unavailable" } }) })).status, "failed");
  assert.equal((await requestDrip(A, "usdc", { fetchFn: mockFetch(okEth) })).status, "unexpected_asset");
  assert.equal((await requestDrip(A, "eth", { fetchFn: async () => { throw new Error("offline"); } })).status, "unreachable");
  await assert.rejects(requestDrip("0x123", "eth", { fetchFn: mockFetch(okEth) }), /bad wallet address/);
});

test("testnet_faucet funds this node's own wallet on Base Sepolia; 'both' asks for ETH and USDC", async () => {
  const rt = await rtFor(84532);
  const mine = await rt.wallet.address();
  const f = mockFetch((b) => (b.input.asset === "usdc" ? okUsdc : okEth));
  const out = await faucetTool(rt, { fetchFn: f }).run({});
  assert.equal(out.address, mine);
  assert.deepEqual(f.calls.map((c) => c.body.input.address), [mine, mine]);
  assert.deepEqual(out.results.map((r) => [r.asset, r.ok]), [["eth", true], ["usdc", true]]);
  assert.match(out.next, /wallet_balance/);
});

test("testnet_faucet refuses other chains and never contacts the faucet there", async () => {
  for (const id of [31337, 8453]) {
    const rt = await rtFor(id);
    const f = mockFetch(okEth);
    await assert.rejects(faucetTool(rt, { fetchFn: f }).run({}), (e) => e.code === "not_testnet");
    assert.equal(f.calls.length, 0);
    assert.equal(withFaucetTool(rt, [{ name: "x" }]).length, 1, "tool not offered on chain " + id);
  }
  const rt = await rtFor(84532);
  assert.deepEqual(withFaucetTool(rt, [{ name: "x" }]).map((t) => t.name), ["x", "testnet_faucet"]);
});

test("the agent cannot name an arbitrary address; seller wallet only when the server has one", async () => {
  const rt = await rtFor(84532);
  const f = mockFetch(okEth);
  const t = faucetTool(rt, { fetchFn: f });
  assert.ok(!("address" in t.inputSchema.properties));
  await assert.rejects(t.run({ wallet: "seller" }), (e) => e.code === "no_seller_wallet");
  const seller = "0x" + "ab".repeat(20);
  const t2 = faucetTool(rt, { fetchFn: f, sellerAddressFn: async () => seller });
  const out = await t2.run({ wallet: "seller", asset: "eth", address: "0x" + "cd".repeat(20) });
  assert.equal(out.address, seller);
  assert.equal(f.calls.at(-1).body.input.address, seller);
  const none = await rtFor(84532, { wallet: false });
  await assert.rejects(faucetTool(none, { fetchFn: f }).run({}), (e) => e.code === "no_wallet");
});

test("low-balance hints only on Base Sepolia", async () => {
  const sep = await rtFor(84532), local = await rtFor(31337);
  assert.match(withFundingHint(sep, "wallet_balance", { usdc: 0, eth: 0 }).testnet_funding, /testnet_faucet/);
  assert.equal(withFundingHint(sep, "wallet_balance", { usdc: 1, eth: 0.01 }).testnet_funding, undefined);
  assert.equal(withFundingHint(local, "wallet_balance", { usdc: 0, eth: 0 }).testnet_funding, undefined);
  const msg = "insufficient USDC: wallet 0x1 holds $0 and this job needs $0.01; add USDC to the wallet (nothing was locked)";
  assert.match(fundingErrorHint(sep, msg), /testnet_faucet/);
  assert.equal(fundingErrorHint(local, msg), msg);
  assert.equal(fundingErrorHint(sep, "insufficient USDC allowance: raise the cap"), "insufficient USDC allowance: raise the cap");
  assert.match(FAUCET_INSTRUCTIONS, /faucet\.circle\.com/);
  assert.match(FAUCET_INSTRUCTIONS, /Base Sepolia only/);
});

function mcpSession(env, args) {
  const p = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const rl = readline.createInterface({ input: p.stdout });
  const pending = new Map();
  rl.on("line", (l) => { try { const m = JSON.parse(l); if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch {} });
  let id = 0;
  const call = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); setTimeout(() => rej(new Error("timeout " + method)), 30000).unref(); });
  return { call, close: () => p.kill() };
}

test("MCP server on Base Sepolia: instructions mention testnet_faucet and tools/list offers it; anvil: neither", { timeout: 60000 }, async () => {
  const cli = path.join(here, "..", "src", "cli.js");
  for (const [id, want] of [[84532, true], [31337, false]]) {
    const d = home(id);
    const s = mcpSession({ ...process.env, COD_NODE_HOME: d, COD_HOME: d, COD_EASY_NO_WARMUP: "1" }, [cli, "mcp"]);
    try {
      const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
      const list = await s.call("tools/list");
      const has = list.result.tools.some((t) => t.name === "testnet_faucet");
      assert.equal(has, want, "tool on chain " + id);
      assert.equal(/testnet_faucet/.test(init.result.instructions), want, "instructions on chain " + id);
    } finally { s.close(); }
  }
});
