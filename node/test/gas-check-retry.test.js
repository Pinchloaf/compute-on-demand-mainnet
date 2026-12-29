// COD-198: providers without gas and without a relayer decline before funds are locked; buyers retry a failed job on another provider.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { ProviderNode, signOffer } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { MarketBook, publicArgs, newBidId } from "../src/market.js";
import { loadPricing } from "../src/shared.js";
import * as SEAL from "../src/seal.js";

const CFG = { chainId: 31337, escrow: "0x00000000000000000000000000000000000e5c00", registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const ARGS = { task: "sha256", input: "x" };
const pid = (n) => "12D3KooW" + String(n).padStart(44, "A");
const SPEC = "0x" + "ab".repeat(32);

function mkProvider({ gasless, relayers }) {
  const ps = ethers.Wallet.createRandom();
  const pricing = loadPricing();
  const p = Object.create(ProviderNode.prototype);
  const sent = [], logs = [];
  const pol = { allowedJobTypes: ["run_cpu_task", "llm_chat"], minAskRatio: 0.5, maxConcurrentJobs: 2 };
  Object.assign(p, {
    address: ps.address, signer: ps, cfg: CFG, log: (m) => logs.push(String(m)), name: "t", pricing, encrypt: true, stats: {}, accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), perf: {}, running: 0,
    askRatios: {}, defaultAskRatio: 1, hostAskRatio: 1, maxBuyerLostChallenges: 3, jobKeys: new SEAL.JobKeys(), workerEnv: {},
    book: new MarketBook({ pricing, chainId: CFG.chainId }),
    capsNow: { runnable: ["run_cpu_task", "llm_chat"], models: { llm: [], image: [], audio: [] }, config: {} },
    p2p: { peerId: pid("PROV"), addrs: () => ["/ip4/203.0.113.5/tcp/4001"], opts: {}, request: async (peer, proto, msg) => { sent.push(msg); return { ok: true }; } },
    gate: { running: new Map(), check: () => null },
    c: { reputation: { buyers: async () => ({ challengesWon: 0n, challengesLost: 0n }) }, registry: { stakeOf: async () => 0n }, usdc: { balanceOf: async () => 10n ** 9n } },
    gas: {
      minEth: ethers.parseEther("0.000005"),
      gasless: async () => gasless,
      relayerCandidates: async () => { if (!relayers.length) throw Object.assign(new Error("no relayer"), { code: "no_gas" }); return relayers; },
    },
  });
  p.policy = () => pol;
  return { p, sent, logs };
}
const bid = (w, peerId) => signOffer(w, { v: 1, kind: "bid", bidId: newBidId(), peerId, wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: ["/ip4/198.51.100.7/tcp/4001"], expiresAt: Date.now() + 20000, ts: Date.now() });

test("no_gas: gasless provider with no relayer declines the bid and refuses the hold", async () => {
  const { p, sent, logs } = mkProvider({ gasless: true, relayers: [] });
  const b = ethers.Wallet.createRandom();
  const m = await bid(b, pid("BUY"));
  await p.onMarket(m, pid("BUY"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "decline");
  assert.equal(sent[0].reason, "no_gas");
  assert.equal(p.accepted.has(m.bidId), false, "no accept recorded");
  assert.ok(logs.some((l) => /Add a little Base ETH for gas/.test(l)), "owner warning logged");
  const e = await p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: SPEC }, pid("BUY")).catch((x) => x);
  assert.equal(e.code, "no_gas");
  assert.equal(p.holds ? p.holds.size : 0, 0, "no hold granted");
});

test("gas: provider with ETH, or gasless with a reachable relayer, still accepts", async () => {
  for (const o of [{ gasless: false, relayers: [] }, { gasless: true, relayers: [{ peerId: pid("REL"), addrs: [] }] }]) {
    const { p, sent } = mkProvider(o);
    const b = ethers.Wallet.createRandom();
    await p.onMarket(await bid(b, pid("BUY")), pid("BUY"));
    assert.equal(sent.length, 1, JSON.stringify(o));
    assert.equal(sent[0].kind, "accept", JSON.stringify(o));
  }
});

function mkBuyer(states, outcomes) {
  const b = Object.create(Buyer.prototype);
  const calls = [];
  b.jobs = new Map();
  b.log = () => {};
  b.c = { escrow: { jobs: async (id) => states[String(id)] } };
  b._runJobSpread = async (tool, args, o) => {
    const out = outcomes[Math.min(calls.length, outcomes.length - 1)];
    calls.push({ exclude: [...(o.exclude || [])], abortOnStall: o.abortOnStall });
    if (out.peer) b.jobs.set(out.jobId, { peer: out.peer });
    return { ...out };
  };
  return { b, calls };
}
const P1 = { peerId: pid("P1"), wallet: "0x" + "1".repeat(40) };
const P2 = { peerId: pid("P2"), wallet: "0x" + "2".repeat(40) };
const FUNDED = { status: 1n, resultHash: ethers.ZeroHash };

test("retry: undelivered funded job is re-posted excluding that provider", async () => {
  const { b, calls } = mkBuyer({ 1: FUNDED }, [
    { jobId: "1", status: "Funded", error: "timeout", deadline: 1, peer: P1 },
    { jobId: "2", status: "Paid", verified: true, result: { ok: 1 }, peer: P2 },
  ]);
  const out = await b.runJob("run_cpu_task", ARGS, {});
  assert.equal(calls.length, 2);
  assert.equal(calls[0].abortOnStall, true);
  assert.ok(calls[1].exclude.includes(P1.wallet) && calls[1].exclude.includes(P1.peerId));
  assert.equal(out.jobId, "2");
  assert.equal(out.retries.length, 1);
  assert.equal(out.retries[0].jobId, "1");
});

test("retry: stalled job retried; at most 2 retries; committed or paid jobs are not retried", async () => {
  const { b, calls } = mkBuyer({ 1: FUNDED, 2: FUNDED, 3: FUNDED }, [
    { jobId: "1", status: "Stalled", peer: P1 },
    { jobId: "2", status: "Funded", error: "x", peer: P2 },
    { jobId: "3", status: "Funded", error: "x", peer: P1 },
  ]);
  const out = await b.runJob("llm_chat", { messages: [] }, {});
  assert.equal(calls.length, 3);
  assert.equal(calls[2].abortOnStall, false, "last attempt does not abort on stall");
  assert.equal(out.retries.length, 2);
  assert.match(out.retries[0].reason, /stalled/);
  const c = mkBuyer({ 5: { status: 2n, resultHash: "0x" + "a".repeat(64) } }, [{ jobId: "5", status: "Funded", error: "lost", peer: P1 }]);
  const o2 = await c.b.runJob("run_cpu_task", ARGS, {});
  assert.equal(c.calls.length, 1, "committed job not retried");
  assert.equal(o2.retries, undefined);
});

test("retry: retries 0 / COD_JOB_RETRIES=0 disables; named provider is not retried", async () => {
  const { b, calls } = mkBuyer({ 1: FUNDED }, [{ jobId: "1", status: "Funded", error: "x", peer: P1 }]);
  await b.runJob("run_cpu_task", ARGS, { retries: 0 });
  assert.equal(calls.length, 1);
  const old = process.env.COD_JOB_RETRIES;
  process.env.COD_JOB_RETRIES = "0";
  try { await b.runJob("run_cpu_task", ARGS, {}); } finally { if (old == null) delete process.env.COD_JOB_RETRIES; else process.env.COD_JOB_RETRIES = old; }
  assert.equal(calls.length, 2);
  await b.runJob("run_cpu_task", ARGS, { peer: P1 });
  assert.equal(calls.length, 3);
});
