// Launch L-3: with gossipsub's default IP-colocation penalty, a node that saw more than ~13 peers from one IP (peers behind
// one circuit relay, one CGNAT range or one LAN router) graylisted ALL of them (score -80 and below), so offers and bids
// stopped flowing to every one of them. 16 market nodes on one IP must all keep receiving gossip.
import test from "node:test";
import assert from "node:assert";
import { ethers } from "ethers";
import { createCodNode, TOPICS, gossipScoreParams } from "../src/p2p.js";
import { signOffer } from "../src/sig.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (o = {}) => createCodNode({ listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });

test("score params: no IP-colocation penalty (per-IP limits live in the connection gater)", () => {
  assert.equal(gossipScoreParams().IPColocationFactorWeight, 0);
});

test("16 nodes on one IP behind one hub all receive the market gossip (none graylisted)", { timeout: 90000 }, async () => {
  const hub = await mk({ relay: true });
  const nodes = [];
  try {
    hub.subscribe(TOPICS.offers, () => {});
    const boot = hub.addrs();
    const pub = await mk({ bootstrap: boot });
    nodes.push(pub);
    pub.subscribe(TOPICS.offers, () => {});
    const got = [];
    for (let i = 0; i < 16; i++) {
      await sleep(250); // stay under libp2p's 5 new connections / s / host
      const n = await mk({ bootstrap: boot });
      nodes.push(n);
      got[i] = 0;
      n.subscribe(TOPICS.offers, () => got[i]++);
    }
    await sleep(3000);
    const w = ethers.Wallet.createRandom();
    for (let k = 0; k < 6; k++) {
      await pub.publish(TOPICS.offers, await signOffer(w, { v: 1, kind: "offer", peerId: pub.peerId, wallet: w.address, ts: Date.now() }));
      await sleep(700);
    }
    await sleep(2000);
    const ps = hub.node.services.pubsub;
    const scores = ps.getPeers().map((p) => ps.getScore(p.toString()));
    assert.ok(scores.every((s) => s > -80), `hub graylisted peers: ${scores.map(Math.round)}`);
    assert.ok(got.every((g) => g >= 4), `deliveries per listener: ${got}`);
  } finally {
    for (const n of nodes) await n.stop().catch(() => {});
    await hub.stop();
  }
});
