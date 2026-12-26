// Regression tests for the outside security audit of 2026-12-03 (findings numbered as in the report;
// see docs/security-audit-2026-12-03.md, "Outside audit").
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, "..", "src");

test("audit #11: run_job with wait_sec 0 whose background job fails later does not crash the process", () => {
  const code = `
    import { ResultStore, waitFor, newRunId } from ${JSON.stringify(pathToFileURL(path.join(SRC, "job-results.js")).href)}; // file URL: a bare C:\\ path is not a valid ESM specifier on Windows
    import fs from "node:fs"; import os from "node:os"; import path from "node:path";
    const store = new ResultStore(fs.mkdtempSync(path.join(os.tmpdir(), "cod-a11-")));
    const runId = newRunId();
    const work = (async () => {
      try { await new Promise((r) => setTimeout(r, 50)); throw new Error("provider vanished"); }
      catch (e) { store.put({ runId, status: "error", error: e.message }); throw e; }
    })();
    const r = await waitFor(work, 0, () => ({ status: "running", runId }));
    if (r.value.status !== "running") process.exit(3);
    await new Promise((r) => setTimeout(r, 200));
    console.log(JSON.stringify(store.get(runId)));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(r.stdout.trim());
  assert.equal(rec.status, "error");
  assert.equal(rec.error, "provider vanished");
});

// ------------------------------------------------------------------ #3 owner limits on decentralized jobs
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode, signOffer } from "../src/provider.js";
import { specHash } from "../src/chain.js";
import { loadPricing, ROOT } from "../src/shared.js";
const require = createRequire(import.meta.url);
const C = require(path.join(ROOT, "worker/lib/config.cjs"));
const { AdmissionGate } = require(path.join(ROOT, "worker/lib/admission.cjs"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-aud-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ESCROW = "0x00000000000000000000000000000000000e5c00";
const CFG = { chainId: 31337, escrow: ESCROW, registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const NOW = 1_700_000_000;
const chainStub = { send: async () => ({ timestamp: "0x" + NOW.toString(16) }) };
async function mkWallet() {
  const w = new AgentWallet({ home: tmp(), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  await w.create({ ownerPassphrase: "owner-pass" });
  return w;
}
function workerHome(limits) {
  const env = { COD_WORKER_HOME: tmp(), COD_FAKE_IDLE_SECONDS: "99999" };
  C.write("consent.json", { limits: C.sanitizeLimits({ allowedJobTypes: ["run_cpu_task", "llm_chat"], idleOnly: false, ...limits }) }, env);
  return env;
}
/** A provider with simulated chain data whose job execution blocks until released (counts executions). */
async function mkProvider(workerEnv, buyer) {
  const ps = await (await mkWallet()).signer();
  const args = { task: "sha256", input: "x" };
  const sh = specHash({ tool: "run_cpu_task", args });
  const p = Object.create(ProviderNode.prototype);
  const hits = { exec: 0 };
  let release;
  const gate = new Promise((r) => (release = r));
  Object.assign(p, { workerEnv, gate: new AdmissionGate({ env: workerEnv }), address: ps.address, signer: ps, cfg: CFG, chain: chainStub, log() {}, name: "t", accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), inflight: new Set(), perf: {}, pricing: loadPricing(), p2p: { peerId: "12D3KooWProv" } });
  p.quoteFor = () => ({ tool: "run_cpu_task", args, specHash: sh, priceUsd: 0.001 });
  p.c = { escrow: { jobs: async () => ({ provider: ps.address, buyer: buyer.address, status: 1n, specHash: sh, capBit: 3n, amount: 10000n, deadline: BigInt(NOW + 600) }) } };
  p.execJob = async () => { hits.exec += 1; await gate; return { ok: true }; };
  return { p, hits, release };
}
async function runReqs(p, buyer, ids) {
  return Promise.allSettled(ids.map(async (id) => {
    const auth = await signOffer(buyer, { v: 1, kind: "run_auth", jobId: String(id), peerId: "12D3KooWBuyer", wallet: buyer.address, escrow: ESCROW, chainId: 31337, ts: Date.now() });
    return p.onJob({ type: "run", jobId: String(id), tool: "run_cpu_task", args: {}, auth }, "12D3KooWBuyer");
  }));
}

test("audit #3: decentralized jobs respect maxConcurrentJobs (3 parallel authorized jobs, limit 1 -> 1 runs)", async () => {
  const buyer = await (await mkWallet()).signer();
  const { p, hits, release } = await mkProvider(workerHome({ maxConcurrentJobs: 1 }), buyer);
  const all = runReqs(p, buyer, [1, 2, 3]);
  await sleep(200);
  release();
  const r = await all;
  assert.equal(hits.exec, 1, `EXPLOIT: ${hits.exec} jobs ran at once with maxConcurrentJobs 1`);
  assert.equal(r.filter((x) => x.status === "rejected" && /max concurrent/.test(x.reason.message)).length, 2);
  // the slot is released afterwards: the next job runs
  const again = await runReqs(p, buyer, [4]);
  assert.equal(again[0].status, "fulfilled");
});

test("audit #3: decentralized jobs respect the daily job count, active hours, pause and idle-only", async () => {
  const buyer = await (await mkWallet()).signer();
  // daily count (persisted: a new gate on the same home still sees it)
  const envD = workerHome({ maxJobsPerDay: 1 });
  let m = await mkProvider(envD, buyer);
  m.release();
  assert.equal((await runReqs(m.p, buyer, [1]))[0].status, "fulfilled");
  m = await mkProvider(envD, buyer); // restart
  m.release();
  const d = await runReqs(m.p, buyer, [2]);
  assert.match(d[0].reason.message, /daily job limit/);
  assert.equal(m.hits.exec, 0);
  // active hours: a window that excludes now
  const h = new Date().getHours();
  const off = `${String((h + 2) % 24).padStart(2, "0")}:00-${String((h + 3) % 24).padStart(2, "0")}:00`;
  m = await mkProvider(workerHome({ activeHours: off }), buyer);
  m.release();
  assert.match((await runReqs(m.p, buyer, [3]))[0].reason.message, /outside active hours/);
  // owner pause
  const envP = workerHome({});
  C.write("control.json", { paused: true }, envP);
  m = await mkProvider(envP, buyer);
  m.release();
  assert.match((await runReqs(m.p, buyer, [4]))[0].reason.message, /paused/);
  // idle-only while the owner is active (10 s idle < 5 min)
  const envI = workerHome({ idleOnly: true, idleMinutes: 5 });
  envI.COD_FAKE_IDLE_SECONDS = "10";
  m = await mkProvider(envI, buyer);
  m.release();
  assert.match((await runReqs(m.p, buyer, [5]))[0].reason.message, /owner active/);
  assert.equal(m.hits.exec, 0);
});

test("audit #3: the gate reserves atomically (100 parallel admits, limit 2 -> exactly 2 slots)", async () => {
  const env = workerHome({ maxConcurrentJobs: 2, idleOnly: true, idleMinutes: 0 });
  const g = new AdmissionGate({ env, idleProbe: async () => { await sleep(Math.random() * 20); return 99999; }, gpuProbe: async () => [] });
  const r = await Promise.allSettled(Array.from({ length: 100 }, () => g.admit("run_cpu_task")));
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 2);
  r.filter((x) => x.status === "fulfilled").forEach((x) => x.value.release());
  assert.equal(g.running.size, 0);
});

// Race found live on the cluster front (2026-12-05, owner limit 2): the first run's hold stayed in the map until its
// continuation resumed, so the second run counted it twice (hold + running) and was refused "busy" AFTER its escrow was locked.
test("two parallel runs under an owner limit of 2: a hold becomes a running job in the same tick (no double count)", async () => {
  const env = workerHome({ maxConcurrentJobs: 2, idleOnly: true, idleMinutes: 0 });
  const g = new AdmissionGate({ env, idleProbe: async () => { await sleep(5); return 99999; }, gpuProbe: async () => [] });
  const holds = new Set(["A", "B"]);
  const take = (k) => g.admit("run_cpu_task", () => [...holds].filter((x) => x !== k).length, { onTake: () => holds.delete(k) });
  const [a, b] = await Promise.all([take("A"), take("B")]);
  assert.equal(g.running.size, 2);
  assert.equal(holds.size, 0);
  await assert.rejects(g.admit("run_cpu_task", 0), /busy/, "a third is refused");
  a.release(); b.release();
});

// ------------------------------------------------------------------ #6 relayer gas accounting
import { Relayer } from "../src/gas.js";
const REGISTER_TYPES = { Register: [{ name: "wallet", type: "address" }, { name: "peerIdHash", type: "bytes32" }, { name: "metaHash", type: "bytes32" }, { name: "stakeAmount", type: "uint256" }, { name: "capsMask", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
function mkRelayer({ chain = {}, revertOnSend = false, maxEthPerDay = "1" } = {}) {
  const sent = [];
  const st = { simulateAfterPermit: true, allowance: false, ...chain };
  const tx = (name, gas) => ({ hash: "0x" + "22".repeat(32), wait: async () => {
    const rc = { status: revertOnSend && name !== "permit" ? 0 : 1, gasUsed: gas, gasPrice: 10n, logs: [] };
    if (rc.status === 0) throw Object.assign(new Error("transaction execution reverted"), { receipt: rc });
    return rc;
  } });
  const permit = async () => (sent.push("permit"), (st.allowance = true), tx("permit", 60000n));
  permit.staticCall = async () => {};
  permit.estimateGas = async () => 60000n;
  const reg = async () => (sent.push("registerWithSig"), tx("registerWithSig", 250000n));
  reg.staticCall = async () => { if (!st.allowance || !st.simulateAfterPermit) throw new Error("ERC20: insufficient allowance"); };
  reg.estimateGas = async () => 250000n;
  const r = new Relayer({ p2p: null, signer: { provider: { getFeeData: async () => ({ maxFeePerGas: 10n }), getBlock: async () => ({ timestamp: NOW }) } }, cfg: CFG, maxEthPerDay, log() {} });
  r.c = {
    usdc: { permit, balanceOf: async () => st.balance ?? 10n ** 9n },
    registry: { registerWithSig: reg, sigNonces: async () => 0n, paused: async () => !!st.paused, walletOfPeer: async () => st.peerOwner ?? ethers.ZeroAddress, getProvider: async () => ({ stake: st.stake ?? 0n }), maxStakePerWallet: async () => st.maxStake ?? 100_000000n, minStake: async () => 0n },
  };
  return { r, sent, st };
}
async function signedRegistration(stake = 5_000000n) {
  const w = ethers.Wallet.createRandom();
  const pid = "0x0102030405";
  const expiry = BigInt(NOW + 600);
  const sig = await w.signTypedData({ name: "CodProviderRegistry", version: "1", chainId: CFG.chainId, verifyingContract: CFG.registry }, REGISTER_TYPES, { wallet: w.address, peerIdHash: ethers.keccak256(pid), metaHash: ethers.keccak256(ethers.toUtf8Bytes("m")), stakeAmount: stake, capsMask: 8n, nonce: 0n, expiry });
  const permit = { owner: w.address, spender: CFG.registry, value: String(stake), deadline: String(NOW + 600), v: 27, r: ethers.ZeroHash, s: ethers.ZeroHash };
  return { op: "registerWithSig", args: [w.address, pid, "m", String(stake), "8", String(expiry), sig], permit };
}

test("audit #6: a correctly signed but doomed registration never makes the relayer pay for a permit", async () => {
  for (const [why, chain] of [["above max stake", { maxStake: 1_000000n }], ["peerId taken", { peerOwner: "0x" + "ab".repeat(20) }], ["paused", { paused: true }], ["no USDC", { balance: 0n }]]) {
    const { r, sent } = mkRelayer({ chain });
    await assert.rejects(r.onRelay(await signedRegistration(), "12D3KooWA"), undefined, why);
    assert.equal(sent.length, 0, `EXPLOIT (${why}): relayer paid for a permit`);
    assert.equal(r.spent?.wei ?? 0n, 0n);
  }
});

test("audit #6: permits and failed txs are charged to the daily gas budget", async () => {
  // permit sent, then registration fails its post-permit simulation: the permit gas is counted
  let m = mkRelayer({ chain: { simulateAfterPermit: false } });
  await assert.rejects(m.r.onRelay(await signedRegistration(), "12D3KooWA"));
  assert.deepEqual(m.sent, ["permit"]);
  assert.equal(m.r.spent.wei, 60000n * 10n, "EXPLOIT: permit gas not counted toward the daily budget");
  // success: permit + registration both counted
  m = mkRelayer();
  await m.r.onRelay(await signedRegistration(), "12D3KooWB");
  assert.equal(m.r.spent.wei, (60000n + 250000n) * 10n);
  // a tx that reverts on-chain is counted too
  m = mkRelayer({ revertOnSend: true });
  await assert.rejects(m.r.onRelay(await signedRegistration(), "12D3KooWC"));
  assert.equal(m.r.spent.wei, (60000n + 250000n) * 10n, "EXPLOIT: reverted tx gas not counted");
  assert.equal(m.r.reserved, 0n);
});

test("audit #6: cost is reserved before sending, so parallel requests can't overshoot the daily budget", async () => {
  // budget for ~one registration (reservation ~ (125k+50k + 562k+50k) * 10 wei)
  const { r, sent } = mkRelayer({ maxEthPerDay: ethers.formatEther(9_000_000n) });
  const reqs = await Promise.all([1, 2, 3, 4, 5].map(() => signedRegistration()));
  const out = await Promise.allSettled(reqs.map((q, i) => r.onRelay(q, "12D3KooWP" + i)));
  assert.equal(out.filter((o) => o.status === "fulfilled").length, 1);
  assert.equal(sent.filter((x) => x === "permit").length, 1, `EXPLOIT: ${sent.filter((x) => x === "permit").length} permits paid in parallel past the budget`);
  assert.ok(r.spent.wei <= 9_000_000n);
});

// ------------------------------------------------------------------ #7 market privacy / #8 fill verification
import { Buyer } from "../src/buyer.js";
import { MarketBook, chainFillVerifier, priceRef, publicArgs, reference as mref } from "../src/market.js";
const SECRET = "SECRET-PROMPT-7f3a";

test("audit #7: bids, fills and book snapshots never carry the job's prompt / args", async () => {
  const pricing = loadPricing();
  const signer = ethers.Wallet.createRandom();
  const published = [];
  const b = Object.create(Buyer.prototype);
  Object.assign(b, { signer, cfg: CFG, pricing, log() {}, pendingBids: new Map(), book: new MarketBook({ pricing, chainId: CFG.chainId }) });
  b.p2p = { peerId: "12D3KooWBuyer", addrs: () => [], waitForTopicPeers: async () => true, publish: async (_t, m) => published.push(m) };
  b.quality = { many: async () => {}, cached: () => null };
  b.prefs = { blocked: () => false, get: () => ({ minStars: null, strict: false, blocklist: [] }) };
  const args = { messages: [{ role: "user", content: SECRET }], max_tokens: 64, model: "qwen2.5-7b-instruct" };
  const bid = await b.postBid("llm_chat", args, { maxPriceUsd: 1, ttlSec: 1, collectMs: 5, meshWaitMs: 0 });
  // provider-signed accept for the fill
  const prov = ethers.Wallet.createRandom();
  const acc = await signOffer(prov, { v: 1, kind: "accept", bidId: bid.bidId, peerId: "12D3KooWProv", wallet: prov.address, chainId: CFG.chainId, priceUsd: 0.0005, price: publicArgs("llm_chat", mref(pricing, "llm_chat", args).args), ts: Date.now() });
  await b.publishFill(bid.bidId, "llm_chat", 0.0005, prov.address, "7", { model: args.model, accept: acc });
  const wire = JSON.stringify(published) + JSON.stringify(b.book.snapshot());
  assert.equal(published.length, 2);
  assert.ok(!wire.includes(SECRET), "EXPLOIT: the prompt was broadcast on the public market topic / served in book snapshots");
  assert.ok(!published.some((m) => m.args || m.specHash), "bids/fills carry no job args or spec hash");
  assert.deepEqual(published[0].price, { max_tokens: 64, model: "qwen2.5-7b-instruct", input_chars: SECRET.length });
  // a pre-audit style bid that carries the args is not kept or re-served by the book
  const old = await signOffer(signer, { v: 1, kind: "bid", bidId: "bOld", peerId: "x", wallet: signer.address, chainId: CFG.chainId, tool: "llm_chat", args, maxPriceUsd: 1, expiresAt: Date.now() + 9e3, ts: Date.now() });
  assert.equal(b.book.ingest(old, "x"), null);
  // the price params are bounded: nothing private can be smuggled in them
  assert.throws(() => priceRef(pricing, "llm_chat", { max_tokens: 64, messages: args.messages }), /not public/);
});

test("audit #8: fill verification: canonical escrow ids, no refunded escrows, reference price from the provider-signed accept", async () => {
  const pricing = loadPricing();
  const [buyer, prov, other] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
  const price = publicArgs("llm_chat", mref(pricing, "llm_chat", { messages: [{ role: "user", content: "hi" }], max_tokens: 64 }).args);
  const ref = priceRef(pricing, "llm_chat", price).refUsd;
  const priceUsd = Math.round(ref * 0.9 * 1e6) / 1e6;
  let status = 1n;
  const c = { escrow: { jobs: async (id) => (assert.equal(String(id), "1"), { status, buyer: buyer.address, provider: prov.address, amount: BigInt(Math.round(priceUsd * 1e6)), specHash: ethers.ZeroHash }) } };
  const verify = chainFillVerifier(() => c, pricing);
  const fill = async (jobId, bidId, { by = prov, refUsd = ref * 1000, p = price } = {}) => {
    const accept = await signOffer(by, { v: 1, kind: "accept", bidId, peerId: "12D3KooWProv", wallet: by.address, chainId: CFG.chainId, priceUsd, price: p, ts: Date.now() });
    return signOffer(buyer, { v: 1, kind: "fill", bidId, tool: "llm_chat", priceUsd, refUsd, accept, provider: prov.address, jobId, peerId: "buyerPeer", wallet: buyer.address, chainId: CFG.chainId, ts: Date.now() });
  };
  // reference price comes from the provider-signed price params, not the sender's refUsd (1000x inflated here)
  const v = await verify(await fill("1", "bA"));
  assert.ok(v && Math.abs(v.refUsd - ref) < 1e-12, `EXPLOIT: fill ratio uses the sender's reference price (${v && v.refUsd} vs ${ref})`);
  assert.equal(await verify(await fill("1", "bB", { by: other })), false, "accept not signed by the escrow's provider");
  status = 5n; // Refunded
  assert.equal(await verify(await fill("1", "bC")), false, "EXPLOIT: a refunded escrow counts as a market fill");
  status = 1n;
  // one escrow = one fill, whatever the id spelling
  const book = new MarketBook({ pricing, chainId: CFG.chainId, verifyFill: verify });
  for (const [id, bid] of [["1", "b1"], ["01", "b2"], ["001", "b3"]]) {
    book.ingest(await fill(id, bid), "buyerPeer");
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(book.fills.length, 1, `EXPLOIT: one escrow recorded as ${book.fills.length} fills (1 / 01 / 001)`);
  assert.ok(Math.abs(book.fills[0].ratio - 0.9) < 1e-3);
});

test("audit #9: a buyer only treats a provider as disputable if the escrow can draw a verifier for the job type", async () => {
  const b = Object.create(Buyer.prototype);
  const me = ethers.Wallet.createRandom();
  let avail = false;
  const asked = [];
  Object.assign(b, { signer: me });
  b.c = { escrow: { disputeStakeFor: async () => 5000n, verifierAvailable: async (bit, buyer, prov) => (asked.push([Number(bit), buyer, prov]), avail) } };
  const chain = { wallet: "0x000000000000000000000000000000000000C0DE", stake: 10_000n };
  assert.equal(await b.canDispute(chain, 0.01, "run_cpu_task"), false, "EXPLOIT: disputable job sold although no verifier can ever be drawn");
  assert.deepEqual(asked[0].slice(1), [me.address, chain.wallet]);
  avail = true;
  assert.equal(await b.canDispute(chain, 0.01, "run_cpu_task"), true);
  assert.equal(await b.canDispute({ ...chain, stake: 1n }, 0.01, "run_cpu_task"), false, "deposit rule still applies");
});
