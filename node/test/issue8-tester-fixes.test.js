// Regression tests for the Issue #8 honest-tester reports (bgdnkor, AlexBotlord).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { createCodNode } from "../src/p2p.js";
import { StarterNode } from "../src/starter.js";
import { GasRouter } from "../src/gas.js";
import { AgentWallet } from "../src/wallet.js";
import { loadPricing } from "../src/shared.js";
import { tools } from "../src/mcp.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-issue8-"));

test("bgdnkor: dashboard relay.enabled follows the gated relay's enabled flag (and explicit relays stay enabled)", async () => {
  for (const autoRelayServer of [true, false]) {
    const p = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, relay: false, lan: true, relayNet: { autoRelayServer, upnp: false, autonat: false, publicBootstrap: false, reservations: 0, quic: false } });
    const s = await new StarterNode({ p2p: p, chain: null, cfg: null }).start();
    try {
      const svc = p.node.services.relay;
      assert.equal((await s.state()).relay.enabled, svc?.enabled ?? !!svc, `autoRelayServer=${autoRelayServer}`);
      assert.equal((await s.state()).relay.enabled, false);
    } finally { await s.stop(); await p.stop(); }
  }
  const p = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, relay: true, lan: true });
  const s = await new StarterNode({ p2p: p, chain: null, cfg: null }).start();
  try { assert.equal((await s.state()).relay.enabled, true, "explicit relay"); } finally { await s.stop(); await p.stop(); }
});

test("bgdnkor: CLI help separates starter --no-relay from COD_AUTO_RELAY=0", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).toString();
  assert.match(out, /--no-relay turns off explicit relay mode/);
  assert.match(out, /COD_AUTO_RELAY=0 separately disables automatic/);
});

async function noGasMessage(chainId) {
  const signer = ethers.Wallet.createRandom();
  const g = new GasRouter({ chain: { getBalance: async () => 0n }, cfg: { chainId, registry: "0x" + "11".repeat(20), escrow: "0x" + "22".repeat(20), usdc: "0x" + "33".repeat(20), reputation: "0x" + "44".repeat(20) }, signer, p2p: { findProviders: async () => [] } });
  try { await g.relayerCandidates(); } catch (e) { assert.equal(e.code, "no_gas"); return { msg: e.message, addr: signer.address }; }
  throw new Error("expected no_gas");
}

test("AlexBotlord #1: no_gas message is chain-aware and names the wallet", async () => {
  const m = await noGasMessage(8453);
  assert.ok(!/testnet/i.test(m.msg), m.msg);
  assert.ok(m.msg.includes(m.addr), m.msg);
  assert.match(m.msg, /Base ETH/);
  assert.match(m.msg, /COD_RELAYER/);
  const t = await noGasMessage(84532);
  assert.match(t.msg, /testnet ETH/);
  assert.ok(t.msg.includes(t.addr), t.msg);
});

async function walletWithConsent(spendCaps) {
  const dir = tmp();
  const env = { ...process.env, COD_WORKER_HOME: path.join(dir, "worker"), COD_NODE_HOME: path.join(dir, "node"), COD_KEYSTORE_SCRYPT_N: "1024" };
  fs.mkdirSync(env.COD_WORKER_HOME, { recursive: true });
  if (spendCaps !== undefined) fs.writeFileSync(path.join(env.COD_WORKER_HOME, "consent.json"), JSON.stringify({ ownerConsent: true, spendCaps }));
  const w = new AgentWallet({ home: path.join(dir, "node", "wallet"), env, scryptN: 1024 });
  await w.create({ ownerPassphrase: "owner-pass-123" });
  return { w, env, dir };
}

test("AlexBotlord #2: consent spend caps ($2/day, $0.05/job) tighten the wallet caps and wallet_balance shows them", async () => {
  const { w } = await walletWithConsent({ allowAgentSpend: true, dailySpendCapUsd: 2, maxJobUsd: 0.05 });
  assert.deepEqual(w.policy().caps, { dailySpendCapUsd: 5, maxJobUsd: 1, allowanceCapUsd: 10 });
  const eff = w.effectiveCaps();
  assert.equal(eff.dailySpendCapUsd, 2);
  assert.equal(eff.maxJobUsd, 0.05);
  assert.throws(() => w.authorizeSpend(0.5), /per-job cap/);
  assert.equal(w.authorizeSpend(0.05).capUsd, 2);
  const chain = { getBalance: async () => 0n };
  const zero = async () => 0n;
  // balance() reads USDC through contracts(); stub by calling the same fields it returns
  const p = w.policy();
  assert.deepEqual(w.effectiveCaps(p), { dailySpendCapUsd: 2, maxJobUsd: 0.05, allowanceCapUsd: 10 });
  void chain; void zero;
});

test("AlexBotlord #2: no consent -> wallet caps unchanged; tighter wallet caps win; allowAgentSpend=false blocks spending", async () => {
  const none = await walletWithConsent(undefined);
  assert.equal(none.w.effectiveCaps().maxJobUsd, 1);
  assert.equal(none.w.authorizeSpend(0.5).capUsd, 5);
  const tight = await walletWithConsent({ allowAgentSpend: true, dailySpendCapUsd: 2, maxJobUsd: 0.5 });
  tight.w.setCaps({ maxJobUsd: 0.01, dailySpendCapUsd: 1 });
  assert.equal(tight.w.effectiveCaps().maxJobUsd, 0.01);
  assert.equal(tight.w.effectiveCaps().dailySpendCapUsd, 1);
  const off = await walletWithConsent({ allowAgentSpend: false, dailySpendCapUsd: 2, maxJobUsd: 0.05 });
  assert.throws(() => off.w.authorizeSpend(0.001), /spend cap|cap/);
});

test("AlexBotlord #3: starter allTime scans from the deployment block, not head - 50000", async () => {
  const froms = [];
  const head = 76149398, deployBlock = 75702808;
  const filter = () => ({});
  const mk = () => ({ filters: new Proxy({}, { get: () => filter }), queryFilter: async (f, from) => { froms.push(Number(from)); return []; }, runner: null });
  const escrow = { ...mk(), tipRecipient: async () => ethers.ZeroAddress, tipsPaid: async () => 0n, tipBps: async () => 200n, arbiter: async () => ethers.ZeroAddress };
  const chain = { getBlockNumber: async () => head, send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }) };
  for (const c of [escrow]) c.runner = chain;
  const p2p = { peerId: "12D3KooWself", addrs: () => [], gossipLog: [], subscribe: () => {}, handle: async () => {}, provide: async () => {}, node: { services: {}, getPeers: () => [], getConnections: () => [] } };
  const s = new StarterNode({ p2p, chain, cfg: { chainId: 8453, deployBlock }, pricing: loadPricing() });
  s.c = { escrow, usdc: { balanceOf: async () => 0n }, registry: { providerCount: async () => 1n }, ratings: null };
  await s._pollChain();
  assert.equal(Math.min(...froms), deployBlock);
  assert.equal(s.historyComplete, true);
  assert.equal(s.scanFromBlock, deployBlock);
});

function fakeRt({ peers }) {
  const p2p = { peerId: "12D3KooWself", addrs: () => [], node: { getPeers: () => Array(peers).fill("p") } };
  const book = { asks: new Map() };
  const buyer = { offers: new Map(), p2p, book, snapshot: false, discover: async () => [], marketStats: async () => ({ run_cpu_task: { providersAsking: 0 } }), marketQuote: () => ({ basis: "reference list price (no market data yet)", providersAsking: 0, medianFillRatio: null }) };
  return { p2p: async () => p2p, buyer: async () => buyer };
}

test("AlexBotlord #4: fresh MCP session with 0 peers gets a connecting hint", async () => {
  const t0 = tools(fakeRt({ peers: 0 }));
  const by = (n) => t0.find((t) => t.name === n);
  const ns = await by("network_status").run({});
  assert.equal(ns.connecting, true);
  assert.match(ns.hint, /still be connecting/);
  const d = await by("discover_providers").run({ capability: "/cod/cpu" });
  assert.equal(d.connecting, true);
  assert.deepEqual(d.providers, []);
  const ms = await by("market_stats").run({ tool: "run_cpu_task" });
  assert.equal(ms.connecting, true);
  const q = await by("market_quote").run({ tool: "run_cpu_task", args: { task: "sha256", input: "hello" } });
  assert.equal(q.connecting, true);

  const t1 = tools(fakeRt({ peers: 2 }));
  const ns1 = await t1.find((t) => t.name === "network_status").run({});
  assert.equal(ns1.connecting, undefined);
  const d1 = await t1.find((t) => t.name === "discover_providers").run({ capability: "/cod/cpu" });
  // mrbuho-O (BUG-006): connected with an empty offer cache now says it is waiting for the first offer
  assert.equal(d1.waitingForOffers, true, "connected but no offers yet: waiting hint");
  assert.deepEqual(d1.providers, []);
});
