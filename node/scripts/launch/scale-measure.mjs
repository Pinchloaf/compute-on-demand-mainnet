#!/usr/bin/env node
// Market-scale measurements against a running scale network: gossip load at a passive node, discovery time of a fresh
// buyer (gossip offers + DHT), bid-to-first-accept, accepts per bid, and one paid job end to end.
//   node scale-measure.mjs DIR NPROV [--bids 10] [--listen-sec 60]
import fs from "node:fs";
import path from "node:path";
import { createCodNode, TOPICS } from "../../src/p2p.js";
import { AgentWallet } from "../../src/wallet.js";
import { Buyer } from "../../src/buyer.js";
import { chainFrom, fund, readJson } from "./node.mjs";
const [DIR, NPROV, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf(n); return i < 0 ? d : Number(rest[i + 1]); };
const N = Number(NPROV);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
const { chain, cfg } = await chainFrom(DIR);
const boot = readJson(path.join(DIR, "starter.json")).boot;
const out = { nProviders: N, at: new Date().toISOString() };
// 1. passive gossip load
const L = await createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: boot });
const cnt = {}, bytes = {};
for (const t of Object.values(TOPICS)) L.subscribe(t, (m) => { cnt[t] = (cnt[t] || 0) + 1; bytes[t] = (bytes[t] || 0) + Buffer.byteLength(JSON.stringify(m)); });
await sleep(5000);
for (const k of Object.keys(cnt)) { cnt[k] = 0; bytes[k] = 0; }
const ls = flag("--listen-sec", 60);
await sleep(ls * 1000);
out.gossipPerSec = Object.fromEntries(Object.keys(cnt).map((t) => [t.replace("/cod/", ""), { msgs: +(cnt[t] / ls).toFixed(2), kBps: +(bytes[t] / ls / 1024).toFixed(1) }]));
out.gossipTotal = { msgsPerSec: +(Object.values(cnt).reduce((a, b) => a + b, 0) / ls).toFixed(2), kBps: +(Object.values(bytes).reduce((a, b) => a + b, 0) / ls / 1024).toFixed(1) };
await L.stop();
// 2. fresh buyer: discovery
const home = path.join(DIR, `measure-${Date.now()}`);
const t0 = Date.now();
const p2p = await createCodNode({ home: path.join(home, "p2p"), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, bootstrap: boot });
const wallet = new AgentWallet({ home: path.join(home, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
await wallet.create({ ownerPassphrase: "x-pass-123", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 100, maxJobUsd: 1, allowanceCapUsd: 10 } });
await fund(chain, cfg, await wallet.signer(chain), 5);
const buyer = new Buyer({ p2p, wallet, chain, cfg });
await buyer.start();
const tStart = Date.now();
const marks = {};
while (Date.now() - tStart < 120000) {
  const n = buyer.offers.size;
  for (const f of [0.5, 0.9, 1]) if (marks[f] == null && n >= Math.ceil(N * f)) marks[f] = Date.now() - tStart;
  if (marks[1]) break;
  await sleep(200);
}
out.discovery = { setupMs: tStart - t0, offers50pctMs: marks[0.5] ?? null, offers90pctMs: marks[0.9] ?? null, offers100pctMs: marks[1] ?? null, offersSeen: buyer.offers.size };
const td = Date.now();
const dht = await p2p.findProviders("/cod/llm", { timeoutMs: 15000, max: 1000 });
out.discovery.dhtFindProviders = { found: dht.length, ms: Date.now() - td };
// 3. bid -> first accept
const rec = new Map();
const origSet = buyer.pendingBids.set.bind(buyer.pendingBids);
buyer.pendingBids.set = (k, pb) => { const t = Date.now(); const push = pb.accepts.push.bind(pb.accepts); pb.accepts.push = (...x) => { if (pb.firstAt == null) pb.firstAt = Date.now() - t; return push(...x); }; rec.set(k, pb); return origSet(k, pb); };
const provStats = () => {
  const agg = { _ok: true };
  const files = fs.readdirSync(DIR).filter((x) => /^scale-prov-\d+\.stats\.json$/.test(x));
  if (!files.length) { agg._ok = false; return agg; }
  for (const f of files) {
    try {
      const raw = fs.readFileSync(path.join(DIR, f), "utf8");
      if (!String(raw).trim()) { agg._ok = false; continue; }
      for (const [k, v] of Object.entries(JSON.parse(raw))) if (k !== "at") agg[k] = (agg[k] || 0) + v;
    } catch { agg._ok = false; }
  }
  return agg;
};
const readProvStats = async () => {
  for (let i = 0; i < 5; i++) { const s = provStats(); if (s._ok) return s; await sleep(200); }
  return provStats();
};
const s0 = await readProvStats();
const firsts = [], nAcc = [];
for (let i = 0; i < flag("--bids", 10); i++) {
  const b = await buyer.postBid("llm_chat", { messages: [{ role: "user", content: "scale " + i }], max_tokens: 16 }, { collectMs: 1500 });
  const pb = rec.get(b.bidId);
  if (pb && pb.firstAt != null) firsts.push(pb.firstAt);
  nAcc.push(b.accepts.length);
  await buyer.closeBid(b.bidId, "expired");
  await sleep(500);
}
out.bidToFirstAccept = { p50: pct(firsts, 50), p95: pct(firsts, 95), max: firsts.length ? Math.max(...firsts) : null, bidsWithAccept: firsts.length };
out.acceptsPerBid = { p50: pct(nAcc, 50), max: Math.max(...nAcc) };
await sleep(6000);
const s1 = await readProvStats();
if (!s0._ok || !s1._ok) {
  out.providerSideDuringBids = { unavailable: true, bidsSeen: null, rateLimited: null, declinedLow: null, declinedNoDeposit: null, declinedBusy: null, accepted: null, providerConns: s1._ok ? s1.conns : null };
} else {
  out.providerSideDuringBids = Object.fromEntries(["bidsSeen", "rateLimited", "declinedLow", "declinedNoDeposit", "declinedBusy", "accepted"].map((k) => [k, (s1[k] || 0) - (s0[k] || 0)]));
  out.providerSideDuringBids.providerConns = s1.conns;
}
// 4. one paid job end to end
const tj = Date.now();
const r = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "scale job" }], max_tokens: 16 }, { disputable: false }).catch((e) => ({ status: "error", reason: e.message }));
out.paidJob = { status: r.status, ms: Date.now() - tj, reason: r.reason };
const m = process.memoryUsage();
out.buyerProcess = { rssMb: +(m.rss / 1048576).toFixed(0), heapMb: +(m.heapUsed / 1048576).toFixed(0), conns: p2p.node.getConnections().length };
console.log(JSON.stringify(out));
fs.writeFileSync(path.join(DIR, `measure-${N}.json`), JSON.stringify(out, null, 1));
await p2p.stop();
process.exit(0);
