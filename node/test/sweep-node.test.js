// Sweep 2026-12-12 node findings, as REGRESSION tests (sec-round2). These started as the sweep's PoCs (branch sweep-pocs,
// 90de100), which asserted the vulnerable behaviour on 788de4f; each one now asserts the fixed behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { peerIdFromString } from "@libp2p/peer-id";
import { ProviderNode } from "../src/provider.js";
import { GasRouter } from "../src/gas.js";
import { specHash } from "../src/chain.js";
import { loadPricing } from "../src/shared.js";
import * as SEAL from "../src/seal.js";

const CFG = { chainId: 31337, escrow: "0x00000000000000000000000000000000000e5c00", registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const ARGS = { task: "sha256", input: "hello" };
const PROV_PEER = "12D3KooWApumDo93xGZCDKyf8sXKHWhEXCoHqG8ZG2wDGZfXnzRU";
const VER_PEER = "12D3KooWQg2rvH5eZXGpDC179PN5WTNPwoWoBgn9XK6gGwpayRWP";
const peerBytes = (s) => ethers.hexlify(peerIdFromString(s).toMultihash().bytes);
const rnd = () => ethers.Wallet.createRandom();
const pid = (n) => "12D3KooW" + String(n).padStart(44, "A");
const BACKENDS = { backends: { comfyui: { url: "http://127.0.0.1:9" }, lmstudio: { url: "http://127.0.0.1:9" }, whisper: { url: "http://127.0.0.1:9" } } };

function mkNode(address, peerId) {
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, {
    address, cfg: CFG, log() {}, name: "t", pricing: loadPricing(), stats: {}, results: new Map(), jobs: new Map(), sessions: new Map(), evidence: new Map(), verdicts: new Map(),
    verifyPending: new Map(), jobKeys: new SEAL.JobKeys(), workerEnv: {}, capsNow: { config: BACKENDS }, p2p: { peerId },
    gate: { admit: async () => ({ release() {} }) },
  });
  p.policy = () => ({ allowedJobTypes: ["run_cpu_task"] });
  return p;
}

import { judge, compareImages } from "../src/verify.js";
import { TokenBuckets } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import zlib from "node:zlib";

const HONEST = { type: "json", value: { sha256: ethers.sha256(ethers.toUtf8Bytes("hello")).slice(2) } };
const RH = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(HONEST)));
const SH = specHash({ tool: "run_cpu_task", args: ARGS });
const nowSec = () => Math.floor(Date.now() / 1000);
function verifierNode({ deadline, reveal, B = rnd().address } = {}) {
  const V = rnd().address, P = rnd().address;
  const v = mkNode(V, VER_PEER);
  const verdicts = [], sent = [];
  v.c = {
    escrow: { jobs: async () => ({ status: 3n, specHash: SH, resultHash: RH, provider: P, buyer: B }), challenges: async () => ({ verifier: V, verifyDeadline: deadline === undefined ? 0n : BigInt(deadline) }) },
    registry: { getProvider: async () => ({ peerId: peerBytes(PROV_PEER) }) },
  };
  v.p2p.request = async (peer, proto, msg) => { sent.push({ peer, type: msg.type }); return reveal(); };
  v.gas = { verdict: async (id, ok) => (verdicts.push(ok), { hash: "0x" + "11".repeat(32) }) };
  return { v, verdicts, sent };
}
const busy = () => { throw Object.assign(new Error("busy: too many requests, slow down"), { code: "busy" }); };

// ---------------------------------------------------------------- SWEEP-N1
test("SWEEP-N1a (fixed): a failed reveal is retried until shortly before the verify deadline; only then 'availability'", async () => {
  // deadline an hour away: a busy / lost reveal gives NO verdict (the verifier keeps asking on later ticks)
  let t = verifierNode({ deadline: nowSec() + 3600, reveal: busy });
  t.v.evidence.set("7", { tool: "run_cpu_task", args: ARGS, result: { type: "json", value: { sha256: "junk" } }, from: pid("BUYER") });
  t.v.verifyPending.set("7", 0);
  assert.equal(await t.v.verifyJob("7"), null);
  assert.deepEqual(t.verdicts, [], "no verdict from one failed reveal");
  // a later tick: the provider answers -> judged on the real result, provider correct
  let answer = busy;
  t = verifierNode({ deadline: nowSec() + 3600, reveal: () => answer() });
  t.v.revealRetryMs = 0;
  t.v.evidence.set("7", { tool: "run_cpu_task", args: ARGS, result: { type: "json", value: { sha256: "junk" } }, from: pid("BUYER") });
  t.v.verifyPending.set("7", 0);
  assert.equal(await t.v.verifyJob("7"), null);
  answer = () => ({ tool: "run_cpu_task", args: ARGS, result: HONEST });
  const out = await t.v.verifyJob("7");
  assert.equal(out.providerCorrect, true);
  assert.deepEqual(t.verdicts, [true]);
  // unknown deadline: never rule availability
  t = verifierNode({ reveal: busy });
  t.v.evidence.set("7", { tool: "run_cpu_task", args: ARGS, result: undefined, from: pid("BUYER") });
  t.v.verifyPending.set("7", 0);
  assert.equal(await t.v.verifyJob("7"), null);
  // inside the last 5 minutes before the deadline, still no reveal: now 'availability'
  t = verifierNode({ deadline: nowSec() + 120, reveal: busy });
  t.v.evidence.set("7", { tool: "run_cpu_task", args: ARGS, result: undefined, from: pid("BUYER") });
  t.v.verifyPending.set("7", 0);
  const late = await t.v.verifyJob("7");
  assert.equal(late.method, "availability");
  assert.deepEqual(t.verdicts, [false]);
});

function providerWithResult(challenges) {
  const p = mkNode(rnd().address, PROV_PEER);
  p.results.set("7", { tool: "run_cpu_task", args: ARGS, result: HONEST, purgeAt: Date.now() + 3600e3 });
  p.c = { escrow: { jobs: async () => ({ buyer: rnd().address, provider: p.address, status: 2n }), challenges }, registry: { getProvider: async () => ({ peerId: peerBytes(VER_PEER) }) } };
  return p;
}
test("SWEEP-N1b (fixed): a drained shared '*' bucket (sybil flood) no longer turns the assigned verifier's reveal away", async () => {
  const V = rnd().address;
  const p = providerWithResult(async () => ({ verifier: V, verifyDeadline: 0n }));
  const flood = [];
  for (let s = 0; s < 12; s++) for (let i = 0; i < 30; i++) flood.push(p.fetchResult({ jobId: String(10000 + s * 100 + i), auth: {} }, pid("SYB" + s)).catch(() => {}));
  await Promise.all(flood);
  p.rpcLimit = new TokenBuckets();
  for (let i = 0; i < 400; i++) p.rpcLimit.take("*", 300, 30); // fully drained, deterministic
  const r = await p.reveal({ jobId: "7" }, VER_PEER);
  assert.deepEqual(r.result, HONEST);
  // reveal for a job we hold nothing for: refused (its lookups share one small global budget, separate from held jobs)
  await assert.rejects(p.reveal({ jobId: "999" }, pid("X")), /only the assigned verifier|result not available/);
});
test("SWEEP-N1c (fixed): a stranger's early reveal does not plant a cached 'no verifier' answer", async () => {
  const V = rnd().address;
  let verifier = ethers.ZeroAddress;
  const p = providerWithResult(async () => ({ verifier, verifyDeadline: 0n }));
  await assert.rejects(p.reveal({ jobId: "7" }, pid("ATTACKER")), /assigned verifier/);
  verifier = V;
  const r = await p.reveal({ jobId: "7" }, VER_PEER);
  assert.deepEqual(r.result, HONEST);
  await assert.rejects(p.reveal({ jobId: "7" }, pid("ATTACKER")), /only the assigned verifier/, "still nobody else");
});
test("SWEEP-N1d (fixed): the provider pushes its reveal to the verifier when VerifierAssigned names one of its jobs", async () => {
  const V = rnd().address;
  const p = providerWithResult(async () => ({ verifier: V, verifyDeadline: 0n }));
  const pushed = [];
  p.chain = { getBlockNumber: async () => 10 };
  p.verifyFrom = 1;
  p.c.escrow.runner = { getBlockNumber: async () => 10 };
  p.c.escrow.filters = { VerifierAssigned: () => ({}) };
  p.c.escrow.queryFilter = async () => [{ args: Object.assign([7n, V], { id: 7n, verifier: V }) }];
  p.p2p.request = async (peer, proto, msg) => { pushed.push({ peer, msg }); return { ok: true }; };
  await p.revealDuty();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].peer, VER_PEER);
  assert.equal(pushed[0].msg.type, "evidence");
  assert.equal(pushed[0].msg.fromProvider, true);
  assert.deepEqual(pushed[0].msg.result, HONEST);
});
test("SWEEP-N1e (fixed): the buyer's junk evidence cannot overwrite the provider's pushed reveal (evidence kept per sender)", async () => {
  const t = verifierNode({ deadline: nowSec() + 3600, reveal: busy });
  t.v.remoteLookup = async () => ({ verifier: t.v.address });
  await t.v.onVerify({ type: "evidence", jobId: "7", tool: "run_cpu_task", args: ARGS, result: HONEST, fromProvider: true }, PROV_PEER);
  await t.v.onVerify({ type: "evidence", jobId: "7", tool: "run_cpu_task", args: ARGS, result: { type: "json", value: { sha256: "junk" } } }, pid("BUYER"));
  const out = await t.v.verifyJob("7");
  assert.equal(out.providerCorrect, true);
  assert.deepEqual(t.verdicts, [true]);
});

// ---------------------------------------------------------------- SWEEP-N2
test("SWEEP-N2 (fixed): relayers are picked at random, a failing one is dropped, critical ops fan out to 2, then self-paid gas", async () => {
  const signer = rnd();
  const seen = [];
  const evil = { peerId: pid("EVIL"), addrs: [] }, good = { peerId: pid("GOOD"), addrs: [] };
  let bal = 0n;
  const g = new GasRouter({ chain: { getBalance: async () => bal, getTransactionReceipt: async () => null }, cfg: CFG, signer, p2p: {
    findProviders: async () => [evil, good],
    request: async (peer, proto, msg) => { seen.push({ peer, op: msg.op }); throw new Error("relayer rate limit"); },
  } });
  await assert.rejects(g.verdict(5, true, ethers.ZeroHash));
  assert.deepEqual(new Set(seen.map((s) => s.peer)), new Set([evil.peerId, good.peerId]), "the verdict went to 2 relayers at once");
  assert.ok(g.badRelayers.has(evil.peerId) && g.badRelayers.has(good.peerId), "both dropped after one failure");
  // a little ETH (below the gasless threshold): fall back to sending it ourselves
  bal = 1n;
  const direct = [];
  g.c = { escrow: { submitVerdict: async (...a) => (direct.push(a), { hash: "0x" + "33".repeat(32), wait: async () => ({ logs: [] }) }) } };
  const r = await g.verdict(6, true, ethers.ZeroHash);
  assert.equal(r.relayed, false);
  assert.equal(direct.length, 1);
  // pinned relayers (chain.json "relayers" / COD_RELAYER) are the only ones used
  const seen2 = [];
  const g2 = new GasRouter({ chain: { getBalance: async () => 0n }, cfg: { ...CFG, relayers: ["/ip4/1.2.3.4/tcp/4001/p2p/" + pid("PQN")] }, signer, p2p: {
    findProviders: async () => { throw new Error("DHT must not be asked when relayers are pinned"); },
    request: async (peer) => { seen2.push(peer); throw new Error("down"); },
  } });
  g2.c = { ...g2.c, escrow: { jobs: async () => ({ status: 2n }) } };
  await assert.rejects(g2.release(1));
  assert.deepEqual(seen2, [pid("PQN")]);
});

// ---------------------------------------------------------------- SWEEP-J1
test("SWEEP-J1 (fixed): an answer capped by the provider's own time budget is compared with the re-run's prefix", () => {
  const para = "The French Revolution reshaped European politics by abolishing feudal privileges, spreading ideas of citizenship and secular law, and provoking decades of war. ";
  const mine = para.repeat(30);
  const args = { messages: [{ role: "user", content: "Write a 3000-word essay" }], max_tokens: 4096, model: "m", temperature: 0 };
  const provided = { type: "text", text: mine.slice(0, Math.floor(mine.length * 0.2)), model: "m", max_tokens_capped: 800, finish_reason: "length" };
  assert.equal(judge("llm_chat", args, provided, { type: "text", text: mine, model: "m" }).providerCorrect, true);
  // no cap claimed, or a cap that does not hold up: the length rule still applies
  assert.equal(judge("llm_chat", args, { ...provided, max_tokens_capped: undefined }, { type: "text", text: mine, model: "m" }).providerCorrect, false);
  assert.equal(judge("llm_chat", args, { ...provided, finish_reason: "stop" }, { type: "text", text: mine, model: "m" }).providerCorrect, false);
  assert.equal(judge("llm_chat", args, { ...provided, text: "The French Revolution reshaped" }, { type: "text", text: mine, model: "m" }).providerCorrect, false, "cap of 800 tokens but 30 chars");
  // a capped prefix of the WRONG text still fails
  const other = "Photosynthesis converts light energy into chemical energy stored in glucose inside chloroplasts of green plants. ".repeat(30);
  assert.equal(judge("llm_chat", args, { ...provided, text: other.slice(0, provided.text.length) }, { type: "text", text: mine, model: "m" }).providerCorrect, false);
});

// ---------------------------------------------------------------- SWEEP-J2
function png(w, h, px) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; }
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

test("SWEEP-J2 (fixed): a 72x64 draft blown up to 576x576 fails (SSIM / detail at 128-256 px); an honest re-render passes", () => {
  const W = 576, CW = 8, CH = 9;
  const detail = (x, y) => [(x * 7 + y * 13) % 256, (x * x + y) % 256, (x ^ y) % 256];
  const real = (x, y) => { const d = detail(x, y); const base = [x / 2.3, y / 2.3, 128]; return base.map((v, i) => Math.round(0.3 * v + 0.7 * d[i]) & 255); };
  const blk = new Map();
  const draft = (x, y) => {
    const cx = Math.floor(x / CW), cy = Math.floor(y / CH), k = cx + "," + cy;
    if (!blk.has(k)) { const s = [0, 0, 0]; for (let yy = cy * CH; yy < (cy + 1) * CH; yy++) for (let xx = cx * CW; xx < (cx + 1) * CW; xx++) { const p = real(xx, yy); s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; } blk.set(k, s.map((v) => Math.round(v / (CW * CH)))); }
    return blk.get(k);
  };
  const args = { prompt: "a cat", width: W, height: W, steps: 30, model: "sdxl" };
  const realPng = png(W, W, real);
  const v = judge("generate_image", args, { type: "image", base64: png(W, W, draft), model: "sdxl" }, { type: "image", base64: realPng, model: "sdxl" });
  assert.equal(v.providerCorrect, false, v.detail);
  // an honest render on another GPU: same image with small per-pixel noise
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 7) - 3;
  const near = (x, y) => real(x, y).map((c) => Math.max(0, Math.min(255, c + noise())));
  const ok = judge("generate_image", args, { type: "image", base64: png(W, W, near), model: "sdxl" }, { type: "image", base64: realPng, model: "sdxl" });
  assert.equal(ok.providerCorrect, true, ok.detail);
  // a result made with a different (custom) workflow is wrong outright
  const wf = judge("generate_image", args, { type: "image", base64: realPng, model: "sdxl", workflow: "sha256:aaaa" }, { type: "image", base64: realPng, model: "sdxl", workflow: "sha256:bbbb" });
  assert.equal(wf.providerCorrect, false);
});

// ---------------------------------------------------------------- SWEEP-N3
test("SWEEP-N3 (fixed): the verifier keeps the delivery a withholding provider revealed and hands it to the buyer", async () => {
  const buyerW = rnd();
  const t = verifierNode({ deadline: nowSec() + 3600, reveal: () => ({ tool: "run_cpu_task", args: ARGS, result: HONEST }), B: buyerW.address });
  t.v.evidence.set("8", { tool: "run_cpu_task", args: ARGS, result: undefined, from: pid("BUYER") });
  t.v.verifyPending.set("8", 0);
  const out = await t.v.verifyJob("8");
  assert.equal(out.providerCorrect, true);
  assert.match(out.handover, /held for the buyer/);
  // plaintext result (legacy job): only against the buyer's signed fetch_auth
  await assert.rejects(t.v.onVerify({ type: "handover", jobId: "8" }, pid("STRANGER")), /not authorized/);
  // the buyer collects it
  const b = Object.create(Buyer.prototype);
  Object.assign(b, { signer: buyerW, cfg: CFG, log() {}, jobs: new Map([["8", { quote: { tool: "run_cpu_task", args: ARGS } }]]), p2p: { peerId: pid("BUYER"), request: async (peer, proto, msg) => t.v.onVerify(msg, pid("BUYER")) } });
  b.c = { escrow: { jobs: async () => ({ resultHash: RH }), challenges: async () => ({ verifier: t.v.address }) }, registry: { getProvider: async () => ({ peerId: peerBytes(VER_PEER) }) } };
  const got = await b.fetchHandover("8");
  assert.deepEqual(got, HONEST);
  assert.equal(b.jobs.get("8").viaVerifier, true);
});
test("SWEEP-N3 (fixed): a sealed delivery is handed over as-is and opens only with the buyer's result key", async () => {
  const buyerW = rnd();
  const rk = await SEAL.deriveResultKey(buyerW, { chainId: CFG.chainId, escrow: CFG.escrow, jobId: "9" });
  const sealed = SEAL.seal(HONEST, rk.pub, SEAL.resultAad("9", RH));
  const t = verifierNode({ deadline: nowSec() + 3600, reveal: () => ({ tool: "run_cpu_task", args: ARGS, result: HONEST, sealed }), B: buyerW.address });
  t.v.evidence.set("9", { tool: "run_cpu_task", args: ARGS, result: undefined, from: pid("BUYER") });
  t.v.verifyPending.set("9", 0);
  await t.v.verifyJob("9");
  const h = await t.v.onVerify({ type: "handover", jobId: "9" }, pid("ANYONE"));
  assert.ok(h.sealed && h.result === undefined, "the verifier only passes the ciphertext on");
  const b = Object.create(Buyer.prototype);
  Object.assign(b, { signer: buyerW, cfg: CFG, log() {}, jobs: new Map([["9", { quote: { tool: "run_cpu_task", args: ARGS } }]]), p2p: { peerId: pid("BUYER"), request: async (peer, proto, msg) => t.v.onVerify(msg, pid("BUYER")) } });
  b.c = { escrow: { jobs: async () => ({ resultHash: RH }), challenges: async () => ({ verifier: t.v.address }) }, registry: { getProvider: async () => ({ peerId: peerBytes(VER_PEER) }) } };
  assert.deepEqual(await b.fetchHandover("9"), HONEST);
});

// ---------------------------------------------------------------- lows
test("sweep low (fixed): a full TokenBuckets table evicts the fullest buckets instead of refusing new keys", () => {
  const tb = new TokenBuckets(10);
  for (let i = 0; i < 10; i++) { tb.take("syb" + i, 1, 0.0001); tb.take("syb" + i, 1, 0.0001); } // all exhausted
  assert.equal(tb.take("verifier", 1, 0.0001), true, "a new key gets in");
  assert.ok(tb.m.size <= 10);
});
