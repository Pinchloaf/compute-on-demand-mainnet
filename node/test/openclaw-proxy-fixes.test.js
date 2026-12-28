// Follow-up to live Base Sepolia OpenClaw proxy testing.
// 1. A proxy job that was funded and then refused by the provider came back "unfilled" and was never recorded, so the
//    escrow stayed Funded past its deadline until someone refunded it by hand.
// 2. With a generous bid ceiling (the proxy passes its per-request cap as maxPriceUsd) a sub-cent job was not treated as
//    "small", so the L-12 fallback to non-disputable never ran for zero-stake providers on the first attempt.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Buyer } from "../src/buyer.js";
import { loadPricing, S } from "../src/shared.js";
import { specHash } from "../src/chain.js";
import { createOpenAiProxy, ProxyJobLedger } from "../src/easy/proxy.js";

const pricing = loadPricing();
const ME = "0x00000000000000000000000000000000000000B1";
const ARGS = { messages: [{ role: "user", content: "hi" }], max_tokens: 64 };

function stubBuyer({ disputableDefault = true } = {}) {
  const b = new Buyer({ p2p: {}, wallet: {}, chain: {}, cfg: { chainId: 84532 }, pricing, disputableDefault });
  b.signer = { address: ME };
  b.fundsForBid = async (_t, _a, max) => max;
  b.wallet = { authorizeSpend() {} };
  b.closeBid = async () => {};
  return b;
}

test("disputable-by-default: small job falls back to non-disputable on the first attempt even with a high bid ceiling", async () => {
  assert.ok(S.priceUsd(pricing, "llm_chat", ARGS) < 0.01, "llm job is sub-cent");

  // "decline": zero-stake provider answers the signed no_deposit decline.
  // "dropped": an older zero-stake provider accepts, and the buyer drops that accept as not disputable.
  for (const kind of ["decline", "dropped"]) {
    const b = stubBuyer();
    const bids = [];
    b.postBid = async (tool, a, o) => {
      bids.push(o.disputable);
      const base = { bidId: "b" + bids.length, maxPriceUsd: o.maxPriceUsd, accepts: [], dropped: [], declines: [] };
      if (!o.disputable) return base;
      if (kind === "decline") return { ...base, declines: [{ peerId: "p1", wallet: "0x1", reason: "no_deposit" }] };
      return { ...base, dropped: [{ peerId: "p1", wallet: "0x1", reason: "not disputable: no dispute deposit (unstaked or too small for this price)" }] };
    };
    // the proxy's per-request cap (e.g. --max-req 0.05) becomes the bid ceiling
    const out = await b.runJob("llm_chat", ARGS, { maxPriceUsd: 0.05, collectMs: 10 });
    assert.equal(out.status, "unfilled");
    assert.deepEqual(bids, [true, false], `${kind}: disputable bid, then one non-disputable re-bid within the same runJob`);
  }

  // explicit COD_DISPUTABLE_DEFAULT=0 override: the first bid is already non-disputable, no extra round
  const off = stubBuyer({ disputableDefault: false });
  const offBids = [];
  off.postBid = async (tool, a, o) => { offBids.push(o.disputable); return { bidId: "x", maxPriceUsd: o.maxPriceUsd, accepts: [], dropped: [], declines: [] }; };
  await off.runJob("llm_chat", ARGS, { maxPriceUsd: 0.05, collectMs: 10 });
  assert.deepEqual(offBids, [false]);

  // fallback switched off (COD_UNDISPUTABLE_FALLBACK_USD=0): stays disputable
  const never = stubBuyer();
  never.undisputableFallbackUsd = 0;
  const neverBids = [];
  never.postBid = async (tool, a, o) => { neverBids.push(o.disputable); return { bidId: "x", maxPriceUsd: o.maxPriceUsd, accepts: [], dropped: [], declines: [{ peerId: "p1", wallet: "0x1", reason: "no_deposit" }] }; };
  await never.runJob("llm_chat", ARGS, { maxPriceUsd: 0.05, collectMs: 10 });
  assert.deepEqual(neverBids, [true]);
});

test("disputable-by-default: large jobs stay disputable", async () => {
  const b = stubBuyer();
  assert.equal(b.smallJobForUndisputableFallback("llm_chat", ARGS, 0.05), true, "sub-cent job with a generous ceiling is small");
  assert.equal(b.smallJobForUndisputableFallback("llm_chat", ARGS, 0.005), true);
  const img = { prompt: "cat" };
  assert.equal(b.smallJobForUndisputableFallback("generate_image", img, 0.05), false, "a $0.014 image job with a $0.05 ceiling is not small");
  const bids = [];
  b.postBid = async (tool, a, o) => { bids.push(o.disputable); return { bidId: "x", maxPriceUsd: o.maxPriceUsd, accepts: [], dropped: [], declines: [{ peerId: "p1", wallet: "0x1", reason: "no_deposit" }] }; };
  const out = await b.runJob("generate_image", img, { maxPriceUsd: 0.05, collectMs: 10 });
  assert.equal(out.status, "unfilled");
  assert.deepEqual(bids, [true], "large job is not re-bid non-disputable");

  // a small job dropped only because no eligible verifier exists is not a zero-stake case: no fallback
  const v = stubBuyer();
  const vBids = [];
  v.postBid = async (tool, a, o) => { vBids.push(o.disputable); return { bidId: "x", maxPriceUsd: o.maxPriceUsd, accepts: [], declines: [], dropped: [{ peerId: "p1", wallet: "0x1", reason: "not disputable: no eligible verifier for this job type" }] }; };
  await v.runJob("llm_chat", ARGS, { maxPriceUsd: 0.05, collectMs: 10 });
  assert.deepEqual(vBids, [true], "missing verifier does not trigger the non-disputable fallback");
});

test("direct-peer (sticky host) small job hires a zero-stake provider non-disputably on the first attempt", async () => {
  const peer = { peerId: "peerSticky", wallet: "0x0000000000000000000000000000000000000022", addrs: [] };
  const prep = (b) => {
    const paid = [];
    Object.assign(b, {
      quoteSealed: async () => null,
      requireEncryption: false,
      quote: async (_p, tool, args) => ({ wallet: peer.wallet, priceUsd: 0.001, tool, args, specHash: specHash({ tool, args }), model: { id: "qwen2.5-7b-instruct" } }),
      pinned: (tool, ref) => ({ args: ref.args, specHash: specHash({ tool, args: ref.args }), refUsd: ref.refUsd }),
      verifyPeer: async () => ({ wallet: peer.wallet, stake: 0n }),
      canDispute: async () => false,
      prefs: { blocked: () => false },
      payAndRun: async (p, q, o) => { paid.push(o.disputable); return { jobId: "9", status: "Paid", result: { text: "ok" } }; },
    });
    return paid;
  };
  const d = stubBuyer();
  const paid = prep(d);
  let errD = null;
  await d.runJob("llm_chat", ARGS, { peer, maxPriceUsd: 0.05 }).catch((e) => { errD = e; });
  assert.equal(errD, null, errD && errD.message);
  assert.deepEqual(paid, [false], "small sticky job to a zero-stake host is hired non-disputable");

  const e2 = stubBuyer();
  const paid2 = prep(e2);
  e2.undisputableFallbackUsd = 0;
  let err2 = null;
  await e2.runJob("llm_chat", ARGS, { peer, maxPriceUsd: 0.05 }).catch((e) => { err2 = e; });
  assert.deepEqual(paid2, []);
  assert.ok(err2 && /no dispute deposit/.test(err2.message), "fallback off: zero-stake sticky host still refused: " + (err2 && err2.message));

  const e3 = stubBuyer({ disputableDefault: false });
  const paid3 = prep(e3);
  await e3.runJob("llm_chat", ARGS, { peer, maxPriceUsd: 0.05 }).catch(() => {});
  assert.deepEqual(paid3, [false], "COD_DISPUTABLE_DEFAULT=0 override still hires non-disputable");
});

test("proxy: funded job refused by the provider is recorded durably and auto-refunded after its deadline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-proxy-refund-"));
  try {
    const chainJobs = { 5: { buyer: ME, status: 1, deadline: 1000 } };
    const refunded = [];
    let chainTs = 900;
    const buyer = {
      cfg: { chainId: 84532 },
      signer: { address: ME },
      offers: new Map(),
      discover: async () => [],
      marketQuote: () => ({ bidUsd: 0.001 }),
      chain: { send: async () => ({ timestamp: "0x" + chainTs.toString(16) }) },
      c: { escrow: { jobs: async (id) => { const j = chainJobs[id]; return { buyer: j.buyer, status: BigInt(j.status), deadline: BigInt(j.deadline) }; } } },
      refund: async (id) => { refunded.push(String(id)); chainJobs[id].status = 5; return { jobId: String(id), refundedUsd: 0.001, tx: "0xabc" }; },
      // funded (reported through onUpdate as soon as createJob confirms), then the provider refuses for low RAM
      runJob: async (tool, args, opts) => {
        opts.onUpdate?.({ jobId: "5", status: "Funded", deadline: 1000, quote: { priceUsd: 0.001 } });
        return { jobId: "5", status: "Funded", error: "provider refused: low RAM", deadline: 1000 };
      },
    };
    const jobsFile = path.join(dir, "proxy-jobs.json");
    const mk = () => createOpenAiProxy({ buyer, chainId: 84532, port: 0, token: "t".repeat(24), spendFile: path.join(dir, "proxy-spend.json"), jobsFile, autoRefund: false });
    let proxy = mk();
    let url = await proxy.listen(0);
    const r = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, "unfilled");
    const saved = JSON.parse(fs.readFileSync(jobsFile, "utf8"));
    assert.equal(saved.jobs.length, 1);
    assert.equal(saved.jobs[0].jobId, "5");
    assert.equal(saved.jobs[0].status, "Funded");
    assert.equal(fs.statSync(jobsFile).mode & 0o777, 0o600);

    assert.deepEqual(await proxy.refundSweep(), []);
    assert.deepEqual(refunded, [], "before the deadline nothing is refunded");
    let h = await (await fetch(url + "/health", { headers: { authorization: "Bearer " + proxy.token } })).json();
    assert.equal(h.refunds.pendingRefund, 1);
    await proxy.close();

    // restart: the record survives; once the deadline passes the sweep refunds it
    chainTs = 1200;
    proxy = mk();
    url = await proxy.listen(0);
    assert.deepEqual(await proxy.refundSweep(), ["5"]);
    assert.deepEqual(refunded, ["5"]);
    assert.deepEqual(await proxy.refundSweep(), [], "not refunded twice");
    h = await (await fetch(url + "/health", { headers: { authorization: "Bearer " + proxy.token } })).json();
    assert.equal(h.refunds.pendingRefund, 0);
    assert.equal(h.refunds.refunded, 1);
    assert.equal(h.refunds.refundErrors, 0);
    await proxy.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy refund sweep: leaves paid, committed, foreign and not-yet-due jobs alone; records refund errors", async () => {
  const chainJobs = {
    1: { buyer: ME, status: 4, deadline: 1000 }, // Paid
    2: { buyer: ME, status: 2, deadline: 1000 }, // Committed
    3: { buyer: "0x00000000000000000000000000000000000000C2", status: 1, deadline: 1000 }, // someone else
    4: { buyer: ME, status: 1, deadline: 5000 }, // not due
    6: { buyer: ME, status: 1, deadline: 1000 }, // refund tx fails
  };
  const refunded = [];
  const buyer = {
    cfg: { chainId: 84532 },
    signer: { address: ME },
    chain: { send: async () => ({ timestamp: "0x" + (2000).toString(16) }) },
    c: { escrow: { jobs: async (id) => { const j = chainJobs[id]; return { buyer: j.buyer, status: BigInt(j.status), deadline: BigInt(j.deadline) }; } } },
    refund: async (id) => { refunded.push(String(id)); throw new Error("rpc down"); },
  };
  assert.ok(new ProxyJobLedger({}));
  const proxy = createOpenAiProxy({ buyer, chainId: 84532, port: 0, token: "t".repeat(24), jobsFile: null, autoRefund: false });
  for (const id of Object.keys(chainJobs)) proxy.jobLedger.record({ jobId: id, status: "Funded" });
  assert.deepEqual(await proxy.refundSweep(), []);
  assert.deepEqual(refunded, ["6"]);
  const s = proxy.jobLedger.summary();
  assert.equal(s.refundErrors, 1);
  assert.match(s.lastRefundError.error, /rpc down/);
  assert.equal(proxy.jobLedger.jobs.get("1").status, "Paid");
  assert.equal(proxy.jobLedger.jobs.get("2").status, "Committed");
  assert.equal(proxy.jobLedger.jobs.get("3").status, "Foreign");
  assert.equal(proxy.jobLedger.jobs.get("4").status, "Funded");
  assert.equal(proxy.jobLedger.jobs.get("6").status, "Funded", "failed refund stays pending for the next sweep");
  assert.equal(s.pendingRefund, 2);
});

test("proxy background loop refunds a recorded job after its deadline; a job aborted by a thrown error is recorded too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-proxy-bg-"));
  let proxy;
  try {
    const now = Math.floor(Date.now() / 1000);
    const chainJobs = { 7: { buyer: ME, status: 1, deadline: now - 5 }, 8: { buyer: ME, status: 1, deadline: now - 5 } };
    const refunded = [];
    let call = 0;
    const buyer = {
      cfg: { chainId: 84532 },
      signer: { address: ME },
      offers: new Map(),
      discover: async () => [],
      marketQuote: () => ({ bidUsd: 0.001 }),
      chain: { send: async () => ({ timestamp: "0x" + now.toString(16) }) },
      c: { escrow: { jobs: async (id) => { const j = chainJobs[id]; return { buyer: j.buyer, status: BigInt(j.status), deadline: BigInt(j.deadline) }; } } },
      refund: async (id) => { refunded.push(String(id)); chainJobs[id].status = 5; return { jobId: String(id), refundedUsd: 0.001, tx: "0xdef" }; },
      runJob: async (tool, args, opts) => {
        call += 1;
        if (call === 1) {
          // provider times out after funding: buyer returns the job still Funded, no result
          opts.onUpdate?.({ jobId: "7", status: "Funded", deadline: chainJobs[7].deadline });
          return { jobId: "7", status: "Funded", error: "provider timed out", deadline: chainJobs[7].deadline };
        }
        // escrow funded but the job is aborted (e.g. created without dispute protection): thrown with jobId
        throw Object.assign(new Error("job #8 aborted"), { code: "not_disputable", jobId: "8", refundAfter: chainJobs[8].deadline });
      },
    };
    proxy = createOpenAiProxy({ buyer, chainId: 84532, port: 0, token: "t".repeat(24), spendFile: path.join(dir, "proxy-spend.json"), refundSweepMs: 200 });
    const url = await proxy.listen(0);
    for (let i = 0; i < 2; i++) {
      await fetch(url + "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
        body: JSON.stringify({ model: "cod/auto", messages: [{ role: "user", content: "hi" }] }),
      });
    }
    assert.ok(fs.existsSync(path.join(dir, "proxy-jobs.json")), "ledger defaults to proxy-jobs.json beside the spend ledger");
    for (let t0 = Date.now(); refunded.length < 2 && Date.now() - t0 < 8000; ) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(refunded.sort(), ["7", "8"]);
    const h = await (await fetch(url + "/health", { headers: { authorization: "Bearer " + proxy.token } })).json();
    assert.equal(h.refunds.refunded, 2);
    assert.equal(h.refunds.pendingRefund, 0);
  } finally {
    if (proxy) await proxy.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
