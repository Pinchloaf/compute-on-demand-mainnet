// Seed discovery with real libp2p nodes on loopback (LAN-only network mode, so loopback addresses may be exchanged between
// processes on one machine): the original bootstrap goes down and brand-new nodes still join through a signed seed list
// built from what the bootstrap had verified by peer exchange; a tampered mirror is refused; a node that learned seeds by
// peer exchange rejoins after a restart without any bootstrap or mirror. The public-address version (AutoNAT, no LAN
// addresses) runs in network namespaces: test/seeds-ns.test.js.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createCodNode } from "../src/p2p.js";
import * as S from "../src/seeds.js";
import { until } from "./netsim/drive.mjs";

const LOOP = ["public", "lan", "local"];
const mk = (home, o = {}) => createCodNode({ home, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, relayNet: { quic: false, autonat: false, upnp: false, autoRelayServer: false, publicBootstrap: false }, log: () => {}, ...o, seeds: { minUptimeMs: 0, chainId: 84532, network: "base-sepolia", listClasses: LOOP, ...(o.seeds || {}) } });

test("bootstrap down: a new node joins via the signed seed list, learns more seeds by exchange, tampered mirror refused, rejoin from cache", { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-seeds-net-"));
  const H = (n) => path.join(dir, n);
  const nodes = new Set();
  const start = async (n, o) => { const x = await mk(H(n), o); nodes.add(x); return x; };
  const stop = async (x) => { nodes.delete(x); await x.stop(); };
  const files = {};
  const srv = http.createServer((req, res) => { const b = files[req.url]; if (!b) { res.writeHead(404); return res.end(); } res.writeHead(200, { "content-type": "application/json" }); res.end(b); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const A = await start("A");
    const bootA = A.addrs().find((a) => a.includes("127.0.0.1"));
    const B = await start("B", { bootstrap: [bootA] });
    const C = await start("C", { bootstrap: [bootA] });
    await B.ensureConnected(); await C.ensureConnected();
    // 1. the bootstrap node learns B and C as verified seeds by peer exchange (they advertise themselves, A dialed them back)
    assert.ok(await until(() => A.seeds.book.servable({ allow: new Set(LOOP) }).length >= 2, 30000, 300), "A verified B and C: " + JSON.stringify([...A.seeds.book.seeds.values()]));
    // 2. A's operator exports + signs the list and puts it on a mirror
    const key = S.generateSeedKey();
    A.seeds.tick();
    const list = S.signSeedList(S.buildSeedList(A.seeds.book, { chainId: 84532, network: "base-sepolia", minAgeMs: 0, allow: new Set(LOOP) }), key.privateKeyPem);
    const listed = list.seeds.map((s) => s.addrs[0].split("/p2p/").pop());
    assert.ok(listed.includes(B.peerId) && listed.includes(C.peerId), "B and C in the exported list");
    files["/good.json"] = JSON.stringify(list);
    // a hijacked mirror: drops the real seeds and injects its own peer (keeps the old signature)
    const evil = await start("EVIL");
    const evilAddr = evil.addrs().find((a) => a.includes("127.0.0.1"));
    files["/evil.json"] = JSON.stringify({ ...list, seeds: [{ addrs: [`${evilAddr}/p2p/${evil.peerId}`] }] });
    // 3. the first node goes away for good
    await stop(A);
    // 4. a brand-new node knows only the dead bootstrap address, the mirror and the public key
    const N = await start("N", { bootstrap: [bootA], seeds: { mirrors: [`${base}/good.json`], keys: [key.publicKey] } });
    const how = await N.ensureConnected();
    if (process.env.SEEDS_VERBOSE) console.error("join path:", how);
    assert.ok(["seed-list", "connected"].includes(how), how);
    assert.ok(await until(() => N.node.getPeers().some((p) => [B.peerId, C.peerId].includes(String(p))), 20000, 300), "joined through a signed seed");
    assert.ok(N.seeds.external?.seeds.length >= 2 && N.seeds.book.listSeq === list.seq, "list fetched, verified and its seq remembered");
    // 5. peer exchange from the seed it reached gives it the rest of the network
    assert.ok(await until(() => [B.peerId, C.peerId].every((id) => N.seeds.book.seeds.has(id)), 20000, 300), "knows both seeds");
    assert.ok(await until(() => N.seeds.book.servable({ allow: new Set(LOOP) }).length >= 1, 20000, 300), "verified at least one seed itself");
    // 6. a node pointed at the hijacked mirror refuses the list and never dials the injected peer
    // (no bootstrap list: on Windows a new listener can get the dead bootstrap's freed port, which makes "dial the dead
    // address" ambiguous; the mirror is the only source here)
    const T = await start("T", { seeds: { mirrors: [`${base}/evil.json`], keys: [key.publicKey] } });
    assert.equal(await T.ensureConnected(), "none");
    assert.deepEqual(T.seeds.external?.seeds || [], [], "tampered list rejected");
    assert.ok(!T.node.getPeers().map(String).includes(evil.peerId), "injected peer not dialed");
    assert.equal(T.seeds.book.listSeq, 0);
    // 7. N restarts with no mirror and the dead bootstrap: it rejoins from what peer exchange taught it
    N.seeds.book.save();
    await stop(N);
    const N2 = await start("N", { bootstrap: [bootA], seeds: { mirrors: [], keys: [] } });
    const how2 = await N2.ensureConnected();
    if (process.env.SEEDS_VERBOSE) console.error("rejoin path:", how2);
    assert.ok(["peerstore", "seed-cache", "connected"].includes(how2), how2);
    assert.ok(N2.node.getPeers().some((p) => [B.peerId, C.peerId].includes(String(p))), "rejoined without bootstrap or mirror");
    // 8. an opted-out node (COD_SEED_ADVERTISE=0) is never verified/served by others
    const O = await start("O", { bootstrap: [B.addrs().find((a) => a.includes("127.0.0.1"))], seeds: { advertise: false } });
    await O.ensureConnected();
    await new Promise((r) => setTimeout(r, 3000));
    assert.ok(!B.seeds.book.servable({ allow: new Set(LOOP) }).some((s) => s.peerId === O.peerId), "opted-out node not advertised");
  } finally {
    for (const x of nodes) await x.stop().catch(() => {});
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
