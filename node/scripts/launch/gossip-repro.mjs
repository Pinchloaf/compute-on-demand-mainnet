// gossip delivery vs network size (in-process): starter (relay) + P publishers + B listeners, all bootstrapped from the starter
import { ethers } from "ethers";
import { createCodNode, TOPICS } from "../../src/p2p.js";
import { signOffer } from "../../src/sig.js";
const [P, B, secs] = process.argv.slice(2).map(Number);
const mk = (o = {}) => createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
const st = await mk({ relay: true });
const boot = st.addrs();
st.subscribe(TOPICS.offers, () => {});
const pubs = [], subs = [];
for (let i = 0; i < P; i++) { const n = await mk({ bootstrap: boot }); n.subscribe(TOPICS.offers, () => {}); pubs.push({ n, w: ethers.Wallet.createRandom() }); }
const got = new Map();
for (let i = 0; i < B; i++) { await new Promise((r) => setTimeout(r, Number(process.env.GAP_MS || 0))); const n = await mk({ bootstrap: boot }); got.set(i, 0); n.subscribe(TOPICS.offers, () => got.set(i, got.get(i) + 1)); subs.push(n); }
await new Promise((r) => setTimeout(r, 3000));
const t = setInterval(async () => { for (const p of pubs) await p.n.publish(TOPICS.offers, await signOffer(p.w, { v: 1, kind: "offer", peerId: p.n.peerId, wallet: p.w.address, ts: Date.now() })).catch((e) => console.error("pub", e.message)); }, 1000);
await new Promise((r) => setTimeout(r, secs * 1000));
clearInterval(t);
const ps = st.node.services.pubsub;
const counts = [...got.values()];
console.log(JSON.stringify({ P, B, secs, expectedPerListener: P * secs, min: Math.min(...counts), max: Math.max(...counts), zero: counts.filter((c) => c === 0).length, starterMesh: ps.getMeshPeers(TOPICS.offers).length, starterConns: st.node.getConnections().length, starterScores: ps.getPeers().slice(0, 30).map((p) => Math.round(ps.getScore(p.toString ? p.toString() : p))).join(",") }));
if (process.env.DUMP) { const d = ps.dumpPeerScoreStats(); const k = Object.keys(d)[0]; console.log(JSON.stringify(d[k], (kk, v) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v)).slice(0, 1500)); }
process.exit(0);
