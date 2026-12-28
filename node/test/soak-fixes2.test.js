// Fixes from the 2026-12-05 soak: #20 duplicate libp2p nodes / buyer not waiting for subscribers, #21 token estimate,
// #22 explicit busy decline, #23 per-backend concurrency, #24 balance check before bidding, #26 crash-safe result files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { Buyer, collectAccepts } from "../src/buyer.js";
import { ProviderNode } from "../src/provider.js";
import { Runtime } from "../src/context.js";
import { CodNode, PROTO } from "../src/p2p.js";
import { MarketBook } from "../src/market.js";
import { signOffer, verifyOfferSig } from "../src/sig.js";
import { AgentWallet } from "../src/wallet.js";
import { units } from "../src/chain.js";
import { loadPricing } from "../src/shared.js";
import { appendRow, repairLog, writeAtomic } from "../../scripts/soak/rowlog.mjs";

const require = createRequire(import.meta.url);
const TOK = require("../../worker/lib/tokens.cjs");
const JOBS = require("../../worker/lib/jobs.cjs");
const BK = require("../../worker/lib/backends.cjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const mkWallet = async () => { const w = new AgentWallet({ home: tmp("cod-sf2-"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } }); await w.create({ ownerPassphrase: "owner-pass" }); return w; };

// ---------------------------------------------------------------- #20
test("#20 Runtime starts the libp2p node and the buyer ONCE even when several tool calls arrive while it is still starting", async () => {
  const home = tmp("cod-rt-");
  const rt = new Runtime({ COD_NODE_HOME: home, COD_SKIP_ACL: "1", COD_KEYSTORE_SCRYPT_N: "1024" });
  let nodes = 0, buyers = 0, started = 0;
  rt.chain = async () => ({ chain: true });
  rt._newNode = async () => { nodes++; await sleep(60); return { node: nodes }; };
  rt._newBuyer = () => { buyers++; const b = { started: false, async start() { await sleep(80); b.started = true; started++; } }; return b; };
  const got = await Promise.all([rt.buyer(), rt.buyer(), rt.p2p(), rt.buyer()]);
  assert.equal(nodes, 1, "BUG: a second libp2p node (same peer id) was created by a concurrent call");
  assert.equal(buyers, 1);
  assert.equal(started, 1);
  assert.ok(got[0] === got[1] && got[1] === got[3], "every caller gets the same Buyer");
  assert.equal(got[0].started, true, "callers never see a Buyer that has not finished start()");
  // a failed start is not cached: the next call retries
  const rt2 = new Runtime({ COD_NODE_HOME: tmp("cod-rt-"), COD_SKIP_ACL: "1", COD_KEYSTORE_SCRYPT_N: "1024" });
  let tries = 0;
  rt2._newNode = async () => { if (++tries === 1) throw new Error("bind failed"); return { ok: true }; };
  await assert.rejects(rt2.p2p(), /bind failed/);
  assert.deepEqual(await rt2.p2p(), { ok: true });
  assert.equal(tries, 2);
});

test("#20 ensureTopicPeers: re-dials the bootstrap nodes and re-announces our subscription until a subscriber shows up", async () => {
  const c = Object.create(CodNode.prototype);
  c._waiters = new Set();
  c.stopped = false;
  let subscribers = 0, dials = 0, unsub = 0, sub = 0;
  const ps = { getSubscribers: () => Array(subscribers), unsubscribe: () => { unsub++; }, subscribe: () => { sub++; if (unsub >= 2) subscribers = 1; } };
  c.node = { services: { pubsub: ps }, getPeers: () => ["peer"], dial: async () => { dials++; } };
  c.dial = async () => { dials++; };
  c.redialNow = async () => {};
  c.healPubsub = async () => [];
  c.ensureConnected = async () => {};
  c.opts = { bootstrap: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWQg2rvH5eZXGpDC179PN5WTNPwoWoBgn9XK6gGwpayRWP"] };
  assert.equal(await c.ensureTopicPeers("t", 5000, 100), true);
  assert.ok(dials >= 2 && unsub >= 2 && sub >= 2, `redialed (${dials}) and re-subscribed (${sub})`);
  // nobody ever subscribes: gives up after the timeout (the buyer then bids anyway)
  subscribers = 0; unsub = -1e9;
  const t0 = Date.now();
  assert.equal(await c.ensureTopicPeers("t", 400, 100), false);
  assert.ok(Date.now() - t0 < 2000);
});

// ---------------------------------------------------------------- #21
test("#21 token estimate is byte-based: emoji / CJK prompts are no longer counted as ~1 token per 4 characters", () => {
  const emoji = "🧨🫠".repeat(1500); // 3000 emoji: the llama.cpp server counted 6035 prompt tokens
  assert.equal(emoji.length / 4, 1500, "the old estimate");
  assert.ok(TOK.estimateTokens(emoji) >= 5500 && TOK.estimateTokens(emoji) <= 7000, String(TOK.estimateTokens(emoji)));
  const en = "The quick brown fox jumps over the lazy dog. ".repeat(100);
  assert.ok(Math.abs(TOK.estimateTokens(en) - en.length / 4) <= en.length / 4 * 0.12, "English prose stays within ~12% of chars/4");
  const dense = Array.from({ length: 1200 }, (_, i) => String((i * 7919) % 997)).join(","); // soak 'token-dense': llama.cpp counted ~1 token per char
  assert.ok(TOK.estimateTokens(dense) >= dense.length * 0.85, `digit/comma-dense text is ~1 token per char, estimate ${TOK.estimateTokens(dense)} for ${dense.length} chars`);
  assert.ok(TOK.estimateTokens("日本語のテキスト".repeat(100)) > "日本語のテキスト".repeat(100).length * 1.2 / 1.2 * 0.9, "CJK counts about 1+ token per character");
  assert.equal(TOK.estimateTokens(""), 0);
  assert.ok(TOK.estimateMessagesTokens([{ role: "user", content: "hi" }]) > TOK.estimateTokens("hi"), "template overhead");
});

const cfgFor = (url) => ({ allowRemoteBackends: false, backends: { lmstudio: { url, defaultModel: "m" } } });
const capsFor = (server, ctx) => ({ backends: { lmstudio: { ok: true, models: ["m"], server, details: { m: { loadedContext: ctx } } } } });
const emojiArgs = { messages: [{ role: "user", content: "🧨🫠".repeat(1500) }], max_tokens: 16 };

test("#21 llm_chat refuses an emoji-dense prompt that cannot fit BEFORE any backend call, and the provider pre-flight (reserve) says so before the lock", async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.statusCode = 500; res.end("{}"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    // LM Studio (no tokenizer endpoint): the byte-based estimate decides
    await assert.rejects(JOBS.handlers.llm_chat({ ...emojiArgs, model: "m" }, { config: cfgFor(url), caps: capsFor("LM Studio", 4096) }), /prompt too long/);
    assert.equal(hits, 0, "the backend was never called");
    const pf = await JOBS.preflightLlm(emojiArgs, { config: cfgFor(url), caps: capsFor("LM Studio", 4096) });
    assert.equal(pf.ok, false);
    assert.match(pf.message, /prompt too long.*nothing was locked/);
    assert.equal((await JOBS.preflightLlm({ messages: [{ role: "user", content: "hello" }] }, { config: cfgFor(url), caps: capsFor("LM Studio", 4096) })).ok, true);
    assert.equal((await JOBS.preflightLlm(emojiArgs, { config: cfgFor(url), caps: capsFor("LM Studio", 16384) })).ok, true, "fits a bigger window");
    assert.equal((await JOBS.preflightLlm(emojiArgs, { config: cfgFor(url), caps: { backends: { lmstudio: { ok: true, models: ["m"], server: "LM Studio", details: {} } } } })).ok, true, "unknown window: never blocks");
  } finally {
    srv.close();
  }
});

test("#21 llama.cpp: the exact /tokenize count decides when the estimate is not clearly small", async () => {
  let tokens = 5000;
  const srv = http.createServer((req, res) => {
    if (req.url === "/tokenize") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ tokens: Array(tokens).fill(1) })); } else { res.statusCode = 404; res.end("{}"); }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const big = await JOBS.preflightLlm(emojiArgs, { config: cfgFor(url), caps: capsFor("llama.cpp", 4096) });
    assert.equal(big.ok, false);
    assert.match(big.message, /5\d{3} tokens/);
    assert.doesNotMatch(big.message, /about/, "an exact count is not 'about'");
    tokens = 1200; // the real tokenizer says it fits, although the byte estimate (6000) would refuse
    assert.equal((await JOBS.preflightLlm(emojiArgs, { config: cfgFor(url), caps: capsFor("llama.cpp", 4096) })).ok, true);
  } finally {
    srv.close();
  }
});

test("#21 digit-dense prompt (chars/4 < 40% of the window) still gets the exact /tokenize count and is refused before the lock", async () => {
  const dense = "Repeat the last number: " + Array.from({ length: 1200 }, (_, i) => String((i * 7919) % 997)).join(",");
  let asked = 0;
  const srv = http.createServer((req, res) => { if (req.url === "/tokenize") { asked++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ tokens: Array(4705).fill(1) })); } else { res.statusCode = 404; res.end("{}"); } });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.ok(dense.length / 4 < 4096 * 0.4, "the old 'clearly fits' rule would have skipped the tokenizer");
    const pf = await JOBS.preflightLlm({ messages: [{ role: "user", content: dense }], max_tokens: 32 }, { config: cfgFor(url), caps: capsFor("llama.cpp", 4096) });
    assert.equal(asked, 1);
    assert.equal(pf.ok, false);
    assert.match(pf.message, /4\d{3} tokens/);
  } finally {
    srv.close();
  }
});

function reserveProvider({ pf }) {
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, { accepted: new Map(), holds: new Map(), stats: {}, capsNow: { runnable: ["llm_chat"], config: cfgFor("http://127.0.0.1:1"), backends: capsFor("LM Studio", 4096).backends }, gate: { check: () => null, running: new Map() } });
  p.accepted.set("b1", { peerId: "12D3KooWBuyer", priceUsd: 0.001, tool: "llm_chat", buyer: "0x" + "b1".repeat(20), until: Date.now() + 60e3 });
  return p;
}
test("#21 provider reserve refuses a prompt that cannot fit and takes no hold (nothing for the buyer to lock)", async () => {
  const p = reserveProvider({});
  const SH = "0x" + "11".repeat(32);
  await assert.rejects(p.onJob({ type: "reserve", tool: "llm_chat", specHash: SH, bidId: "b1", args: emojiArgs }, "12D3KooWBuyer"), (e) => e.code === "too_long" && /prompt too long/.test(e.message));
  assert.equal(p.heldCount(), 0);
  assert.equal((await p.onJob({ type: "reserve", tool: "llm_chat", specHash: SH, bidId: "b1", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 8 } }, "12D3KooWBuyer")).ok, true);
  assert.equal(p.heldCount(), 1);
  // buyer maps a "prompt too long" refusal to provider_refused (next provider is tried), never to busy
  const b = Object.create(Buyer.prototype);
  b.p2p = { request: async () => { throw Object.assign(new Error("prompt too long for m on LM Studio: about 6000 tokens do not fit its 4096-token context window; nothing was locked"), { remote: true }); } };
  await assert.rejects(b.reserveCapacity({ peerId: "12D3KooWProvXXXXXXXX", addrs: [] }, { tool: "llm_chat", specHash: SH, bidId: "b1", args: emojiArgs }), (e) => e.code === "provider_refused" && /nothing was locked/.test(e.message));
});

// ---------------------------------------------------------------- #22
async function bidFor(buyerSigner, bidId = "bid-xyz-1") {
  return signOffer(buyerSigner, { v: 1, kind: "bid", bidId, peerId: "12D3KooWBuyerXXXX", wallet: buyerSigner.address, chainId: 31337, tool: "run_cpu_task", price: { task: "sha256" }, maxPriceUsd: 0.01, expiresAt: Date.now() + 20e3, ts: Date.now() });
}
async function declineProvider(gateWhy, running = 1) {
  const pw = await mkWallet();
  const p = Object.create(ProviderNode.prototype);
  const sent = [];
  Object.assign(p, {
    signer: await pw.signer(), cfg: { chainId: 31337 }, log() {}, stats: { declinedModel: 0 }, accepted: new Map(), holds: new Map(), pricing: loadPricing(),
    book: new MarketBook({ pricing: loadPricing(), chainId: 31337 }), askRatio: () => 1, maxBuyerLostChallenges: 3, buyerRep: async () => ({ challengesLost: 0 }),
    capsNow: { runnable: ["run_cpu_task"] }, policy: () => ({ allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 2 }), trusted: async () => false,
    gate: { check: () => gateWhy, running: new Map(Array.from({ length: running }, (_, i) => [i, {}])) },
    p2p: { peerId: "12D3KooWProvXXXXXXXX", addrs: () => [], request: async (peer, proto, msg) => { sent.push({ peer, proto, msg }); return { ok: true }; } },
  });
  p.address = p.signer.address;
  return { p, sent };
}
test("#22 a busy provider answers a bid it would take with a signed 'busy' decline (queue depth included); free providers accept; policy stays silent", async () => {
  const bw = await mkWallet(), bs = await bw.signer();
  const busy = await declineProvider("busy (max concurrent jobs)");
  await busy.p.onMarket(await bidFor(bs), "12D3KooWBuyerXXXX");
  assert.equal(busy.sent.length, 1);
  const d = busy.sent[0].msg;
  assert.equal(busy.sent[0].proto, PROTO.market);
  assert.deepEqual([d.kind, d.reason, d.bidId, d.running, d.max], ["decline", "busy", "bid-xyz-1", 1, 2]);
  assert.equal(verifyOfferSig(d), true, "signed by the provider wallet");
  assert.equal(busy.p.accepted.size, 0, "a decline promises nothing");
  const paused = await declineProvider("paused by the owner");
  await paused.p.onMarket(await bidFor(bs, "bid-xyz-2"), "12D3KooWBuyerXXXX");
  assert.equal(paused.sent.length, 0, "owner policy is not advertised");
  const free = await declineProvider(null, 0);
  await free.p.onMarket(await bidFor(bs, "bid-xyz-3"), "12D3KooWBuyerXXXX");
  assert.equal(free.sent.length, 1);
  assert.equal(free.sent[0].msg.kind, "accept");
});

test("#22 buyer: onAccept records busy declines (one per provider, signature and sender checked); collectAccepts stops early when everyone expected declined", async () => {
  const pw = await mkWallet(), ps = await pw.signer();
  const b = Object.create(Buyer.prototype);
  const pb = { accepts: [], declines: [] };
  b.pendingBids = new Map([["bid1", pb]]);
  b.cfg = { chainId: 31337 };
  const dec = await signOffer(ps, { v: 1, kind: "decline", reason: "busy", bidId: "bid1", peerId: "12D3KooWProvXXXXXXXX", wallet: ps.address, chainId: 31337, running: 1, held: 1, max: 2, ts: Date.now() });
  assert.deepEqual(b.onAccept(dec, "12D3KooWProvXXXXXXXX"), { ok: true });
  b.onAccept(dec, "12D3KooWProvXXXXXXXX");
  assert.equal(pb.declines.length, 1);
  assert.deepEqual([pb.declines[0].running, pb.declines[0].held, pb.declines[0].max], [1, 1, 2]);
  assert.equal(pb.accepts.length, 0, "a decline is not an accept");
  assert.deepEqual(b.onAccept(dec, "12D3KooWSomeoneElse"), { ok: false }, "sender must be the signer's peer");
  assert.deepEqual(b.onAccept({ ...dec, bidId: "nope" }, "12D3KooWProvXXXXXXXX"), { ok: false });
  assert.deepEqual(b.onAccept({ ...dec, running: 99 }, "12D3KooWProvXXXXXXXX"), { ok: false }, "tampered");
  const t0 = Date.now();
  await collectAccepts(pb, { collectMs: 100, maxMs: 6000, allDeclined: () => true });
  assert.ok(Date.now() - t0 < 1500, "did not wait out the bid");
});

function declineBuyer(rounds) {
  const b = Object.create(Buyer.prototype);
  const posts = [];
  Object.assign(b, { log() {}, wallet: { authorizeSpend() {} }, book: { quote: () => ({ suggestedUsd: 0.01 }) }, prefs: {}, disputableDefault: false, maxResultBytes: 1 << 20 });
  b.postBid = async () => { posts.push(1); return rounds(posts.length); };
  b.closeBid = async () => {};
  b.publishFill = async () => {};
  b.payAndRun = async () => ({ status: "Paid", jobId: "7" });
  return { b, posts };
}
const declined = [{ peerId: "12D3KooWProvXXXXXXXX", wallet: "0xabc", reason: "busy", running: 1, held: 0, max: 1 }];
const acc1 = { peerId: "12D3KooWProvXXXXXXXX", addrs: [], wallet: "0x" + "ab".repeat(20), priceUsd: 0.001, effectiveUsd: 0.001, pin: { args: { messages: [] }, model: null, specHash: "0x" + "11".repeat(32), refUsd: 0.001 }, chain: {}, signed: {} };
test("#22 buyer: everyone answered busy -> backs off and bids again, takes the slot when it frees up; otherwise unfilled with busy:true and the queue depth", async () => {
  const ok = declineBuyer((n) => (n <= 2 ? { bidId: "b" + n, maxPriceUsd: 0.01, accepts: [], dropped: [], declines: declined } : { bidId: "b3", maxPriceUsd: 0.01, accepts: [acc1], dropped: [], declines: [] }));
  const r = await ok.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 20000 });
  assert.equal(r.status, "Paid");
  assert.equal(ok.posts.length, 3, "re-bid twice after busy declines");
  const never = declineBuyer(() => ({ bidId: "bx", maxPriceUsd: 0.01, accepts: [], dropped: [], declines: declined }));
  never.b.unfilled = Buyer.prototype.unfilled;
  const u = await never.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 2500 });
  assert.equal(u.status, "unfilled");
  assert.equal(u.busy, true);
  assert.equal(u.lockedUsd, 0);
  assert.match(u.reason, /busy \(.*1 running of 1\); nothing was locked/);
  // nobody answered at all: the plain "no provider accepted" (not busy)
  const none = declineBuyer(() => ({ bidId: "bn", maxPriceUsd: 0.01, accepts: [], dropped: [], declines: [] }));
  none.b.unfilled = Buyer.prototype.unfilled;
  const n = await none.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 2500 });
  assert.equal(n.busy, undefined);
  assert.equal(none.posts.length, 1);
});

// ---------------------------------------------------------------- #31 daily-limit decline
test("#31 a provider whose DAILY job cap is spent answers a bid it would take with a signed 'daily_limit' decline (no numbers); other policy limits stay silent", async () => {
  const bw = await mkWallet(), bs = await bw.signer();
  for (const why of ["daily job limit reached", "daily GPU-minutes limit reached"]) {
    const full = await declineProvider(why);
    await full.p.onMarket(await bidFor(bs), "12D3KooWBuyerXXXX");
    assert.equal(full.sent.length, 1, why);
    const d = full.sent[0].msg;
    assert.deepEqual([d.kind, d.reason, d.bidId], ["decline", "daily_limit", "bid-xyz-1"]);
    assert.equal(verifyOfferSig(d), true);
    assert.equal(full.p.accepted.size, 0);
    assert.equal(full.p.stats.declinedDailyLimit, 1);
    // (signature, wallet and timestamp are random hex/digits and can contain "500" by chance: that made this test flaky)
    assert.ok(!("maxJobsPerDay" in d) && !Object.entries(d).some(([k, v]) => !["walletSig", "wallet", "ts", "sig"].includes(k) && JSON.stringify(v).includes("500")), "the owner's numbers are not advertised");
  }
  for (const why of ["paused by the owner", "outside active hours 22-6", "no owner consent on this PC"]) {
    const quiet = await declineProvider(why);
    await quiet.p.onMarket(await bidFor(bs, "bid-q"), "12D3KooWBuyerXXXX");
    assert.equal(quiet.sent.length, 0, why + " stays silent");
  }
});
test("#31 buyer: daily_limit declines are recorded; no waiting to re-bid; unfilled says dailyLimit:true; a mix with busy still waits", async () => {
  const pw = await mkWallet(), ps = await pw.signer();
  const b = Object.create(Buyer.prototype);
  const pb = { accepts: [], declines: [] };
  b.pendingBids = new Map([["bid1", pb]]);
  b.cfg = { chainId: 31337 };
  const dec = await signOffer(ps, { v: 1, kind: "decline", reason: "daily_limit", bidId: "bid1", peerId: "12D3KooWProvXXXXXXXX", wallet: ps.address, chainId: 31337, running: 0, held: 0, max: 2, ts: Date.now() });
  assert.deepEqual(b.onAccept(dec, "12D3KooWProvXXXXXXXX"), { ok: true });
  assert.equal(pb.declines[0].reason, "daily_limit");
  const bogus = await signOffer(ps, { v: 1, kind: "decline", reason: "whatever", bidId: "bid1", peerId: "12D3KooWOtherXXXXXXX", wallet: ps.address, chainId: 31337, ts: Date.now() });
  b.onAccept(bogus, "12D3KooWOtherXXXXXXX");
  assert.equal(pb.declines.length, 1, "unknown reasons are ignored");
  const full = [{ peerId: "12D3KooWProvXXXXXXXX", wallet: "0xabc", reason: "daily_limit", running: 0, held: 0, max: 2 }];
  const never = declineBuyer(() => ({ bidId: "bx", maxPriceUsd: 0.01, accepts: [], dropped: [], declines: full }));
  never.b.unfilled = Buyer.prototype.unfilled;
  const t0 = Date.now();
  const u = await never.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 20000 });
  assert.ok(Date.now() - t0 < 3000 && never.posts.length === 1, "no pointless re-bids");
  assert.deepEqual([u.status, u.dailyLimit, u.busy, u.lockedUsd], ["unfilled", true, undefined, 0]);
  assert.match(u.reason, /daily job limit.*nothing was locked/);
  const mixed = declineBuyer((n) => (n < 2 ? { bidId: "m" + n, maxPriceUsd: 0.01, accepts: [], dropped: [], declines: [...full, { ...declined[0], peerId: "12D3KooWBusyXXXXXXXXX" }] } : { bidId: "m2", maxPriceUsd: 0.01, accepts: [acc1], dropped: [], declines: [] }));
  const r = await mixed.b.runJob("llm_chat", { messages: [{ role: "user", content: "hi" }] }, { maxPriceUsd: 0.01, busyWaitMs: 20000 });
  assert.equal(r.status, "Paid");
  assert.equal(mixed.posts.length, 2, "a busy provider among the decliners still earns a re-bid");
});

// ---------------------------------------------------------------- #23
test("#23 suggested concurrency follows what the backend can really run in parallel", () => {
  const llm = (o) => ({ lmstudio: { ok: true, models: ["m"], ...o } });
  assert.equal(BK.suggestConcurrency(llm({ server: "llama.cpp", slots: 4 }), {}).value, 4);
  assert.equal(BK.suggestConcurrency(llm({ server: "llama.cpp", slots: 16 }), {}).value, 4, "capped");
  assert.equal(BK.suggestConcurrency(llm({ server: "LM Studio" }), {}).value, 1, "LM Studio does not report it");
  assert.equal(BK.suggestConcurrency(llm({ server: "LM Studio" }), { COD_LMS_PARALLEL: "3" }).value, 3);
  assert.equal(BK.suggestConcurrency({ ...llm({ server: "llama.cpp", slots: 4 }), comfyui: { ok: true, features: ["txt2img"] } }, {}).value, 1, "image generation shares the GPU");
  assert.equal(BK.suggestConcurrency({}, {}).value, 1);
});
test("#23 providers advertise their queue depth (running / held / cap)", async () => {
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, { holds: new Map([["k", { peerId: "x", until: Date.now() + 5e3 }]]), gate: { running: new Map([[1, {}]]) }, policy: () => ({ maxConcurrentJobs: 3 }) });
  assert.deepEqual(p.load(), { running: 1, held: 1, max: 3 });
});

// ---------------------------------------------------------------- #24
test("#24 an empty wallet is refused before any bid goes out; a small balance caps the bid", async () => {
  const w = await mkWallet();
  const b = Object.create(Buyer.prototype);
  Object.assign(b, { signer: await w.signer(), pricing: loadPricing(), log() {} });
  const args = { messages: [{ role: "user", content: "hi" }], max_tokens: 64 };
  b.c = { usdc: { balanceOf: async () => 0n } };
  await assert.rejects(b.fundsForBid("llm_chat", args, 0.01), (e) => e.code === "insufficient_usdc" && /nothing was bid or locked/.test(e.message));
  b.c = { usdc: { balanceOf: async () => units(5) } };
  assert.equal(await b.fundsForBid("llm_chat", args, 0.01), 0.01, "plenty: bid as asked");
  b.c = { usdc: { balanceOf: async () => units(0.004) } };
  assert.equal(await b.fundsForBid("llm_chat", args, 0.01), 0.004, "bid no more than the wallet holds");
  b.c = { usdc: { balanceOf: async () => { throw new Error("rpc down"); } } };
  assert.equal(await b.fundsForBid("llm_chat", args, 0.01), 0.01, "unknown balance: unchanged");
  // runJob: the empty wallet never reaches postBid
  b.c = { usdc: { balanceOf: async () => 0n } };
  b.book = { quote: () => ({ suggestedUsd: 0.01 }) };
  let posted = false;
  b.postBid = async () => { posted = true; return {}; };
  b.wallet = { authorizeSpend() {} };
  await assert.rejects(b.runJob("llm_chat", args, { maxPriceUsd: 0.01 }), (e) => e.code === "insufficient_usdc");
  assert.equal(posted, false);
});

// ---------------------------------------------------------------- #26
test("#26 soak result files survive a hard stop: whole rows only, repairable tail, atomic JSON", () => {
  const d = tmp("cod-rowlog-");
  const f = path.join(d, "Z.csv");
  appendRow(f, "ts,cycle\n");
  appendRow(f, "2026-12-05T10:00:00Z,1");
  appendRow(f, "2026-12-05T10:00:05Z,2\n");
  assert.equal(fs.readFileSync(f, "utf8"), "ts,cycle\n2026-12-05T10:00:00Z,1\n2026-12-05T10:00:05Z,2\n");
  assert.equal(repairLog(f), 0, "a clean file is left alone");
  // what the crash left behind: a half row, then NUL padding
  fs.appendFileSync(f, "2026-12-05T10:00:09Z,3,sho");
  fs.appendFileSync(f, Buffer.alloc(64));
  assert.ok(repairLog(f) > 0);
  assert.equal(fs.readFileSync(f, "utf8"), "ts,cycle\n2026-12-05T10:00:00Z,1\n2026-12-05T10:00:05Z,2\n");
  fs.writeFileSync(f, Buffer.alloc(32)); // nothing but NULs
  repairLog(f);
  assert.equal(fs.readFileSync(f).length, 0);
  assert.equal(repairLog(path.join(d, "missing.csv")), 0);
  const j = path.join(d, "Z.stuck.json");
  writeAtomic(j, JSON.stringify(["1", "2"]));
  writeAtomic(j, JSON.stringify(["1", "2", "3"]));
  assert.deepEqual(JSON.parse(fs.readFileSync(j, "utf8")), ["1", "2", "3"]);
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith(".tmp")), [], "no temp files left");
});
