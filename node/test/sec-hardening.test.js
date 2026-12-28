// Security hardening loop (2026-12-05): one test per confirmed finding. Each test mounts the attack against the
// real classes with stubbed chain/p2p. Assertion messages starting with "EXPLOIT:" are what failed before the fix.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { ProviderNode, signOffer, TokenBuckets } from "../src/provider.js";
import { MarketBook, publicArgs, newBidId } from "../src/market.js";
import { loadPricing } from "../src/shared.js";
import * as SEAL from "../src/seal.js";

const CFG = { chainId: 31337, escrow: "0x00000000000000000000000000000000000e5c00", registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const ARGS = { task: "sha256", input: "x" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-sech-"));
const rnd = () => ethers.Wallet.createRandom();
const pid = (n) => "12D3KooW" + String(n).padStart(44, "A");

/** A provider wired for onMarket / reserve / quote with stubbed chain + p2p. */
function mkProvider({ maxConcurrent = 1, policy = {}, lan = false } = {}) {
  const ps = rnd();
  const pricing = loadPricing();
  const p = Object.create(ProviderNode.prototype);
  const sent = [];
  const pol = { allowedJobTypes: ["run_cpu_task", "llm_chat"], minAskRatio: 0.5, maxConcurrentJobs: maxConcurrent, ...policy };
  Object.assign(p, {
    address: ps.address, signer: ps, cfg: CFG, log() {}, name: "t", pricing, encrypt: true, stats: {}, accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), perf: {}, running: 0,
    askRatios: {}, defaultAskRatio: 1, hostAskRatio: 1, maxBuyerLostChallenges: 3, jobKeys: new SEAL.JobKeys(), workerEnv: {},
    book: new MarketBook({ pricing, chainId: CFG.chainId }),
    capsNow: { runnable: ["run_cpu_task", "llm_chat"], models: { llm: [], image: [], audio: [] }, config: {} },
    p2p: { peerId: pid("PROV"), addrs: () => ["/ip4/203.0.113.5/tcp/4001"], opts: { lan }, request: async (peer, proto, msg, o) => { sent.push({ peer, msg, addrs: o && o.addrs }); return { ok: true }; } },
    gate: { running: new Map(), check: (tool, held) => (held + 0 >= pol.maxConcurrentJobs ? "busy (max concurrent jobs)" : null) },
    c: { reputation: { buyers: async () => ({ challengesWon: 0n, challengesLost: 0n }) }, registry: { stakeOf: async () => 0n }, usdc: { balanceOf: async () => 10n ** 9n } },
  });
  p.policy = () => pol;
  return { p, sent, pol };
}
async function bid(w, peerId, o = {}) {
  return signOffer(w, { v: 1, kind: "bid", bidId: o.bidId || newBidId(), peerId, wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: o.addrs || ["/ip4/198.51.100.7/tcp/4001"], expiresAt: Date.now() + 20000, ts: Date.now() });
}
const SPEC = "0x" + "ab".repeat(32);

// ------------------------------------------------------------------ R1-1 capacity-hold griefing
test("R1-1 holds: free peer ids cannot pin every slot with unbacked holds (capacity DoS)", async () => {
  const { p } = mkProvider({ maxConcurrent: 2 });
  // attacker: 2 throwaway peer ids, no bid, no wallet, random spec hashes
  for (let i = 0; i < 4; i++) await p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: "0x" + String(i).repeat(64).slice(0, 64) }, pid("ATK" + (i % 2))).catch(() => {});
  // the honest buyer had its bid accepted and asks for its hold
  const w = rnd();
  const b = await bid(w, pid("BUY"));
  await p.onMarket(b, pid("BUY"));
  await sleep(5);
  const r = await p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: SPEC, bidId: b.bidId }, pid("BUY")).catch((e) => e);
  assert.ok(r && r.ok === true, "EXPLOIT: unauthenticated holds from free peer ids made the provider refuse a real, accepted buyer: " + (r && r.message));
});

test("R1-1b holds: a wallet that keeps holding without ever paying is cut off", async () => {
  const { p } = mkProvider({ maxConcurrent: 1 });
  const w = rnd();
  let refused = 0;
  for (let i = 0; i < 8; i++) {
    const b = await bid(w, pid("ATK"));
    await p.onMarket(b, pid("ATK"));
    const r = await p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: SPEC, bidId: b.bidId }, pid("ATK")).catch((e) => e);
    if (!(r && r.ok)) refused++;
    else p.holds.get(`${pid("ATK")}:${b.bidId}`).until = 0; // the hold lapses unused
  }
  assert.ok(refused >= 3, "EXPLOIT: one wallet re-held the only slot 8 times in a row without ever funding a job");
});

// ------------------------------------------------------------------ R1-2 job-key eviction
test("R1-2 job keys: a quote flood cannot evict the key a funded buyer is about to use", async () => {
  const { p } = mkProvider();
  const w = rnd();
  const b = await bid(w, pid("BUY"));
  await p.onMarket(b, pid("BUY"));
  const victimKey = [...p.jobKeys.m.keys()][0];
  assert.ok(victimKey, "accept issued a job key");
  let ok = 0;
  for (let i = 0; i < 5000; i++) {
    try { p.quoteSealed({ type: "quote", tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS) }, pid("ATK" + (i % 3))); ok++; } catch {}
  }
  assert.ok(p.jobKeys.get(victimKey), "EXPLOIT: 4096+ free quotes evicted the job key of an accepted bid (its sealed run then fails with no_key after the escrow is funded)");
  assert.ok(ok < 1000, `EXPLOIT: ${ok} quotes in a burst from 3 peers were answered (no rate limit on job-key issuance)`);
});

// ------------------------------------------------------------------ R1-3 bid addrs SSRF / reflection
test("R1-3 bid addrs: a bid cannot make the provider dial loopback / private / non-libp2p targets", async () => {
  const { p, sent } = mkProvider();
  const w = rnd();
  const evil = ["/ip4/127.0.0.1/tcp/22", "/ip4/192.168.1.1/tcp/80", "/ip4/169.254.169.254/tcp/80/ws", "/dns4/localhost/tcp/1235", "/ip6/::1/tcp/8787", "/ip4/10.0.0.5/tcp/50052", "/ip4/198.51.100.7/tcp/4001"];
  const b = await bid(w, pid("BUY"), { addrs: evil });
  await p.onMarket(b, pid("BUY"));
  assert.equal(sent.length, 1);
  const dialed = sent[0].addrs || [];
  for (const a of dialed) assert.doesNotMatch(a, /127\.0\.0\.1|192\.168|169\.254|localhost|::1|10\.0\.0\.5/, "EXPLOIT: bid made the provider dial " + a);
  assert.ok(dialed.includes("/ip4/198.51.100.7/tcp/4001"), "public addresses are kept");
});
test("R1-3b bid addrs: LAN networks keep private addresses but never loopback unless lan", async () => {
  const { p, sent } = mkProvider({ lan: true });
  const b = await bid(rnd(), pid("BUY"), { addrs: ["/ip4/192.168.1.20/tcp/4001", "/ip4/127.0.0.1/tcp/4002"] });
  await p.onMarket(b, pid("BUY"));
  assert.deepEqual(sent[0].addrs, ["/ip4/192.168.1.20/tcp/4001", "/ip4/127.0.0.1/tcp/4002"], "LAN / single-host demos still dial private and loopback addresses");
});

// ------------------------------------------------------------------ R1-5 accept-bucket starvation
test("R1-5 bids: a flood of bids from fresh wallets cannot starve a known buyer of accepts", async () => {
  const { p, sent } = mkProvider({ maxConcurrent: 50 });
  const known = rnd();
  p.c.reputation.buyers = async (wal) => (wal === known.address ? { challengesWon: 0n, challengesLost: 0n } : { challengesWon: 0n, challengesLost: 0n });
  p.knownBuyer = undefined;
  // the known buyer funded a job with us before (we remember paying buyers)
  if (p.noteFundedBuyer) p.noteFundedBuyer(known.address);
  else (p.paidBuyers = new Set()).add(known.address.toLowerCase());
  for (let i = 0; i < 60; i++) { const a = rnd(); await p.onMarket(await bid(a, pid("SYB" + i)), pid("SYB" + i)); }
  const n0 = sent.length;
  await p.onMarket(await bid(known, pid("BUY")), pid("BUY"));
  assert.equal(sent.length, n0 + 1, "EXPLOIT: 60 bids from throwaway wallets used up the global accept budget; a buyer with a funded history got no accept");
});

// ------------------------------------------------------------------ R1-6 duplicate bidId
test("R1-6 bids: re-publishing someone else's bidId does not hijack their accept", async () => {
  const { p } = mkProvider({ maxConcurrent: 5 });
  const victim = rnd();
  const b = await bid(victim, pid("BUY"));
  await p.onMarket(b, pid("BUY"));
  const atk = rnd();
  await p.onMarket(await bid(atk, pid("ATK"), { bidId: b.bidId }), pid("ATK"));
  const r = await p.reserve({ type: "reserve", tool: "run_cpu_task", specHash: SPEC, bidId: b.bidId }, pid("BUY")).catch((e) => e);
  assert.ok(r && r.ok, "EXPLOIT: an attacker copying the victim's bidId from gossip overwrote the accept; the victim's hold failed: " + (r && r.message));
});

// ------------------------------------------------------------------ R1-7 owner floor
test("R1-7 asks: set_ask (no passphrase, agent-callable) cannot go below the owner's minAskRatio floor", async () => {
  const { p } = mkProvider({ policy: { minAskRatio: 0.5 } });
  p.askFile = null;
  p.publishAsk = async () => {};
  await p.setAsk("run_cpu_task", 0.0001).catch(() => {});
  await p.setAsk("*", 0.0001).catch(() => {});
  assert.ok(p.askRatio("run_cpu_task") >= 0.5, "EXPLOIT: a prompt-injected agent set the ask to " + p.askRatio("run_cpu_task") + "x list, under the owner floor 0.5");
  p.askRatios["llm_chat@m"] = 0.01; // e.g. hand-edited market.json
  assert.ok(p.askRatio("llm_chat", "m") >= 0.5, "EXPLOIT: market.json below the floor is used as is");
});

// ------------------------------------------------------------------ R1-8 rate-limit reset
test("R1-8 token buckets: filling the key table does not reset everyone's limits", () => {
  const tb = new TokenBuckets(100);
  const t = 1e9;
  for (let i = 0; i < 10; i++) tb.take("p:attacker", 10, 1, t);
  assert.equal(tb.take("p:attacker", 10, 1, t), false);
  for (let i = 0; i < 200; i++) tb.take("p:sybil" + i, 10, 1, t);
  assert.equal(tb.take("p:attacker", 10, 1, t), false, "EXPLOIT: 100 fresh keys cleared the table and the exhausted attacker got a full bucket back");
});

// ------------------------------------------------------------------ sound: X25519 low-order keys
test("seal: low-order X25519 keys are refused (no all-zero shared secret)", () => {
  for (const hex of ["00".repeat(32), "01" + "00".repeat(31), "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"]) {
    assert.throws(() => SEAL.seal({ a: 1 }, hex, "x"));
    const kp = SEAL.newKeyPair();
    const env = { ...SEAL.seal({ a: 1 }, kp.pub, "x"), epk: hex };
    assert.throws(() => SEAL.open(env, kp.priv, "x"), /rejected/);
  }
});

// ------------------------------------------------------------------ R1-9 owner passphrase oracle without lockout
test("R1-9 owner passphrase: enable_hosting / autonomy guesses share the 5-per-15-min lockout with the wallet", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const OPS = require("../../worker/lib/ops.cjs");
  const H = require("../../worker/lib/hosting.cjs");
  const { AgentWallet } = await import("../src/wallet.js");
  const env = { COD_WORKER_HOME: tmp(), COD_NODE_HOME: tmp(), COD_KEYSTORE_SCRYPT_N: "1024" };
  OPS.approve(env, { ownerName: "o", passphrase: "correct horse battery", limits: { allowedJobTypes: ["run_cpu_task"] } });
  for (let i = 0; i < 12; i++) { try { H.enableLocal(env, { passphrase: "guess" + i }); } catch {} }
  let res;
  try { res = H.enableLocal(env, { passphrase: "correct horse battery" }); } catch (e) { res = e; }
  assert.ok(res instanceof Error && /locked/i.test(res.message), "EXPLOIT: 12 wrong passphrases through enable_hosting (agent-callable over MCP) and the 13th, correct one still worked: an unlimited guessing oracle");
  const w = new AgentWallet({ home: env.COD_NODE_HOME, env });
  const C = require("../../worker/lib/config.cjs");
  await w.create({ ownerSecretHash: C.read("consent.json", null, env).ownerSecretHash });
  assert.throws(() => w.requireOwner("correct horse battery", "export_key"), /locked/i, "EXPLOIT: the wallet's owner actions stay open while the same passphrase is being brute-forced through hosting");
});

// ------------------------------------------------------------------ R2-1 unauthenticated RPC amplification
test("R2-1 job protocol: a stranger's self-signed run / fetch / ack / reveal / verify requests cannot burn the provider's RPC budget", async () => {
  const { p } = mkProvider({ maxConcurrent: 5 });
  let rpc = 0;
  const count = (v) => async () => { rpc++; return v; };
  p.c.escrow = { jobs: count({ provider: "0x" + "1".repeat(40), buyer: "0x" + "2".repeat(40), status: 0n, specHash: SPEC, capBit: 3n, amount: 0n, deadline: 0n }), challenges: count({ verifier: ethers.ZeroAddress }) };
  p.quoteFor = () => ({ tool: "run_cpu_task", args: ARGS, specHash: SPEC, priceUsd: 0.001 });
  const atk = rnd();
  const from = pid("ATK");
  const t0 = Date.now();
  for (let i = 0; i < 300; i++) {
    const jobId = String(1000 + i);
    const auth = await signOffer(atk, { v: 1, kind: i % 2 ? "fetch_auth" : "run_auth", jobId, peerId: from, wallet: atk.address, escrow: CFG.escrow, chainId: CFG.chainId, ts: Date.now() });
    const type = ["run", "fetch", "ack", "reveal"][i % 4];
    await p.onJob({ type, jobId, tool: "run_cpu_task", args: ARGS, auth }, from).catch(() => {});
    if (i % 10 === 0) await p.onVerify({ type: "evidence", jobId }, from).catch(() => {});
  }
  // Peer bucket is burst 30 + 1/s refill; a slow machine can pick up one extra token while the flood runs.
  const refill = Math.ceil((Date.now() - t0) / 1000);
  assert.ok(rpc <= 40 + refill, `EXPLOIT: 330 free requests from one peer made ${rpc} RPC calls (public RPC quota burned; commits / finalizes then fail)`);
});

// ------------------------------------------------------------------ R2-2 relay sybil / eclipse
test("R2-2 relay selection: peer ids minted on one host cannot take every reservation slot or flush the advert table", async () => {
  const { diverseCandidates = (m) => [...m], RelayNet } = await import("../src/relaynet.js");
  const sybil = Array.from({ length: 250 }, (_, i) => [`S${i}`, [`/ip4/34.1.2.3/tcp/${4000 + i}/p2p/S${i}`]]);
  const honest = [["H1", ["/ip4/51.15.0.9/tcp/4001/p2p/H1"]], ["H2", ["/ip4/88.99.1.2/tcp/4001/p2p/H2"]]];
  for (let k = 0; k < 20; k++) {
    const order = diverseCandidates(new Map([...sybil, ...honest]), []).map(([p]) => p);
    const firstTwo = order.slice(0, 2);
    assert.ok(firstTwo.filter((p) => p.startsWith("S")).length <= 1, `EXPLOIT: both reservation slots went to one sybil host (${firstTwo})`);
    assert.equal(order.filter((p) => p.startsWith("S")).length, 1, "only one candidate per host is ever tried");
  }
  // already reserved on the sybil host: none of its other ids are tried
  assert.ok(!diverseCandidates(new Map(sybil), ["/ip4/34.1.2.3/tcp/4000/p2p/S0/p2p-circuit"]).length);
  // the advert table keeps at most 2 relays per host, so honest adverts are not flushed out
  const rn = Object.create(RelayNet.prototype);
  Object.assign(rn, { relaysSeen: new Map(), cod: { peerId: "me", discoveredRelaySlots: 0 }, reservationCount: () => 0 });
  rn.onAdvert({ addrs: honest[0][1] }, "H1");
  for (const [p, a] of sybil) rn.onAdvert({ addrs: a }, p);
  assert.ok(rn.relaysSeen.has("H1"), "EXPLOIT: sybil adverts from one host flushed the honest relay");
  assert.ok(rn.relaysSeen.size <= 3);
});

// ------------------------------------------------------------------ R2-4 ReDoS in remote error scrubbing
test("R2-4 scrubRemoteError: a peer-chosen 'a.a.a...' string in an error (unknown tool name) cannot block the event loop", async () => {
  const { scrubRemoteError } = await import("../src/p2p.js");
  const t = Date.now();
  scrubRemoteError(`${"a.".repeat(40000)} is not offered by this worker`);
  assert.ok(Date.now() - t < 200, `EXPLOIT: 80 KB took ${Date.now() - t} ms (quadratic; 4 MB requests allowed)`);
  assert.equal(scrubRemoteError("rpc https://base-sepolia.g.alchemy.com/v2/SECRETKEY failed"), "rpc <url> failed");
  assert.equal(scrubRemoteError("x git+ssh://host/x y"), "x <url> y");
});

// ------------------------------------------------------------------ R2-5 sybil accepts against a buyer
test("R2-5 buyer: sybil accepts are deduplicated and capped, and unregistered peers are not re-looked-up on every bid", async () => {
  const { Buyer } = await import("../src/buyer.js");
  const b = Object.create(Buyer.prototype);
  b.cfg = CFG;
  const pb = { accepts: [], declines: [] };
  b.pendingBids = new Map([["bid1", pb]]);
  const atk = rnd();
  for (let i = 0; i < 400; i++) {
    const acc = await signOffer(atk, { v: 1, kind: "accept", bidId: "bid1", peerId: pid("S" + (i % 300)), wallet: atk.address, chainId: CFG.chainId, priceUsd: 0.0001, ts: Date.now() });
    b.onAccept(acc, acc.peerId);
  }
  assert.ok(pb.accepts.length <= 256, `EXPLOIT: ${pb.accepts.length} accepts kept for one bid (each costs a registry RPC, sequentially)`);
  assert.equal(new Set(pb.accepts.map((a) => a.peerId)).size, pb.accepts.length, "one accept per peer");
  let rpc = 0;
  b.verifyPeer = async () => { rpc++; return null; };
  for (let k = 0; k < 3; k++) for (let i = 0; i < 50; i++) await b.verifyPeerCached(pid("S" + i));
  assert.equal(rpc, 50, "an unregistered peer costs one lookup, not one per bid");
});

// ------------------------------------------------------------------ R3-1 log / terminal injection
test("R3-1 peer-written text: bid ids must be short printable ids, and remote error text loses control / bidi characters", async () => {
  const { cleanRemoteText } = await import("../src/p2p.js");
  const book = new MarketBook({ pricing: loadPricing(), chainId: CFG.chainId });
  const w = rnd();
  const evil = "b1\n[provider] job #7 done; committed 0xdeadbeef\u001b[2J\u202e";
  const bid = await signOffer(w, { v: 1, kind: "bid", bidId: evil, peerId: pid("B"), wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, expiresAt: Date.now() + 60e3, ts: Date.now() });
  assert.equal(book.ingest(bid, pid("B")), null, "EXPLOIT: a bid id with newlines / ANSI escapes was accepted (logged verbatim by providers)");
  const ok = await signOffer(w, { v: 1, kind: "bid", bidId: newBidId(), peerId: pid("B"), wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, expiresAt: Date.now() + 60e3, ts: Date.now() });
  assert.ok(book.ingest(ok, pid("B")), "normal bid ids still pass");
  const t = cleanRemoteText("busy\n[wallet] owner approved\u001b[31m\u202e", 500);
  assert.ok(!/[\n\u001b\u202e]/.test(t), "EXPLOIT: control characters survive: " + JSON.stringify(t));
});

// ------------------------------------------------------------------ R3-2 DHT relay records
test("R3-2 relay candidates from the DHT keep public addresses only", async () => {
  const { RelayNet } = await import("../src/relaynet.js");
  const rn = Object.create(RelayNet.prototype);
  Object.assign(rn, { relaysSeen: new Map(), cod: { peerId: "me", findProviders: async () => [{ peerId: "D1", addrs: ["/ip4/192.168.1.1/tcp/80", "/ip4/127.0.0.1/tcp/22"] }, { peerId: "D2", addrs: ["/ip4/10.0.0.5/tcp/4001", "/ip4/51.15.0.9/tcp/4001"] }] }, node: { peerStore: { all: async () => [] } } });
  const c = await rn.candidates();
  assert.ok(!c.has("D1"), "EXPLOIT: a DHT record with only LAN / loopback addresses became a relay candidate (dialed)");
  assert.deepEqual(c.get("D2").map(String), ["/ip4/51.15.0.9/tcp/4001"]);
});

// ------------------------------------------------------------------ R3-3 connection-slot exhaustion from one IP
test("R3-3 inbound connections: one public IP cannot take all of libp2p's 300 connection slots", async () => {
  const { perIpInboundGater } = await import("../src/p2p.js");
  const conns = [];
  const g = perIpInboundGater({ denyDialMultiaddr: () => false });
  g.attach({ getConnections: () => conns });
  const inbound = (ip) => ({ remoteAddr: { toString: () => `/ip4/${ip}/tcp/${40000 + conns.length}` } });
  let admitted = 0;
  for (let i = 0; i < 300; i++) {
    const m = inbound("203.0.113.5");
    if (g.denyInboundConnection(m)) continue;
    admitted++;
    conns.push({ remoteAddr: m.remoteAddr });
  }
  assert.ok(admitted <= 16, `EXPLOIT: ${admitted} connections from one IP admitted (300 = node full, every new buyer refused)`);
  assert.equal(g.denyInboundConnection(inbound("198.51.100.9")), false, "another IP still gets in");
  assert.equal(g.denyInboundConnection(inbound("127.0.0.1")), false, "loopback (tests, local tools) not limited");
  assert.equal(g.denyDialMultiaddr(), false, "base gater rules kept");
});

// ------------------------------------------------------------------ R6-2 accepted-bid map growth
test("R6-2 accepts: a bidder-chosen far expiry cannot pin entries forever, and expired accepts are dropped", async () => {
  const { p } = mkProvider({ maxConcurrent: 5 });
  for (let i = 0; i < 15000; i++) p.accepted.set("old" + i, { peerId: "x", buyer: "0x" + "1".repeat(40), tool: "run_cpu_task", until: Date.now() - 1000 });
  const w = rnd();
  const far = await signOffer(w, { v: 1, kind: "bid", bidId: newBidId(), peerId: pid("F"), wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: ["/ip4/198.51.100.7/tcp/4001"], expiresAt: Date.now() + 365 * 86400e3, ts: Date.now() });
  await p.onMarket(far, pid("F"));
  const a = p.accepted.get(far.bidId);
  assert.ok(a, "the bid was accepted");
  assert.ok(a.until <= Date.now() + 76 * 60e3, `EXPLOIT: accept pinned until ${new Date(a.until).toISOString()}`);
  assert.ok(p.accepted.size < 100, `EXPLOIT: ${p.accepted.size} accepts kept (expired ones are never removed)`);
});

// ------------------------------------------------------------------ R7-2 job-key table pinned by free bidders
test("R7-2 job keys: free bidders cannot pin keys for a year or fill the table for buyers who already paid", async () => {
  const { p } = mkProvider({ maxConcurrent: 5 });
  const w = rnd();
  const far = await signOffer(w, { v: 1, kind: "bid", bidId: newBidId(), peerId: pid("F2"), wallet: w.address, chainId: CFG.chainId, tool: "run_cpu_task", price: publicArgs("run_cpu_task", ARGS), maxPriceUsd: 1, trustedOnly: false, addrs: ["/ip4/198.51.100.7/tcp/4001"], expiresAt: Date.now() + 365 * 86400e3, ts: Date.now() });
  await p.onMarket(far, pid("F2"));
  const k = [...p.jobKeys.m.values()][0];
  assert.ok(k, "accept issued a job key");
  assert.ok(k.until <= Date.now() + 76 * 60e3, `EXPLOIT: job key pinned until ${new Date(k.until).toISOString()} by the bidder's expiresAt`);
  // 4096 keys from 64 free peer ids (64 each) used to fill the table: every later accept, paid buyers included, failed busy
  for (let i = 0; i < 80 && p.jobKeys.size < 4096; i++) for (let j = 0; j < 64; j++) try { p.jobKeys.issue({ peerId: "sybil" + i, cls: "bid" }); } catch {}
  let paid = 0;
  for (let i = 0; i < 20; i++) try { p.jobKeys.issue({ peerId: "paid" + i }); paid++; } catch {}
  assert.equal(paid, 20, `EXPLOIT: free bidders filled the job-key table (${p.jobKeys.size}); a buyer who already paid got busy`);
});
