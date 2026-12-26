#!/usr/bin/env node
// COD-31 SWARM: one coordinator fans out K parallel sub-jobs to distinct providers and merges the results.
// Measures discovery, bid->lock (accept) times, distinct picks vs collisions, partial failure (drop / slow providers),
// cost accounting, coordinator nonce / tx throughput under the burst, gossip load and fairness (Jain's index).
//   node swarm.mjs DIR --k 10 [--providers K] [--drop 0.2] [--slow 0.2] [--slow-ms 15000] [--out f.json]
import fs from "node:fs";
import path from "node:path";
import { network, makeAgent, stopAll, sleep, pct } from "./agent-common.mjs";
import { metricsRow } from "./node.mjs";
import { TOPICS } from "../../src/p2p.js";
const argv = process.argv.slice(2);
const DIR = argv[0];
const flag = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const K = Number(flag("--k", 10)), NP = Number(flag("--providers", K));
const DROP = Number(flag("--drop", 0)), SLOW = Number(flag("--slow", 0)), SLOW_MS = Number(flag("--slow-ms", 15000));
const OUT = flag("--out", path.join(DIR, `swarm-${K}${DROP ? "-drop" + DROP : ""}${SLOW ? "-slow" + SLOW : ""}.json`));
const RUN = path.join(DIR, `swarm-${Date.now()}`);
fs.mkdirSync(RUN, { recursive: true });
const log = (...a) => fs.appendFileSync(path.join(RUN, "nodes.log"), `${new Date().toISOString()} ${a.join(" ")}\n`);
process.on("unhandledRejection", (e) => log("unhandled", e && (e.stack || e)));
const net = await network(DIR);
const nDrop = Math.round(NP * DROP), nSlow = Math.round(NP * SLOW);
const t0 = Date.now();
const provs = [];
// --external: providers run in their own processes (scale-providers.mjs DIR START COUNT), so one Node event loop does not host
// every provider and the coordinator at once (that made k=25 a harness CPU test, not a network test)
if (argv.includes("--external")) {
  const { readJson } = await import("./node.mjs");
  const { contracts } = await import("../../src/chain.js");
  const reg = contracts(net.cfg, net.chain).registry;
  for (const f of fs.readdirSync(DIR).filter((x) => /^scale-prov-\d+\.json$/.test(x))) for (const peerId of readJson(path.join(DIR, f)).peers) provs.push({ peerId, mode: "ok", address: null });
  provs.splice(NP);
}
for (let i = 0; i < (argv.includes("--external") ? 0 : NP); i++) {
  const mode = i < nDrop ? "drop" : i < nDrop + nSlow ? "slow" : "ok";
  provs.push(await makeAgent(net, RUN, `p${i}`, { log, behave: async () => (mode === "drop" ? { fail: true } : mode === "slow" ? { delayMs: SLOW_MS } : null) }));
  provs[i].mode = mode;
}
const coord = await makeAgent(net, RUN, "coord", { log, stake: 0, usd: 5 });
const upMs = Date.now() - t0;
// discovery: time until the coordinator's book has every provider's ask
const td = Date.now();
while (Date.now() - td < 90000 && provs.some((p) => !coord.buyer.book.asks.has(p.peerId))) await sleep(500);
for (const p of provs) if (!p.address) p.address = coord.buyer.book.asks.get(p.peerId)?.wallet || null;
const discoveryMs = Date.now() - td, discovered = provs.filter((p) => coord.buyer.book.asks.has(p.peerId)).length;
await sleep(3000);
const m0 = metricsRow("coord", coord.p2p);
const g = { msgs: 0, bytes: 0, byTopic: {} }; let counting = false;
for (const [n, t] of Object.entries(TOPICS)) coord.p2p.subscribe(t, (m) => { if (!counting) return; g.msgs++; g.bytes += JSON.stringify(m).length; g.byTopic[n] = (g.byTopic[n] || 0) + 1; });
counting = true;
const signer = await coord.wallet.signer(net.chain);
const nonce0 = await net.chain.getTransactionCount(signer.address, "latest");
const bal0 = await net.usdcOf(coord.address);
const tStart = Date.now();
const pieces = await Promise.all(Array.from({ length: K }, async (_, i) => {
  const ev = { i, t0: Date.now() };
  try {
    const r = await coord.buyer.runJob("llm_chat", { messages: [{ role: "user", content: `SWARM piece ${i} of ${K}: summarise section ${i}` }], max_tokens: 16 }, {
      disputable: false, maxPriceUsd: 0.01,
      onUpdate: (u) => { if (u.status === "Funded" && !ev.lockedMs) { ev.lockedMs = Date.now() - ev.t0; ev.provider = u.peer?.wallet || null; ev.jobId = u.jobId; } },
    });
    Object.assign(ev, { status: r.status, ms: Date.now() - ev.t0, provider: ev.provider || r.provider?.wallet || null, priceUsd: r.receipt?.priceUsd ?? null, text: String(r.result?.text ?? "").slice(0, 80), error: r.error || null });
  } catch (e) { Object.assign(ev, { status: "error", ms: Date.now() - ev.t0, error: `${e.code || ""} ${e.message}`.slice(0, 200) }); }
  return ev;
}));
const wallMs = Date.now() - tStart;
counting = false;
const m1 = metricsRow("coord", coord.p2p);
const nonce1 = await net.chain.getTransactionCount(signer.address, "latest");
await sleep(3000);
for (const p of pieces) if (p.jobId != null) p.chainStatus = await net.statusOf(p.jobId).catch(() => "?");
const bal1 = await net.usdcOf(coord.address);
const byProv = {};
for (const p of pieces) if (p.provider) byProv[p.provider] = (byProv[p.provider] || 0) + 1;
const counts = provs.map((p) => byProv[p.address] || 0);
const jain = counts.reduce((a, b) => a + b, 0) ** 2 / (counts.length * counts.reduce((a, b) => a + b * b, 0) || 1);
const paid = pieces.filter((p) => p.status === "Paid");
const locked = pieces.map((p) => p.lockedMs).filter(Boolean);
const out = {
  k: K, providers: NP, drop: nDrop, slow: nSlow, upMs, discoveryMs, discovered,
  paid: paid.length, failed: pieces.filter((p) => p.status !== "Paid").map((p) => ({ i: p.i, status: p.status, chainStatus: p.chainStatus, error: p.error })),
  wallMs, lockP50: pct(locked, 50), lockP95: pct(locked, 95), doneP50: pct(paid.map((p) => p.ms), 50), doneP95: pct(paid.map((p) => p.ms), 95),
  distinctProviders: Object.keys(byProv).length, collisions: pieces.filter((p) => p.provider).length - Object.keys(byProv).length, maxPerProvider: Math.max(0, ...Object.values(byProv)), jainFairness: +jain.toFixed(3),
  pickedModes: pieces.reduce((a, p) => { const m = provs.find((x) => x.address === p.provider)?.mode || "none"; a[m] = (a[m] || 0) + 1; return a; }, {}),
  costUsd: { priceSum: +paid.reduce((a, p) => a + Number(p.priceUsd || 0), 0).toFixed(6), walletDelta: +(bal0 - bal1).toFixed(6) },
  coordTxs: nonce1 - nonce0, coordTxPerSec: +((nonce1 - nonce0) / (wallMs / 1000)).toFixed(2), orphanEscrows: pieces.filter((p) => p.jobId != null && !["Paid", "Refunded"].includes(p.chainStatus)).length,
  gossip: { ...g, msgPerSec: +(g.msgs / (wallMs / 1000)).toFixed(1), coordRssMb: [m0.split(",")[3], m1.split(",")[3]] }, merged: paid.length === K ? "all pieces merged" : `${paid.length}/${K} pieces`,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
console.log(JSON.stringify(out));
await stopAll([...provs.filter((p) => p.p2p), coord]);
net.leaf.close();
process.exit(0);
