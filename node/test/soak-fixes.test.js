// Fixes from the 2026-12-04 soak / red-team run: #14 max_tokens billing, #17 insufficient USDC.
import test from "node:test";
import assert from "node:assert/strict";
import { Buyer, assertLlmBudget, llmBilling, LLM_MAX_TOKENS_CAP } from "../src/buyer.js";
import { units } from "../src/chain.js";

test("#14 max_tokens over the per-job cap is refused up front (never clamped and billed at the cap)", () => {
  assert.equal(LLM_MAX_TOKENS_CAP, 4096);
  assert.doesNotThrow(() => assertLlmBudget("llm_chat", { messages: [] }), "omitted: the default applies");
  assert.doesNotThrow(() => assertLlmBudget("llm_chat", { max_tokens: 4096 }));
  assert.doesNotThrow(() => assertLlmBudget("llm_chat", { max_tokens: "256" }));
  assert.doesNotThrow(() => assertLlmBudget("generate_image", { max_tokens: 999999 }), "only llm_chat is priced on max_tokens");
  for (const n of [4097, 100000, "8192"]) assert.throws(() => assertLlmBudget("llm_chat", { max_tokens: n }), (e) => e.code === "max_tokens_too_large" && /per-job cap/.test(e.message) && /Nothing was bid or locked/.test(e.message));
  for (const n of [0, -5, "abc", NaN]) assert.throws(() => assertLlmBudget("llm_chat", { max_tokens: n }), (e) => e.code === "bad_max_tokens");
  const b = Object.create(Buyer.prototype);
  assert.throws(() => b.modelRequest("llm_chat", { messages: [{ role: "user", content: "x" }], max_tokens: 50000 }, {}), /max_tokens_too_large|per-job cap/, "runJob / postBid go through modelRequest");
});

test("#14 the receipt shows what was paid up front versus what the model produced", () => {
  const r = llmBilling({ max_tokens: 4096 }, { usage: { prompt_tokens: 20, completion_tokens: 60 } }, 0.0021);
  assert.deepEqual([r.pricedMaxTokens, r.completionTokens, r.promptTokens, r.priceUsd], [4096, 60, 20, 0.0021]);
  assert.match(r.note, /pay up front for the max_tokens budget \(4096\); this answer used 60.*not refunded/);
  assert.equal(llmBilling({ max_tokens: 1024 }, { usage: { completion_tokens: 900 } }, 0.001).note, undefined, "a well-sized budget gets no nag");
  assert.equal(llmBilling({ max_tokens: 1024 }, {}, 0.001), undefined);
});

test("#17 an empty buyer wallet is reported as insufficient USDC, not 'transferFrom failed'", async () => {
  const me = "0x000000000000000000000000000000000000dEaD", escrow = "0x00000000000000000000000000000000000000E5";
  const mk = (bal, al) => ({ signer: { address: me }, cfg: { escrow }, c: { usdc: { balanceOf: async () => units(bal), allowance: async () => units(al) } } });
  const check = (self, amt, what, o) => Buyer.prototype.assertFunds.call(self, units(amt), what, o);
  await assert.rejects(check(mk(0, 0), 0.0021, "job"), (e) => e.code === "insufficient_usdc" && /^insufficient USDC: wallet 0x0000.*holds \$0 and this job needs \$0.0021/.test(e.message) && !/transferFrom/.test(e.message));
  await assert.rejects(check(mk(0.001, 5), 0.0021, "job"), /insufficient USDC: .*holds \$0.001 /);
  await assert.doesNotReject(check(mk(1, 0), 0.0021, "job"), "balance is enough; allowance not required unless asked");
  await assert.rejects(check(mk(1, 0.001), 0.0021, "job", { allowance: true }), (e) => e.code === "insufficient_usdc_allowance" && /insufficient USDC allowance/.test(e.message));
  await assert.doesNotReject(check(mk(1, 1), 0.0021, "job", { allowance: true }));
  // a flaky RPC read must not block a job that would have worked
  await assert.doesNotReject(Buyer.prototype.assertFunds.call({ signer: { address: me }, cfg: { escrow }, c: { usdc: { balanceOf: async () => { throw new Error("rpc"); }, allowance: async () => { throw new Error("rpc"); } } } }, 5n, "job", { allowance: true }));
});

// ---------------------------------------------------------------- #19 busy provider after the escrow is Funded
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode, signOffer } from "../src/provider.js";
import { specHash, artifact } from "../src/chain.js";
import { loadPricing } from "../src/shared.js";
import { ethers } from "ethers";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ESCROW = "0x00000000000000000000000000000000000e5c00";
const CFG = { chainId: 31337, escrow: ESCROW, registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const NOW = 1_700_000_000;
const chainStub = { send: async () => ({ timestamp: "0x" + NOW.toString(16) }) };
const mkWallet = async () => { const w = new AgentWallet({ home: fs.mkdtempSync(path.join(os.tmpdir(), "cod-busy-")), env: { COD_KEYSTORE_SCRYPT_N: "1024" } }); await w.create({ ownerPassphrase: "owner-pass" }); return w; };
const SH = specHash({ tool: "run_cpu_task", args: { task: "sha256", input: "x" } });
const SH2 = "0x" + "22".repeat(32);

/** a ProviderNode with a gate that allows `max` concurrent jobs (running + holds) */
async function busyProvider({ max = 1, buyerWallet, release } = {}) {
  const pw = await mkWallet();
  const ps = await pw.signer();
  const p = Object.create(ProviderNode.prototype);
  let running = 0;
  const gate = {
    check: (tool, held = 0) => (running + held >= max ? "busy (max concurrent jobs)" : null),
    admit: async (tool, held = 0, o = {}) => { if (typeof held === "function") held = held(); if (running + held >= max) throw Object.assign(new Error("not accepting: busy (max concurrent jobs)"), { code: "busy" }); running++; if (o.onTake) o.onTake(); let d = false; return { release() { if (!d) { d = true; running--; } } }; },
  };
  const hits = { filter: 0 };
  Object.assign(p, { address: ps.address, signer: ps, cfg: CFG, chain: chainStub, log() {}, name: "t", accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), perf: {}, running: 0, stats: {}, pricing: loadPricing(), p2p: { peerId: "12D3KooWProv" }, capsNow: { runnable: ["run_cpu_task"] }, gate });
  p.quoteFor = () => ({ tool: "run_cpu_task", args: {}, specHash: SH, priceUsd: 0.001 });
  p.c = { escrow: { jobs: async () => ({ provider: ps.address, buyer: buyerWallet, status: 1n, specHash: SH, capBit: 3n, amount: 10000n, deadline: BigInt(NOW + 600) }) } };
  p.filter = async () => { hits.filter += 1; await new Promise((r) => (release.fn = r)); throw new Error("stop here (test)"); };
  return { p, hits, running: () => running };
}

test("#19 provider: a capacity hold makes a busy provider refuse BEFORE the buyer locks; the hold is consumed by that buyer's run", async () => {
  const bw = await mkWallet(), bs = await bw.signer();
  const release = {};
  const { p, hits, running } = await busyProvider({ max: 1, buyerWallet: bs.address, release });
  p.accepted.set("bid1", { peerId: "12D3KooWBuyer", priceUsd: 0.001, priceKey: "k", buyer: bs.address.toLowerCase(), tool: "run_cpu_task", until: Date.now() + 60e3 });
  p.accepted.set("bid2", { peerId: "12D3KooWOther", priceUsd: 0.001, priceKey: "k", buyer: "0x" + "0".repeat(40), tool: "run_cpu_task", until: Date.now() + 60e3 });
  assert.deepEqual(await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid1" }, "12D3KooWBuyer"), { ok: true, holdSec: 90 });
  // the slot is promised: a second buyer is told busy while nothing of theirs is locked, and a bid would not be accepted either
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH2, bidId: "bid2" }, "12D3KooWOther"), (e) => e.code === "busy" && /not accepting: busy/.test(e.message));
  assert.equal(p.gate.check("run_cpu_task", p.heldCount()), "busy (max concurrent jobs)", "bids see the hold, so a full provider declines at bid time");
  // re-asking for the same job is idempotent
  assert.equal((await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid1" }, "12D3KooWBuyer")).ok, true);
  // a hold needs an accepted bid from that same peer, for that tool
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid2" }, "12D3KooWBuyer"), /no accepted bid/);
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "nope" }, "12D3KooWBuyer"), /no accepted bid/);
  // the buyer's run consumes the hold (and is admitted although the only slot was "held")
  const auth = await signOffer(bs, { v: 1, kind: "run_auth", jobId: "1", peerId: "12D3KooWBuyer", wallet: bs.address, escrow: ESCROW, chainId: 31337, ts: Date.now() });
  const run = p.onJob({ type: "run", jobId: "1", tool: "run_cpu_task", args: {}, bidId: "bid1", auth }, "12D3KooWBuyer").catch((e) => e);
  await sleep(30);
  assert.equal(hits.filter, 1, "the run started");
  assert.equal(p.heldCount(), 0, "hold consumed");
  assert.equal(running(), 1);
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH2, bidId: "bid2" }, "12D3KooWOther"), /busy/, "still busy while the job runs");
  release.fn();
  assert.match((await run).message, /stop here/);
  assert.equal(running(), 0);
  assert.equal((await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH2, bidId: "bid2" }, "12D3KooWOther")).ok, true, "free again once the job ended");
});

test("#19 provider: two parallel jobs from ONE buyer with the identical spec need two slots (soak: burst2 ran into 'busy' after Funded)", async () => {
  const release = {};
  const { p } = await busyProvider({ max: 1, buyerWallet: "0x" + "1".repeat(40), release });
  for (const b of ["bidA", "bidB"]) p.accepted.set(b, { peerId: "12D3KooWBuyer", priceUsd: 0.001, tool: "run_cpu_task", buyer: "0x" + "b1".repeat(20), until: Date.now() + 60e3 });
  assert.equal((await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bidA" }, "12D3KooWBuyer")).ok, true);
  // same peer, same specHash, other bid: it must not share bidA's hold - the only slot is taken, so it is told busy BEFORE any lock
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bidB" }, "12D3KooWBuyer"), (e) => e.code === "busy");
  assert.equal(p.heldCount(), 1);
  await p.onJob({ type: "unreserve", specHash: SH, bidId: "bidA" }, "12D3KooWBuyer");
  assert.equal(p.heldCount(), 0);
  assert.equal((await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bidB" }, "12D3KooWBuyer")).ok, true, "free after the first was given back");
});

test("#19 provider: holds expire by themselves, can be given back, and one peer cannot hoard slots", async () => {
  const release = {};
  const { p } = await busyProvider({ max: 10, buyerWallet: "0x" + "1".repeat(40), release });
  for (let i = 1; i <= 4; i++) p.accepted.set("b" + i, { peerId: "12D3KooWBuyer", priceUsd: 0.001, tool: "run_cpu_task", buyer: "0x" + "b1".repeat(20), until: Date.now() + 60e3 });
  const sh = (i) => "0x" + String(i).repeat(64);
  for (let i = 1; i <= 3; i++) await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: sh(i), bidId: "b" + i }, "12D3KooWBuyer");
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: sh(4), bidId: "b4" }, "12D3KooWBuyer"), /too many holds/);
  assert.equal(p.heldCount(), 3);
  await p.onJob({ type: "unreserve", specHash: sh(1), bidId: "b1" }, "12D3KooWBuyer");
  assert.equal(p.heldCount(), 2);
  for (const h of p.holds.values()) h.until = Date.now() - 1; // time passes
  assert.equal(p.heldCount(), 0, "expired holds are dropped");
  await assert.rejects(p.onJob({ type: "reserve", tool: "generate_image", specHash: sh(1) }, "12D3KooWBuyer"), /not offered|no accepted bid/);
});

test("#19 buyer: reserveCapacity maps provider answers; a busy provider means nothing is locked", async () => {
  const b = Object.create(Buyer.prototype);
  const prov = { peerId: "12D3KooWProvXXXXXXXX", addrs: [] };
  const q = { tool: "llm_chat", specHash: SH, bidId: "b1" };
  const ask = (impl) => { b.p2p = { request: impl }; return b.reserveCapacity(prov, q); };
  await assert.doesNotReject(ask(async () => ({ ok: true })));
  await assert.doesNotReject(ask(async () => { throw new Error("unknown request"); }), "providers from before the hold are used as before");
  await assert.rejects(ask(async () => { throw Object.assign(new Error("not accepting: busy (max concurrent jobs)"), { remote: true }); }), (e) => e.code === "provider_busy" && /nothing was locked/.test(e.message));
  await assert.rejects(ask(async () => { throw Object.assign(new Error("not accepting: paused by the owner"), { remote: true }); }), (e) => e.code === "provider_busy" || e.code === "provider_refused");
  await assert.rejects(ask(async () => { throw Object.assign(new Error("dial timeout"), { notDelivered: true }); }), (e) => e.code === "provider_unreachable");
  let sent;
  await ask(async (peer, proto, req) => { sent = req; return { ok: true }; });
  assert.deepEqual([sent.type, sent.tool, sent.specHash, sent.bidId], ["reserve", "llm_chat", SH, "b1"]);
  // payAndRun: refused at the hold -> no escrow tx at all
  const w = await mkWallet();
  const iface = new ethers.Interface(artifact("JobEscrow").abi);
  let locks = 0;
  Object.assign(b, { wallet: w, signer: await w.signer(), cfg: CFG, chain: chainStub, log() {}, jobs: new Map(), sessions: new Map(), c: { usdc: { balanceOf: async () => units(5), allowance: async () => units(5) }, escrow: { interface: iface } }, gas: { gasless: async () => true, createJob: async () => { locks++; throw new Error("must not lock"); } } });
  b.p2p = { peerId: "12D3KooWBuyer", request: async () => { throw Object.assign(new Error("not accepting: busy (max concurrent jobs)"), { remote: true }); } };
  await assert.rejects(b.payAndRun({ peerId: "12D3KooWProvXXXXXXXX", addrs: [], wallet: "0x000000000000000000000000000000000000C0DE" }, { tool: "run_cpu_task", args: { task: "sha256", input: "x" }, priceUsd: 0.01, priceUnits: "10000", wallet: "0x000000000000000000000000000000000000C0DE", specHash: SH, deadlineSec: 600, requireEncryption: false }), (e) => e.code === "provider_busy");
  assert.equal(locks, 0, "EXPLOIT/BUG: escrow was locked for a provider that was already full");
  
});

function marketBuyer(accepts, payImpl) {
  const b = Object.create(Buyer.prototype);
  const calls = [];
  Object.assign(b, { log() {}, wallet: { authorizeSpend() {} }, book: { quote: () => ({ suggestedUsd: 0.01 }) }, prefs: {}, disputableDefault: false, maxResultBytes: 1 << 20 });
  b.postBid = async () => ({ bidId: "bid", maxPriceUsd: 0.01, accepts, dropped: [] });
  b.closeBid = async () => {};
  b.publishFill = async () => {};
  b.unfilled = () => ({ status: "unfilled", reason: "none" });
  b.payAndRun = async (p, q) => { calls.push(p.peerId); return payImpl(p, q, calls.length); };
  return { b, calls };
}
const acc = (peerId, price) => ({ peerId, addrs: [], wallet: "0x" + peerId.slice(-2).repeat(20), priceUsd: price, effectiveUsd: price, pin: { args: { messages: [] }, model: null, specHash: SH, refUsd: price }, chain: {}, signed: {} });
const busyErr = () => Object.assign(new Error("provider busy; nothing was locked"), { code: "provider_busy" });

test("#19 buyer: when the best provider is busy the next accepted provider is tried (nothing locked on the busy one)", async () => {
  const { b, calls } = marketBuyer([acc("pA-aaaa01", 0.001), acc("pB-bbbb02", 0.0012)], async (p) => { if (p.peerId === "pA-aaaa01") throw busyErr(); return { status: "Paid", jobId: "9" }; });
  const r = await b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01 });
  assert.equal(r.status, "Paid");
  assert.deepEqual(calls, ["pA-aaaa01", "pB-bbbb02"]);
  assert.equal(r.market.busySkipped.length, 1);
});

test("#19 buyer: every provider busy -> waits with backoff, takes the first one that frees up, else reports unfilled with nothing locked", async () => {
  let n = 0;
  const { b, calls } = marketBuyer([acc("pA-aaaa01", 0.001), acc("pB-bbbb02", 0.0012)], async () => { n++; if (n <= 3) throw busyErr(); return { status: "Paid", jobId: "10" }; });
  const r = await b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 15000 });
  assert.equal(r.status, "Paid", "second round succeeded after a backoff");
  assert.equal(calls.length, 4);
  const never = marketBuyer([acc("pA-aaaa01", 0.001)], async () => { throw busyErr(); });
  const u = await never.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 2500 });
  assert.equal(u.status, "unfilled");
  assert.equal(u.lockedUsd, 0);
  assert.equal(u.busy, true);
  assert.match(u.reason, /busy.*nothing was locked/);
  // a non-capacity error is not swallowed
  const bad = marketBuyer([acc("pA-aaaa01", 0.001)], async () => { throw Object.assign(new Error("escrow lock failed"), { code: "x" }); });
  await assert.rejects(bad.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01 }), /escrow lock failed/);
});
