
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { GasRouter } from "../src/gas.js";
import { commitCost, isBelowGasCost, netPayout, waitForRelease } from "../src/gas-cost.js";
import { PROTO } from "../src/p2p.js";

import { ProviderNode, signOffer } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { MarketBook, publicArgs, newBidId } from "../src/market.js";
import { loadPricing } from "../src/shared.js";
import * as SEAL from "../src/seal.js";

const CFG = { chainId: 31337, escrow: "0x00000000000000000000000000000000000e5c00", registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const ARGS = { task: "sha256", input: "x" };
const pid = (n) => "12D3KooW" + String(n).padStart(44, "A");
const SPEC = "0x" + "ab".repeat(32);
const oracle = new ethers.Interface(["function getL1Fee(bytes data) view returns (uint256)"]);
const feed = new ethers.Interface(["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"]);
const ENV = ["COD_ETH_USD", "COD_RELAY_ETH_USD", "COD_GAS_COST_CHECK"];
let saved;
beforeEach(() => { saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]])); for (const k of ENV) delete process.env[k]; });
afterEach(() => { for (const k of ENV) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; } });

function chainMock() {
  const c = {
    gasPrice: 5_000_000n, l1: 20_000_000_000n, eth: 1600, feedFails: false, calls: 0,
    async send(method) { assert.equal(method, "eth_gasPrice"); c.calls++; return ethers.toBeHex(c.gasPrice); },
    async call(tx) {
      if (tx.to.toLowerCase().endsWith("000f")) {
        oracle.decodeFunctionData("getL1Fee", tx.data);
        return oracle.encodeFunctionResult("getL1Fee", [c.l1]);
      }
      if (c.feedFails) throw new Error("feed unavailable");
      return feed.encodeFunctionResult("latestRoundData", [1, BigInt(c.eth) * 100_000_000n, 0, Math.floor(Date.now() / 1000), 1]);
    },
    resolveName: async (n) => n,
  };
  return c;
}

function mk({ gasless = false, relayer = false, reachable = true, chainId = 8453, ethUsd } = {}) {
  const ps = ethers.Wallet.createRandom();
  const pricing = loadPricing();
  const p = Object.create(ProviderNode.prototype);
  const sent = [];
  const cfg = { ...CFG, chainId, ...(ethUsd ? { ethUsd } : {}) };
  const chain = chainMock();
  const p2p = {
    peerId: pid("PROV"), addrs: () => ["/ip4/203.0.113.5/tcp/4001"], opts: {},
    request: async (peer, proto, msg) => {
      if (proto === PROTO.relay) {
        if (!reachable) throw new Error("unreachable");
        throw Object.assign(new Error("op not relayable"), { remote: true, code: "bad_op" });
      }
      sent.push(msg); return { ok: true };
    },
  };
  const gas = Object.assign(Object.create(GasRouter.prototype), {
    chain, cfg, p2p, signer: ps, minEth: ethers.parseEther("0.000005"), badRelayers: new Map(),
    gasless: async () => gasless,
    relayerCandidates: async () => { if (!relayer) throw Object.assign(new Error("no relayer"), { code: "no_gas" }); return [{ peerId: pid("REL"), addrs: [] }]; },
  });
  Object.assign(p, {
    address: ps.address, signer: ps, cfg, log: () => {}, name: "t", pricing, encrypt: true, stats: {}, accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), perf: {}, running: 0,
    askRatios: {}, defaultAskRatio: 1, hostAskRatio: 1, maxBuyerLostChallenges: 3, jobKeys: new SEAL.JobKeys(), workerEnv: {},
    book: new MarketBook({ pricing, chainId }),
    capsNow: { runnable: ["run_cpu_task", "llm_chat"], models: { llm: [], image: [], audio: [] }, config: {} },
    p2p, gate: { running: new Map(), check: () => null },
    c: { reputation: { buyers: async () => ({ challengesWon: 0n, challengesLost: 0n }) }, registry: { stakeOf: async () => 0n }, usdc: { balanceOf: async () => 10n ** 9n } },
    gas,
  });
  p.policy = () => ({ allowedJobTypes: ["run_cpu_task", "llm_chat"], minAskRatio: 0.5, maxConcurrentJobs: 2 });
  return { p, sent, chain, gas };
}
async function sendBid(ctx) {
  const b = ethers.Wallet.createRandom();
  const m = await signOffer(b, { v: 1, kind: "bid", bidId: newBidId(), peerId: pid("BUY"), wallet: b.address, chainId: ctx.p.cfg.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: ["/ip4/198.51.100.7/tcp/4001"], expiresAt: Date.now() + 20000, ts: Date.now() });
  await ctx.p.onMarket(m, pid("BUY"));
  return { m, out: ctx.sent.at(-1) };
}

test("gas cost includes L1 fee, 2% tip, on-chain ETH/USD and overrides", async () => {
  const { gas, chain } = mk();
  let c = await commitCost(gas);
  assert.equal(c.wei, 62_000n * 5_000_000n + 20_000_000_000n);
  assert.equal(c.ethUsd, 1600);
  await commitCost(gas);
  assert.equal(chain.calls, 1, "cached");
  // 528 micro-USD: 1000 * .98 = 980
  assert.equal(netPayout(1000), 980n);
  assert.equal(isBelowGasCost(540n, { wei: 333_500_000_000n, ethUsd: 1600 }), true, "gross exceeds gas but net does not");
  assert.equal(isBelowGasCost(1000n, c), false);
  assert.equal(isBelowGasCost(1000n, { wei: 490_000_000_000n, ethUsd: 2000 }), false, "equal payout is allowed");

  gas.cfg = { ...gas.cfg, ethUsd: 2000 }; gas._commitCost = null;
  assert.equal((await commitCost(gas)).ethUsd, 2000);
  process.env.COD_ETH_USD = "2500"; gas._commitCost = null;
  assert.equal((await commitCost(gas)).ethUsd, 2500);
  delete process.env.COD_ETH_USD;
  const f = mk(); f.chain.feedFails = true;
  assert.equal((await commitCost(f.gas)).ethUsd, 1600);
});

test("below_gas_cost: provider declines bid, quote and hold without changing its price", async () => {
  const low = mk();
  const price = low.p.quoteFor("run_cpu_task", ARGS).priceUsd;
  // Set gas cost above this job's net payout.
  low.chain.l1 = ethers.parseEther("0.000001") + BigInt(Math.ceil(price / 1600 * 1e18));
  const { m, out } = await sendBid(low);
  assert.equal(out.kind, "decline");
  assert.equal(out.reason, "below_gas_cost");
  assert.equal(low.p.accepted.has(m.bidId), false);
  assert.equal(low.p.quoteFor("run_cpu_task", ARGS).priceUsd, price);
  await assert.rejects(low.p.onJobInner({ type: "quote", tool: "run_cpu_task", args: ARGS }, pid("BUY")), { code: "below_gas_cost" });

  const b = Object.create(Buyer.prototype);
  const pb = { accepts: [] };
  b.pendingBids = new Map([[m.bidId, pb]]);
  b.cfg = low.p.cfg;
  b.onAccept(out, pid("PROV"));
  assert.equal(pb.declines[0].reason, "below_gas_cost");
  b.book = low.p.book;
  assert.equal(b.unfilled({ ...pb, bidId: m.bidId, maxPriceUsd: 1 }, "run_cpu_task", ARGS, false).reason, "below_gas_cost");

  const ok = mk();
  ok.chain.gasPrice = 0n; ok.chain.l1 = 1n;
  const accepted = await sendBid(ok);
  assert.equal(accepted.out.kind, "accept");
  assert.equal(accepted.out.priceUsd, price);
  ok.chain.gasPrice = 1_000_000_000n; ok.gas._commitCost = null;
  await assert.rejects(ok.p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: SPEC, bidId: accepted.m.bidId }, pid("BUY")), { code: "below_gas_cost" });
  assert.equal(ok.p.holds?.size || 0, 0);
});

test("below_gas_cost: only gasless providers with a reachable gas relayer skip the check", async () => {
  for (const [o, expected] of [
    [{ gasless: true, relayer: true, reachable: true }, "accept"],
    [{ gasless: false, relayer: true, reachable: true }, "decline"],
    [{ gasless: true, relayer: true, reachable: false }, "decline"],
  ]) {
    const ctx = mk({ ...o, ethUsd: 10000000 });
    const { out } = await sendBid(ctx);
    assert.equal(out.kind, expected, JSON.stringify(o));
    if (expected === "decline") assert.equal(out.reason, "below_gas_cost");
  }
  const local = mk({ chainId: 31337, ethUsd: 10000000 });
  assert.equal((await sendBid(local)).out.kind, "accept", "free test ETH does not restrict test jobs");
  assert.equal(local.chain.calls, 0);
});

function releaseRouter(states) {
  const calls = [];
  let i = 0;
  const g = Object.assign(Object.create(GasRouter.prototype), {
    releaseWait: { timeoutMs: 80, initialMs: 5 },
    c: { escrow: { jobs: async () => { const s = states[Math.min(i++, states.length - 1)]; calls.push("read:" + s); return { status: BigInt(s) }; }, release: async (id) => { calls.push("release:" + id); return { ok: true }; } } },
    dom: () => ({ name: "CodJobEscrow", version: "1", chainId: 31337, verifyingContract: CFG.escrow }),
    signer: ethers.Wallet.createRandom(),
    gasless: async () => false,
    direct: async (t) => t,
    relay: async (op) => { calls.push(op); return { relayed: true }; },
  });
  return { g, calls };
}

test("release waits until the sending RPC shows the commitment, for direct and relayed releases", async () => {
  const a = releaseRouter([1, 1, 2]);
  await a.g.release("55");
  assert.deepEqual(a.calls, ["read:1", "read:1", "read:2", "release:55"]);
  const b = releaseRouter([1, 2]); b.g.cfg = CFG; b.g.dom = () => ({ name: "CodJobEscrow", version: "1", chainId: 31337, verifyingContract: CFG.escrow });
  b.g.gasless = async () => true;
  await b.g.release("56");
  assert.deepEqual(b.calls, ["read:1", "read:2", "releaseWithSig"]);
});

test("release timeout or terminal state sends no payment", async () => {
  const a = releaseRouter([1]);
  await assert.rejects(a.g.release("55"), { code: "not_final" });
  assert.equal(a.calls.some((c) => c.startsWith("release")), false);
  const b = releaseRouter([5]);
  await assert.rejects(b.g.release("55"), { code: "not_committed" });
  assert.deepEqual(b.calls, ["read:5"]);
  let n = 0;
  const j = await waitForRelease({ jobs: async () => { if (++n === 1) throw new Error("temporary RPC error"); return { status: 2n }; } }, "1", { timeoutMs: 80, initialMs: 5 });
  assert.equal(j.status, 2n);
});
